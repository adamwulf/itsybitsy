import { Database } from "bun:sqlite";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import type { UsageRepo } from "./agents";
import { mergeEvent, type ParserState } from "./parsers";
import type { AgentObservation, Diagnostics, Harness, UsageEvent } from "./types";

const SCHEMA_VERSION = 1;
export const PARSER_VERSION = 1;

export interface SourceRow {
  id: number;
  path: string;
  kind: Harness | "agent" | "lmstudio-chat" | "lmstudio-log";
  scope: string;
  machine: string | null;
  repo_path: string | null;
  external: number;
  fingerprint: string;
  identity: string;
  size: number;
  offset: number;
  checkpoint: string | null;
  parser_version: number;
  status: "available" | "retained" | "unreadable";
  agent: string | null;
  parser_state: string | null;
  diagnostics: string;
  uses_prompt: number;
}

const SCHEMA = `
  CREATE TABLE repos (
    path TEXT PRIMARY KEY, canonical_path TEXT NOT NULL, name TEXT NOT NULL, stable_id TEXT, available INTEGER NOT NULL
  );
  CREATE TABLE sources (
    id INTEGER PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL,
    machine TEXT, repo_path TEXT, external INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT NOT NULL DEFAULT '', identity TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0,
    offset INTEGER NOT NULL DEFAULT 0, checkpoint TEXT, parser_version INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unreadable', agent TEXT, parser_state TEXT,
    diagnostics TEXT NOT NULL DEFAULT '{"malformed":0,"unsupported":0,"missingCounters":0}',
    uses_prompt INTEGER NOT NULL DEFAULT 0,
    UNIQUE(kind, path)
  );
  CREATE INDEX sources_scope ON sources(scope);
  CREATE TABLE source_events (
    source_id INTEGER NOT NULL REFERENCES sources(id), event_key TEXT NOT NULL, observation TEXT NOT NULL,
    PRIMARY KEY (source_id, event_key)
  ) WITHOUT ROWID;
  CREATE TABLE agents (
    agent_key TEXT PRIMARY KEY, machine TEXT NOT NULL, repo_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    created_at TEXT, harness TEXT NOT NULL, provider TEXT NOT NULL, configured_model TEXT,
    declared_type TEXT, role TEXT NOT NULL, role_source TEXT NOT NULL, observation TEXT NOT NULL
  );
  CREATE TABLE sessions (
    session_key TEXT PRIMARY KEY, machine TEXT, harness TEXT NOT NULL, provider TEXT NOT NULL,
    session_id TEXT NOT NULL, repo_id TEXT, agent_key TEXT, attribution TEXT NOT NULL, observation TEXT NOT NULL
  );
  CREATE TABLE usage_events (
    session_key TEXT NOT NULL REFERENCES sessions(session_key), event_key TEXT NOT NULL,
    event_time TEXT, model TEXT NOT NULL, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
    reasoning INTEGER, time_uncertain INTEGER NOT NULL, counters TEXT NOT NULL, source_ids TEXT NOT NULL,
    PRIMARY KEY (session_key, event_key)
  ) WITHOUT ROWID;
  CREATE INDEX usage_event_time ON usage_events(event_time);
  CREATE TABLE scan_runs (
    id INTEGER PRIMARY KEY, completed_at TEXT NOT NULL, options TEXT NOT NULL, file_counts TEXT NOT NULL,
    warnings TEXT NOT NULL
  );
`;

export async function openUsageIndex(path: string): Promise<Database> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const handle = await open(path, "a", 0o600);
  try {
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
  const db = new Database(path, { strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 30000");
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    if (version > SCHEMA_VERSION) throw new Error(`Unsupported usage index schema version ${version}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Called under the scan write lock so two first-time scans can initialize safely. */
export function migrateUsageIndex(db: Database): void {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version > SCHEMA_VERSION) throw new Error(`Unsupported usage index schema version ${version}`);
  if (version === 0) {
    db.exec(SCHEMA);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
}

export class SourceIndex {
  constructor(readonly db: Database) {}

  saveRepo(repo: UsageRepo): void {
    this.db.query(`
      INSERT INTO repos VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET canonical_path = CASE WHEN excluded.available
        THEN excluded.canonical_path ELSE repos.canonical_path END,
        name = excluded.name, stable_id = COALESCE(excluded.stable_id, repos.stable_id), available = excluded.available
    `).run(repo.path, repo.canonicalPath, repo.name, repo.stableId, Number(repo.available));
  }

  source(path: string, kind: SourceRow["kind"], scope: string, machine: string | null, repoPath: string | null, external: boolean): SourceRow {
    return this.db.query<SourceRow, [string, string, string, string | null, string | null, number]>(`
      INSERT INTO sources(path, kind, scope, machine, repo_path, external) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, path) DO UPDATE SET scope = excluded.scope, machine = excluded.machine,
        repo_path = excluded.repo_path, external = excluded.external
      RETURNING *
    `).get(path, kind, scope, machine, repoPath, Number(external))!;
  }

  markUnseen(scope: string, seen: Set<string>): void {
    const old = this.db.query<{ id: number; path: string }, [string]>(
      "SELECT id, path FROM sources WHERE scope = ? AND status != 'retained'",
    ).all(scope);
    const retain = this.db.query("UPDATE sources SET status = 'retained' WHERE id = ?");
    for (const row of old) if (!seen.has(row.path)) retain.run(row.id);
  }

  status(id: number, status: SourceRow["status"]): void {
    this.db.query("UPDATE sources SET status = ? WHERE id = ?").run(status, id);
  }

  clearEvents(id: number): void {
    this.db.query("DELETE FROM source_events WHERE source_id = ?").run(id);
  }

  event(id: number, event: UsageEvent): void {
    const previous = this.db.query<{ observation: string }, [number, string]>(
      "SELECT observation FROM source_events WHERE source_id = ? AND event_key = ?",
    ).get(id, event.key);
    const merged = previous ? mergeEvent(JSON.parse(previous.observation), event) : event;
    this.db.query("INSERT OR REPLACE INTO source_events VALUES (?, ?, ?)").run(id, event.key, JSON.stringify(merged));
  }

  commitSource(
    id: number, fingerprint: string, identity: string, size: number, offset: number, checkpoint: string | null,
    content: { agent?: AgentObservation; state?: ParserState; needsPrompt?: boolean }, diagnostics: Diagnostics,
  ): void {
    this.db.query(`
      UPDATE sources SET fingerprint = ?, identity = ?, size = ?, offset = ?, checkpoint = ?,
        parser_version = ?, status = 'available', agent = ?, parser_state = ?, diagnostics = ?, uses_prompt = ?
      WHERE id = ?
    `).run(fingerprint, identity, size, offset, checkpoint, PARSER_VERSION,
      content.agent ? JSON.stringify(content.agent) : null, content.state ? JSON.stringify(content.state) : null,
      JSON.stringify(diagnostics), Number(!!content.needsPrompt), id);
  }
}
