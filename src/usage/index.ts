import { Database } from "bun:sqlite";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import type { UsageRepo } from "./agents";
import { mergeEvent, type ParserState } from "./parsers";
import type { AgentObservation, Diagnostics, Harness, UsageEvent } from "./types";

const SCHEMA_VERSION = 3;
export const PARSER_VERSION = 3;
export const AGENT_PARSER_VERSION = 4;

export function sessionParserVersion(harness: Harness): number {
  return harness === "claude" ? 6 : 4;
}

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
  CREATE TABLE repo_history_paths (id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (id, path)) WITHOUT ROWID;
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
  CREATE TABLE source_checkpoints (
    source_id INTEGER NOT NULL, checkpoint_key TEXT NOT NULL, PRIMARY KEY (source_id, checkpoint_key)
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
export function migrateUsageIndex(db: Database): boolean {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version > SCHEMA_VERSION) throw new Error(`Unsupported usage index schema version ${version}`);
  if (version === SCHEMA_VERSION) return false;
  if (version === 0) db.exec(SCHEMA);
  db.exec("CREATE TABLE IF NOT EXISTS repo_registry_names (repo_id TEXT PRIMARY KEY, name TEXT NOT NULL)");
  // Reconcile ownership and roles even when every v1 source has already disappeared.
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return true;
}

export class SourceIndex {
  changed = false;
  constructor(readonly db: Database) {}

  saveRepo(repo: UsageRepo, registryName: string): string {
    const existing = this.db.query<{ canonical_path: string; name: string; stable_id: string | null; available: number }, [string]>(
      "SELECT canonical_path, name, stable_id, available FROM repos WHERE path = ?",
    ).get(repo.path);
    const canonical = !repo.available && existing ? existing.canonical_path : repo.canonicalPath;
    const stable = repo.stableId ?? existing?.stable_id ?? null;
    const id = stable ?? `path:${canonical}`;
    this.db.query(`
      INSERT INTO repo_registry_names VALUES (?, ?)
      ON CONFLICT(repo_id) DO UPDATE SET name = excluded.name WHERE name != excluded.name
    `).run(id, registryName);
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
    this.db.query("INSERT OR IGNORE INTO repo_history_paths VALUES (?, ?)").run(id, repo.path);
    this.db.query("INSERT OR IGNORE INTO repo_history_paths VALUES (?, ?)").run(id, canonical);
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
    } else if (existing) {
      // Moving a checkpoint between configured roots changes discovery, not
      // the provenance of the observations it already contains.
      if (existing.parser_version > 0) {
        machine = existing.machine;
        external = !!existing.external;
      }
      if (existing.scope === scope && existing.machine === machine && existing.external === Number(external)) return existing;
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
      "SELECT id, scope FROM sources WHERE kind IN ('claude', 'codex', 'agy') AND repo_path IS NULL AND superseded = 0",
    ).all();
    for (const source of sources) if (!scopes.has(source.scope)) this.status(source.id, "unscanned");
  }

  markUnregisteredRepos(registered: Set<string>): void {
    const sources = this.db.query<{ id: number; repo_path: string }, []>(
      "SELECT id, repo_path FROM sources WHERE repo_path IS NOT NULL AND superseded = 0",
    ).all();
    for (const source of sources) if (!registered.has(source.repo_path)) this.status(source.id, "unscanned");
  }

  status(id: number, status: SourceRow["status"]): void {
    const result = this.db.query("UPDATE sources SET status = ? WHERE id = ? AND status != ?").run(status, id, status);
    if (result.changes) this.changed = true;
  }

  replaceObservedEvents(previous: SourceRow, replacement: number, sessionId: string): void {
    const candidates = this.db.query<{ id: number }, [string, SourceRow["kind"], number, string, number]>(`
      SELECT id FROM sources WHERE path = ? AND kind = ? AND external = ?
        AND json_extract(parser_state, '$.session.id') = ? AND id != ? ORDER BY observed_at ASC
    `).all(previous.path, previous.kind, previous.external, sessionId, replacement);
    // A different counter value in the same source at the same logical event
    // is correction evidence. An independently discovered file is just a copy.
    const paired = this.db.query<{
      event_key: string; before: string; after: string; revision: number; published: number;
    }, [number, number]>(`
      SELECT old.event_key, old.observation AS before, current.observation AS after, old.revision, current.revision AS published
      FROM source_events AS old JOIN source_events AS current USING(event_key)
      WHERE old.source_id = ? AND current.source_id = ?
    `);
    const revise = this.db.query("UPDATE source_events SET revision = ? WHERE source_id = ? AND event_key = ?");
    const remove = this.db.query("DELETE FROM source_events WHERE source_id = ? AND event_key = ?");
    const removeEmpty = this.db.query(`
      DELETE FROM sources WHERE id = ? AND NOT EXISTS(SELECT 1 FROM source_events WHERE source_id = sources.id)
        AND (json_extract(diagnostics, '$.unverifiedFork') IS NULL OR
          NOT EXISTS(SELECT 1 FROM source_checkpoints WHERE source_id = sources.id))
      RETURNING id
    `);
    const removedUsage = this.db.query<{ event_key: string; revision: number; observation: string }, [number, number, number, number]>(`
      SELECT event_key, revision, observation FROM source_events WHERE source_id = ?
        AND event_key NOT IN (SELECT event_key FROM source_events WHERE source_id = ?)
        AND (event_key IN (SELECT checkpoint_key FROM source_checkpoints WHERE source_id = ?)
          OR event_key IN (SELECT 'interval:' || checkpoint_key FROM source_checkpoints WHERE source_id = ?))
    `);
    const rememberRemoval = this.db.query("INSERT INTO source_events VALUES (?, ?, ?, ?)");
    const matchCheckpoints = this.db.query(`
      DELETE FROM source_checkpoints WHERE source_id = ? AND
        checkpoint_key IN (SELECT checkpoint_key FROM source_checkpoints WHERE source_id = ?)
    `);
    for (const { id } of candidates) {
      for (const row of paired.all(id, replacement)) {
        const before: UsageEvent = JSON.parse(row.before);
        const after: UsageEvent = JSON.parse(row.after);
        if (before.claudeFinal && !after.claudeFinal) continue;
        if ((before.claudeBlocks ?? 0) > (after.claudeBlocks ?? 0) &&
            after.output !== null && (before.output ?? -1) > after.output &&
            after.claudeSnapshots?.every(snapshot => before.claudeSnapshots?.includes(snapshot))) continue;
        const changedUsage = before.time !== after.time || before.input !== after.input || before.output !== after.output ||
          before.cacheRead !== after.cacheRead || before.cacheWrite !== after.cacheWrite || before.reasoning !== after.reasoning;
        const revision = changedUsage ? Math.max(row.revision + 1, Date.now()) : row.revision;
        revise.run(Math.max(revision, row.published), replacement, row.event_key);
        remove.run(id, row.event_key);
      }
      if (previous.kind === "codex") {
        for (const row of removedUsage.all(id, replacement, replacement, replacement)) {
          const old: UsageEvent = JSON.parse(row.observation);
          const revision = old.suppressed ? row.revision : Math.max(row.revision + 1, Date.now());
          const tombstone: UsageEvent = {
            key: row.event_key, time: old.time, model: old.model, input: null, output: null,
            cacheRead: null, cacheWrite: null, reasoning: null, counters: {}, suppressed: true,
          };
          rememberRemoval.run(replacement, tombstone.key, JSON.stringify(tombstone), revision);
          remove.run(id, row.event_key);
        }
        matchCheckpoints.run(id, replacement);
      }
      if (removeEmpty.get(id)) this.db.query("DELETE FROM source_checkpoints WHERE source_id = ?").run(id);
    }
  }

  checkpoint(id: number, key: string): void {
    this.db.query("INSERT OR IGNORE INTO source_checkpoints VALUES (?, ?)").run(id, key);
  }

  event(id: number, event: UsageEvent): void {
    const previous = this.db.query<{ observation: string }, [number, string]>(
      "SELECT observation FROM source_events WHERE source_id = ? AND event_key = ?",
    ).get(id, event.key);
    const earlier: UsageEvent | null = previous ? JSON.parse(previous.observation) : null;
    const merged = earlier ? mergeEvent(earlier, event) : event;
    if (earlier?.claudeBlocks && event.claudeBlocks) {
      merged.claudeBlocks = earlier.claudeBlocks + event.claudeBlocks;
      merged.claudeSnapshots = [...new Set([...(earlier.claudeSnapshots ?? []), ...(event.claudeSnapshots ?? [])])];
    }
    this.db.query(`
      INSERT INTO source_events(source_id, event_key, observation) VALUES (?, ?, ?)
      ON CONFLICT(source_id, event_key) DO UPDATE SET observation = excluded.observation
    `).run(id, event.key, JSON.stringify(merged));
  }

  commitSource(
    id: number, fingerprint: string, identity: string, size: number, offset: number, checkpoint: string | null,
    content: { agent?: AgentObservation; state?: ParserState; needsPrompt?: boolean; parserVersion?: number }, diagnostics: Diagnostics,
    warnings: { code: string; path: string; count?: number }[] = [],
  ): void {
    this.db.query(`
      UPDATE sources SET fingerprint = ?, identity = ?, size = ?, offset = ?, checkpoint = ?,
        parser_version = ?, observed_at = ?, status = 'available', agent = ?, parser_state = ?, diagnostics = ?, uses_prompt = ?,
        source_warnings = ?
      WHERE id = ?
    `).run(fingerprint, identity, size, offset, checkpoint, content.parserVersion ?? PARSER_VERSION, Date.now(),
      content.agent ? JSON.stringify(content.agent) : null, content.state ? JSON.stringify(content.state) : null,
      JSON.stringify(diagnostics), Number(!!content.needsPrompt), JSON.stringify(warnings), id);
    this.changed = true;
  }
}
