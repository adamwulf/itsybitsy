import { Database } from "bun:sqlite";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import type { UsageRepo } from "./agents";
import { mergeEvent, type ParserState } from "./parsers";
import type { AgentObservation, Diagnostics, Harness, UsageEvent } from "./types";

const SCHEMA_VERSION = 1;
export const PARSER_VERSION = 2;

export interface SourceRow {
  id: number;
  path: string;
  kind: Harness | "agent" | "lmstudio-chat" | "lmstudio-log";
  scope: string;
  machine: string | null;
  repo_path: string | null;
  repo_identity: string | null;
  external: number;
  fingerprint: string;
  identity: string;
  size: number;
  offset: number;
  checkpoint: string | null;
  parser_version: number;
  observed_at: number;
  status: "available" | "retained" | "unreadable" | "unscanned";
  agent: string | null;
  parser_state: string | null;
  diagnostics: string;
  source_warnings: string;
  uses_prompt: number;
}

const SCHEMA = `
  CREATE TABLE repos (
    path TEXT PRIMARY KEY, canonical_path TEXT NOT NULL, name TEXT NOT NULL, stable_id TEXT, available INTEGER NOT NULL
  );
  CREATE TABLE repo_history (id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL, metadata_scanned INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE reconciliation_warnings (warnings TEXT NOT NULL);
  CREATE TABLE agy_conversations (
    scope TEXT NOT NULL, conversation_id TEXT NOT NULL, workspaces TEXT NOT NULL, parent_id TEXT,
    PRIMARY KEY (scope, conversation_id)
  ) WITHOUT ROWID;
  CREATE TABLE sources (
    id INTEGER PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL,
    machine TEXT, repo_path TEXT, repo_identity TEXT, external INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT NOT NULL DEFAULT '', identity TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0,
    offset INTEGER NOT NULL DEFAULT 0, checkpoint TEXT, parser_version INTEGER NOT NULL DEFAULT 0,
    observed_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unreadable', agent TEXT, parser_state TEXT, superseded INTEGER NOT NULL DEFAULT 0,
    diagnostics TEXT NOT NULL DEFAULT '{"malformed":0,"unsupported":0,"missingCounters":0}',
    source_warnings TEXT NOT NULL DEFAULT '[]',
    uses_prompt INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX source_current_path ON sources(kind, path) WHERE superseded = 0;
  CREATE INDEX sources_scope ON sources(scope);
  CREATE TABLE source_events (
    source_id INTEGER NOT NULL REFERENCES sources(id), event_key TEXT NOT NULL, observation TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source_id, event_key)
  ) WITHOUT ROWID;
  CREATE TABLE agents (
    agent_key TEXT PRIMARY KEY, machine TEXT NOT NULL, repo_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    created_at TEXT, harness TEXT NOT NULL, provider TEXT NOT NULL, configured_model TEXT,
    declared_type TEXT, role TEXT NOT NULL, role_source TEXT NOT NULL, observation TEXT NOT NULL
  );
  CREATE TABLE sessions (
    session_key TEXT PRIMARY KEY, machine TEXT, harness TEXT NOT NULL, provider TEXT NOT NULL,
    session_id TEXT NOT NULL, repo_id TEXT, agent_key TEXT, attribution TEXT NOT NULL, observation TEXT NOT NULL,
    event_hash TEXT NOT NULL
  );
  CREATE TABLE usage_events (
    session_key TEXT NOT NULL REFERENCES sessions(session_key), event_key TEXT NOT NULL,
    event_time TEXT, model TEXT NOT NULL, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
    reasoning INTEGER, time_uncertain INTEGER NOT NULL, counters TEXT NOT NULL, source_ids TEXT NOT NULL,
    provider TEXT, owner_uncertain INTEGER NOT NULL,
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
  changed = false;
  constructor(readonly db: Database) {}

  saveRepo(repo: UsageRepo): string {
    const existing = this.db.query<{ canonical_path: string; name: string; stable_id: string | null; available: number }, [string]>(
      "SELECT canonical_path, name, stable_id, available FROM repos WHERE path = ?",
    ).get(repo.path);
    const canonical = !repo.available && existing ? existing.canonical_path : repo.canonicalPath;
    const stable = repo.stableId ?? existing?.stable_id ?? null;
    const id = stable ?? `path:${canonical}`;
    if (existing?.canonical_path === canonical && existing.name === repo.name && existing.stable_id === stable &&
        existing.available === Number(repo.available)) return id;
    this.db.query(`
      INSERT INTO repos VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET canonical_path = excluded.canonical_path, name = excluded.name,
        stable_id = excluded.stable_id, available = excluded.available
    `).run(repo.path, canonical, repo.name, stable, Number(repo.available));
    this.db.query(`
      INSERT INTO repo_history(id, path, name) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET path = excluded.path, name = excluded.name
    `).run(id, repo.path, repo.name);
    if (stable) {
      this.db.query("UPDATE sources SET repo_identity = ? WHERE repo_identity = ?").run(id, `path:${canonical}`);
    }
    this.changed = true;
    return id;
  }

  repoScanned(id: string, complete: boolean): void {
    if (this.db.query("UPDATE repo_history SET metadata_scanned = ? WHERE id = ? AND metadata_scanned != ?")
      .run(Number(complete), id, Number(complete)).changes) this.changed = true;
  }

  source(path: string, kind: SourceRow["kind"], scope: string, machine: string | null,
    repoPath: string | null, external: boolean, repoIdentity: string | null = null): SourceRow {
    const existing = this.db.query<SourceRow, [string, string]>(
      "SELECT * FROM sources WHERE path = ? AND kind = ? AND superseded = 0",
    ).get(path, kind);
    if (existing && existing.repo_identity !== repoIdentity) {
      this.supersede(existing.id);
    } else if (existing?.scope === scope && existing.machine === machine && existing.external === Number(external)) {
      return existing;
    }
    this.changed = true;
    return this.db.query<SourceRow, [string, string, string, string | null, string | null, string | null, number]>(`
      INSERT INTO sources(path, kind, scope, machine, repo_path, repo_identity, external) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, path) WHERE superseded = 0 DO UPDATE SET scope = excluded.scope, machine = excluded.machine,
        repo_path = excluded.repo_path, repo_identity = excluded.repo_identity, external = excluded.external
      RETURNING *
    `).get(path, kind, scope, machine, repoPath, repoIdentity, Number(external))!;
  }

  supersede(id: number): void {
    this.db.query("UPDATE sources SET status = 'retained', superseded = 1 WHERE id = ?").run(id);
    this.changed = true;
  }

  markUnseen(scope: string, seen: Set<string>, denied: string[] = []): number {
    const old = this.db.query<{ id: number; path: string }, [string]>(
      "SELECT id, path FROM sources WHERE scope = ? AND superseded = 0",
    ).all(scope);
    let unreadable = 0;
    for (const row of old) if (!seen.has(row.path)) {
      const deniedFile = denied.some(path => row.path.startsWith(`${path}/`));
      if (deniedFile) unreadable++;
      this.status(row.id, deniedFile ? "unreadable" : "retained");
    }
    return unreadable;
  }

  markUnscannedRoots(scopes: Set<string>): void {
    const sources = this.db.query<{ id: number; scope: string }, []>(
      "SELECT id, scope FROM sources WHERE kind IN ('claude', 'codex', 'agy') AND superseded = 0",
    ).all();
    for (const source of sources) if (!scopes.has(source.scope)) this.status(source.id, "unscanned");
  }

  status(id: number, status: SourceRow["status"]): void {
    const result = this.db.query("UPDATE sources SET status = ? WHERE id = ? AND status != ?").run(status, id, status);
    if (result.changes) this.changed = true;
  }

  clearEvents(id: number): void {
    this.db.query("DELETE FROM source_events WHERE source_id = ?").run(id);
  }

  replaceObservedEvents(previous: SourceRow, replacement: number): void {
    const old = this.db.query<{ count: number }, [number]>(`
      SELECT count(*) AS count FROM source_events WHERE source_id = ?
    `);
    // A different counter value in the same source at the same logical event
    // is correction evidence. An independently discovered file is just a copy.
    this.db.query(`
      UPDATE source_events AS current SET revision = (
        SELECT CASE WHEN previous.observation != current.observation
          THEN MAX(previous.revision + 1, ?) ELSE previous.revision END
        FROM source_events AS previous
        WHERE previous.source_id = ? AND previous.event_key = current.event_key
      ) WHERE current.source_id = ? AND current.event_key IN (SELECT event_key FROM source_events WHERE source_id = ?)
    `).run(Date.now(), previous.id, replacement, previous.id);
    this.db.query(`
      DELETE FROM source_events WHERE source_id = ? AND
        event_key IN (SELECT event_key FROM source_events WHERE source_id = ?)
    `).run(previous.id, replacement);
    if (!old.get(previous.id)?.count) this.db.query("DELETE FROM sources WHERE id = ?").run(previous.id);
  }

  event(id: number, event: UsageEvent): void {
    const previous = this.db.query<{ observation: string }, [number, string]>(
      "SELECT observation FROM source_events WHERE source_id = ? AND event_key = ?",
    ).get(id, event.key);
    const merged = previous ? mergeEvent(JSON.parse(previous.observation), event) : event;
    this.db.query(`
      INSERT INTO source_events(source_id, event_key, observation) VALUES (?, ?, ?)
      ON CONFLICT(source_id, event_key) DO UPDATE SET observation = excluded.observation
    `).run(id, event.key, JSON.stringify(merged));
  }

  commitSource(
    id: number, fingerprint: string, identity: string, size: number, offset: number, checkpoint: string | null,
    content: { agent?: AgentObservation; state?: ParserState; needsPrompt?: boolean }, diagnostics: Diagnostics,
    warnings: { code: string; path: string; count?: number }[] = [],
  ): void {
    this.db.query(`
      UPDATE sources SET fingerprint = ?, identity = ?, size = ?, offset = ?, checkpoint = ?,
        parser_version = ?, observed_at = ?, status = 'available', agent = ?, parser_state = ?, diagnostics = ?, uses_prompt = ?,
        source_warnings = ?
      WHERE id = ?
    `).run(fingerprint, identity, size, offset, checkpoint, PARSER_VERSION, Date.now(),
      content.agent ? JSON.stringify(content.agent) : null, content.state ? JSON.stringify(content.state) : null,
      JSON.stringify(diagnostics), Number(!!content.needsPrompt), JSON.stringify(warnings), id);
    this.changed = true;
  }
}
