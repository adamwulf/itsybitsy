import { Database } from "bun:sqlite";
import { open, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { flock, LOCK_EX, LOCK_NB } from "../file-lock";
import { userHome } from "../home";
import { runtimeDir } from "../runtime-names";
import { reconcileLocalUsage, sourceHasMissingCounters, SYSTEM_REPO_ID } from "./report";
import { utcTime, type Harness, type UsageFreshness } from "./types";

export type { UsageFreshness } from "./types";

export const USAGE_SNAPSHOT_VERSION = 1;
export const MAX_USAGE_SNAPSHOT_BYTES = 1024 * 1024 * 1024;
const APPLICATION_ID = 0x49425553; // IBUS

// The wire schema is an allowlist. Neither the index's tables nor its SQLite
// pages are copied to a publication.
const SCHEMA = {
  snapshot: `CREATE TABLE snapshot (
    id INTEGER PRIMARY KEY CHECK (id = 1), scan_completed_at TEXT NOT NULL, fetched_at TEXT
  ) STRICT`,
  repos: `CREATE TABLE repos (
    repo_id TEXT PRIMARY KEY, name TEXT NOT NULL, display_name TEXT NOT NULL, metadata_scanned INTEGER NOT NULL
  ) STRICT`,
  agents: `CREATE TABLE agents (
    agent_key TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(repo_id), agent_id TEXT NOT NULL,
    created_at TEXT, harness TEXT NOT NULL, provider TEXT NOT NULL, configured_model TEXT, declared_type TEXT,
    role TEXT NOT NULL, role_source TEXT NOT NULL
  ) STRICT`,
  sessions: `CREATE TABLE sessions (
    session_key TEXT PRIMARY KEY, harness TEXT NOT NULL, provider TEXT NOT NULL, session_id TEXT NOT NULL,
    repo_id TEXT REFERENCES repos(repo_id), agent_key TEXT REFERENCES agents(agent_key),
    attribution TEXT NOT NULL, owner TEXT NOT NULL, first_observed_at TEXT, missing_counters INTEGER NOT NULL
  ) STRICT`,
  usage_events: `CREATE TABLE usage_events (
    session_key TEXT NOT NULL REFERENCES sessions(session_key), event_key TEXT NOT NULL,
    event_time TEXT, model TEXT NOT NULL, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
    reasoning INTEGER, time_uncertain INTEGER NOT NULL, provider TEXT, owner_uncertain INTEGER NOT NULL,
    PRIMARY KEY (session_key, event_key)
  ) STRICT, WITHOUT ROWID`,
  coverage: `CREATE TABLE coverage (
    harness TEXT PRIMARY KEY, sessions INTEGER NOT NULL, metered_sessions INTEGER NOT NULL,
    sessions_missing_counters INTEGER NOT NULL, agents INTEGER NOT NULL, available_files INTEGER NOT NULL,
    retained_files INTEGER NOT NULL, unreadable_files INTEGER NOT NULL
  ) STRICT`,
};

export function usageDirectory(home = userHome()): string {
  return join(runtimeDir(home), "usage");
}

export const usageIndexPath = (dir = usageDirectory()) => join(dir, "index.sqlite");
export const publishedUsagePath = (dir = usageDirectory()) => join(dir, "published.sqlite");

const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";
const key = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const repoKey = (value: string | null) => value?.startsWith("path:") ? `opaque:${key(value)}` : value;
const pathLabel = /(?:^|:)(?:[/\\]|[a-z]:[/\\])/i;
const label = (value: string | null) => value !== null && pathLabel.test(value) ? "unknown" : value;
const identity = (value: string) => pathLabel.test(value) ? `opaque:${key(value)}` : value;

export function readUsageFreshness(db: Database): UsageFreshness {
  const row = db.query<UsageFreshness, []>(
    "SELECT scan_completed_at AS scanCompletedAt, fetched_at AS fetchedAt FROM snapshot WHERE id = 1",
  ).get();
  if (!row || utcTime(row.scanCompletedAt) !== row.scanCompletedAt ||
      (row.fetchedAt !== null && utcTime(row.fetchedAt) !== row.fetchedAt)) {
    throw new Error("Invalid usage snapshot timestamps");
  }
  return row;
}

export async function cachedUsageFreshness(path: string): Promise<UsageFreshness | null> {
  try { await stat(path); } catch (err) { if (missing(err)) return null; throw err; }
  using db = new Database(path, { readonly: true, strict: true });
  return readUsageFreshness(db);
}

/** Only called on a new temporary copy after length, digest and FIN verify. */
export async function verifyReceivedUsage(path: string, fetchedAt: string): Promise<UsageFreshness> {
  const header = Buffer.from(await Bun.file(path).slice(0, 100).arrayBuffer());
  // Rollback-journal database header, with no dependency on a WAL or SHM file.
  if (header.length !== 100 || header.toString("latin1", 0, 16) !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) {
    throw new Error("Invalid standalone usage snapshot");
  }
  using db = new Database(path, { strict: true, readwrite: true });
  db.exec("PRAGMA trusted_schema = OFF");
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version !== USAGE_SNAPSHOT_VERSION) throw new Error(`Unsupported usage snapshot version ${version}`);
  const app = db.query<{ application_id: number }, []>("PRAGMA application_id").get()!.application_id;
  const schema = db.query<{ name: string; sql: string }, []>("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL").all();
  if (app !== APPLICATION_ID || schema.length !== Object.keys(SCHEMA).length ||
      schema.some(({ name, sql }) => SCHEMA[name as keyof typeof SCHEMA] !== sql)) {
    throw new Error("Unexpected usage snapshot schema");
  }
  const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
  const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count;
  if (pageSize * pages !== header.readUInt32BE(28) * pageSize || pageSize * pages !== Bun.file(path).size ||
      db.query<{ integrity_check: string }, []>("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
      db.query("PRAGMA foreign_key_check").get()) {
    throw new Error("Corrupt usage snapshot");
  }
  const freshness = readUsageFreshness(db);
  if (freshness.fetchedAt !== null) throw new Error("Expected a published usage snapshot");
  db.query("UPDATE snapshot SET fetched_at = ? WHERE id = 1").run(fetchedAt);
  return { scanCompletedAt: freshness.scanCompletedAt, fetchedAt };
}

/** Populate the same read schema for publication and for future local queries. */
export async function projectUsageIndex(path: string, output: Database): Promise<UsageFreshness | null> {
  try { await stat(path); } catch (err) { if (missing(err)) return null; throw err; }
  using index = new Database(path, { readonly: true, strict: true });
  // A scan does not block readers, except for a moment when it closes the last
  // connection: SQLite then locks the index while it cleans up the WAL.
  index.exec("PRAGMA busy_timeout = 30000");
  index.exec("BEGIN");
  if (!index.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'scan_runs'").get()) return null;
  const scan = index.query<{ completed_at: string }, []>("SELECT completed_at FROM scan_runs ORDER BY id DESC LIMIT 1").get();
  if (!scan) return null;
  using local = new Database(":memory:");
  const agyScope = `agy:${join(userHome(), ".gemini", "antigravity-cli", "brain")}`;
  const mixed = index.query(`
    SELECT 1 FROM sources WHERE external != 0
    UNION ALL SELECT 1 FROM agy_conversations WHERE scope != ? LIMIT 1
  `).get(agyScope);
  if (mixed) await reconcileLocalUsage(index, local);
  const normalized = mixed ? local : index;
  const sources = new Map(index.query<{
    id: number; kind: string; status: string; parser_state: string | null; parser_version: number; diagnostics: string;
  }, []>("SELECT id, kind, status, parser_state, parser_version, diagnostics FROM sources WHERE external = 0").all()
    .map(source => [source.id, source]));
  const coveredRepos = new Map(index.query<{ id: string; name: string; metadata_scanned: number }, []>(
    "SELECT id, name, metadata_scanned FROM repo_history",
  ).all().map(row => [row.id, row]));
  // A committed index from before registry names were stored is still publishable.
  const registryNames = new Map(index.query("SELECT 1 FROM sqlite_schema WHERE name = 'repo_registry_names'").get()
    ? index.query<{ repo_id: string; name: string }, []>("SELECT repo_id, name FROM repo_registry_names").all()
      .map(row => [row.repo_id, row.name]) : []);

  output.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${USAGE_SNAPSHOT_VERSION}; PRAGMA foreign_keys = ON`);
  output.transaction(() => {
    output.exec(Object.values(SCHEMA).join(";\n"));
    output.query("INSERT INTO snapshot VALUES (1, ?, NULL)").run(scan.completed_at);
    const insert = (table: keyof typeof SCHEMA, count: number) => output.query(
      `INSERT INTO ${table} VALUES (${Array(count).fill("?").join(", ")})`,
    );
    const addRepo = insert("repos", 4);
    const seen = new Set<string>();
    const repo = (id: string | null) => {
      const exported = repoKey(id);
      if (id !== null && exported !== null && !seen.has(id)) {
        const row = coveredRepos.get(id);
        const display = id === SYSTEM_REPO_ID ? "@system" : label(row?.name ?? null) ?? "Unknown repo";
        addRepo.run(exported, label(registryNames.get(id) ?? null) ?? display, display, row?.metadata_scanned ?? 0);
        seen.add(id);
      }
      return exported;
    };
    for (const id of coveredRepos.keys()) repo(id);
    const addAgent = insert("agents", 10);
    const agents = normalized.query<{
      agent_key: string; repo_id: string; agent_id: string; created_at: string | null; harness: string;
      provider: string; configured_model: string | null; declared_type: string | null; role: string; role_source: string;
    }, []>(`
      SELECT agent_key, repo_id, agent_id, created_at, harness, provider, configured_model, declared_type, role, role_source FROM agents
    `);
    for (const a of agents.iterate()) addAgent.run(
      key(a.agent_key), repo(a.repo_id), identity(a.agent_id), a.created_at, a.harness, label(a.provider),
      label(a.configured_model), label(a.declared_type), a.role, a.role_source,
    );

    const addSession = insert("sessions", 10);
    const sessions = normalized.query<{
      session_key: string; harness: Harness; provider: string; session_id: string; repo_id: string | null;
      agent_key: string | null; attribution: string; sources: string; metered: number;
    }, []>(`
      SELECT session_key, harness, provider, session_id, repo_id, agent_key, attribution,
             json_extract(observation, '$.sources') AS sources,
             EXISTS(SELECT 1 FROM usage_events e WHERE e.session_key = sessions.session_key
               AND COALESCE(input, output, cache_read, cache_write, reasoning) IS NOT NULL) AS metered
      FROM sessions
    `);
    for (const s of sessions.iterate()) {
      const unresolved = s.attribution === "ambiguous" || s.attribution === "unresolved_worktree" ||
        (s.attribution === "cwd" && s.repo_id !== null && coveredRepos.get(s.repo_id)?.metadata_scanned !== 1);
      const owner = unresolved ? "unresolved" : s.agent_key ? "agent" : "standalone";
      let first: string | null = null;
      let missing = 0;
      for (const id of JSON.parse(s.sources) as number[]) {
        const source = sources.get(id);
        if (!source?.parser_state) continue;
        const state = JSON.parse(source.parser_state);
        if (state.session.id !== s.session_id) continue;
        const time: string | undefined = state.session.forkedFrom ? state.codexStart ?? state.firstTime : state.firstTime;
        if (time && (!first || time < first)) first = time;
        if (sourceHasMissingCounters(s.harness, !!s.metered, source)) missing = 1;
      }
      addSession.run(key(s.session_key), s.harness, label(s.provider), identity(s.session_id), repo(s.repo_id),
        s.agent_key === null ? null : key(s.agent_key), s.attribution, owner, first, missing);
    }
    const addEvent = insert("usage_events", 12);
    for (const e of normalized.query<{
      session_key: string; event_key: string; event_time: string | null; model: string; provider: string | null;
      input: number | null; output: number | null; cache_read: number | null; cache_write: number | null;
      reasoning: number | null; time_uncertain: number; owner_uncertain: number;
    }, []>(`
      SELECT session_key, event_key, event_time, model, input, output, cache_read, cache_write, reasoning,
             time_uncertain, provider, owner_uncertain FROM usage_events
    `).iterate()) {
      addEvent.run(key(e.session_key), key(e.event_key), e.event_time, label(e.model), e.input, e.output,
        e.cache_read, e.cache_write, e.reasoning, e.time_uncertain, label(e.provider), e.owner_uncertain);
    }
    output.exec(`
      UPDATE sessions SET missing_counters = 1 WHERE session_key IN (
        SELECT session_key FROM usage_events WHERE COALESCE(input, output, cache_read, cache_write, reasoning) IS NULL
      );
      INSERT INTO coverage
        WITH harnesses(harness) AS (VALUES ('claude'), ('codex'), ('agy'))
        SELECT harness,
          (SELECT COUNT(*) FROM sessions s WHERE s.harness = h.harness),
          (SELECT COUNT(*) FROM sessions s WHERE s.harness = h.harness AND EXISTS (
            SELECT 1 FROM usage_events e WHERE e.session_key = s.session_key
              AND COALESCE(input, output, cache_read, cache_write, reasoning) IS NOT NULL)),
          (SELECT COUNT(*) FROM sessions s WHERE s.harness = h.harness AND s.missing_counters = 1),
          (SELECT COUNT(*) FROM agents a WHERE a.harness = h.harness), 0, 0, 0
        FROM harnesses h;
    `);
    const files = new Map<string, [number, number, number]>();
    for (const { kind, status, parser_state } of sources.values()) {
      const counts = files.get(kind) ?? [0, 0, 0];
      if (status === "available") counts[0]++;
      if (status !== "available" && parser_state) counts[1]++;
      if (status === "unreadable") counts[2]++;
      files.set(kind, counts);
    }
    const update = output.query("UPDATE coverage SET available_files = ?, retained_files = ?, unreadable_files = ? WHERE harness = ?");
    for (const [harness, counts] of files) update.run(...counts, harness);
  })();
  return readUsageFreshness(output);
}

/** Same-directory rename publishes one complete, standalone copy. */
export async function publishUsageSnapshot(dir = usageDirectory(), signal?: AbortSignal): Promise<UsageFreshness | null> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = await open(join(dir, "publish.lock"), "a", 0o600);
  const temp = join(dir, `publish-${crypto.randomUUID()}.tmp`);
  try {
    const deadline = performance.now() + 30_000;
    while (flock(lock.fd, LOCK_EX | LOCK_NB) !== 0) {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw new Error("Timed out acquiring the usage publication lock");
      await Bun.sleep(50);
    }
    signal?.throwIfAborted();
    await (await open(temp, "wx", 0o600)).close();
    let freshness: UsageFreshness | null;
    {
      using output = new Database(temp, { strict: true });
      freshness = await projectUsageIndex(usageIndexPath(dir), output);
    }
    if (freshness) {
      if (Bun.file(temp).size > MAX_USAGE_SNAPSHOT_BYTES) throw new Error("Usage snapshot exceeds the size limit");
      signal?.throwIfAborted();
      await rename(temp, publishedUsagePath(dir));
    }
    return freshness;
  } finally {
    try { await rm(temp, { force: true }); } finally { await lock.close(); }
  }
}
