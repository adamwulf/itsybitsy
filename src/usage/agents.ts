import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isCodexBackedCli, metadataCli } from "../agent-cli";
import { isCoordinatorType } from "../coordinator-type-names";
import { archiveDir, agentsDir, legacyRuntimeDir, repoIdFile } from "../runtime-names";
import { isRepoId } from "../repo-id";
import { repoDisplayName, type RepoEntry } from "../registry";
import { isValidSessionId } from "../validation";
import { asObject, asString, utcTime, type AgentObservation, type Harness, type ReviewWorkload, type Role, type RoleSource } from "./types";

export interface UsageRepo {
  path: string;
  canonicalPath: string;
  name: string;
  stableId: string | null;
  available: boolean;
}

export function agentRoots(path: string) {
  return [
    { path: agentsDir(path), archived: false },
    { path: archiveDir(path), archived: true },
    { path: join(legacyRuntimeDir(path), "agents"), archived: false },
    { path: join(legacyRuntimeDir(path), "archive"), archived: true },
  ];
}

export async function describeRepo(repo: RepoEntry): Promise<UsageRepo> {
  const canonicalPath = await realPath(repo.path);
  const available = await stat(repo.path).then(info => info.isDirectory(), () => false);
  let stableId: string | null = null;
  for (const file of [repoIdFile(repo.path), join(legacyRuntimeDir(repo.path), "repo-id")]) {
    const candidate = await Bun.file(file).text().then(asString, () => null);
    if (candidate && isRepoId(candidate)) {
      stableId = candidate;
      break;
    }
  }
  return { path: repo.path, canonicalPath, name: repoDisplayName(repo), stableId, available };
}

export async function realPath(path: string): Promise<string> {
  // Session worktrees often no longer exist. Resolve the nearest existing
  // ancestor so symlinked repository registrations still match old worktrees.
  let candidate = path;
  const suffix: string[] = [];
  while (true) {
    try {
      return join(await realpath(candidate), ...suffix);
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return path;
      suffix.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

const REVIEW_TASK = /^(?:(?:please\s+)?(?:independently\s+)?(?:review|audit|verify|re-review)\b|(?:you are|act as)\s+(?:an?\s+)?(?:independent\s+)?reviewer\b)/i;
const IMPLEMENTATION_TASK = /(?:^|\b(?:and|then)\s+)(?:implement|fix|build|refactor|write code|address the findings)\b/i;
const OWN_WORK = /\b(?:your own|your (?:diff|changes|work)|after (?:implementing|fixing))\b/i;

function assignmentRole(prompt: string | null): "reviewer" | "mixed" | null {
  if (!prompt) return null;
  // The saved prompt can contain shared instructions and examples after the
  // initial task. Only use the first assignment paragraph, outside quotes.
  const assignment = prompt.trim().split(/\n\s*\n/, 1)[0]!
    .replace(/^\s*(?:task|assignment):\s*/i, "");
  if (!REVIEW_TASK.test(assignment) || OWN_WORK.test(assignment)) return null;
  return IMPLEMENTATION_TASK.test(assignment) ? "mixed" : "reviewer";
}

export function classifyRole(
  id: string, type: string | null, worker: boolean | null,
): Pick<AgentObservation, "role" | "roleSource" | "roleConfidence"> {
  const role = (role: Role, roleSource: RoleSource, roleConfidence: AgentObservation["roleConfidence"]) =>
    ({ role, roleSource, roleConfidence });
  if (id === "@system" || id === "coordinator") return role("coordinator", "coordinator_identity", "high");
  if (isCoordinatorType(type)) return role("coordinator", "declared_type", "high");
  if (type === "manager" || type === "worker") return role(type, "declared_type", "high");
  if (worker !== null) return role(worker ? "worker" : "manager", "legacy_worker", "inferred");
  return role("unknown", "unknown", null);
}

export function reviewWorkload(agent: AgentObservation): ReviewWorkload | undefined {
  if (agent.reviewWorkload) return agent.reviewWorkload;
  // Retained metadata can outlive the file, including old index observations.
  if (agent.declaredType === "reviewer") return { kind: "reviewer", source: "declared_type" };
  if (String(agent.roleSource) === "assignment_inferred") {
    return { kind: String(agent.role) === "reviewer" ? "reviewer" : "mixed", source: "assignment_inferred" };
  }
}

export function needsSavedPrompt(meta: Record<string, unknown>): boolean {
  const id = asString(meta.id);
  const type = asString(meta.agentType);
  return !asString(meta.prompt) && id !== "@system" && id !== "coordinator" &&
    !isCoordinatorType(type) && type !== "reviewer";
}

export function sessionIds(agent: AgentObservation): { harness: Harness; id: string }[] {
  const sessions = Object.entries(agent.sessions).map(([harness, id]) => ({ harness: harness as Harness, id }));
  if (agent.transcriptSessionId && agent.transcriptSessionId !== agent.sessions[agent.harness]) {
    sessions.push({ harness: agent.harness, id: agent.transcriptSessionId });
  }
  return [...sessions, ...agent.sessionHistory ?? []];
}

function folderTime(archiveKey: string): string | null {
  const match = /^(\d{8})-(\d{6})-/.exec(archiveKey);
  if (!match) return null;
  const [, day, time] = match;
  return `${day!.slice(0, 4)}-${day!.slice(4, 6)}-${day!.slice(6)}T${time!.slice(0, 2)}:${time!.slice(2, 4)}:${time!.slice(4)}`;
}

export function parseAgent(
  value: unknown, archiveKey: string | null, manifest: unknown, savedPrompt: string | null, moved: unknown = null,
): AgentObservation | null {
  const meta = asObject(value);
  const id = asString(meta?.id);
  if (!meta || !id) return null;
  const declaredType = asString(meta.agentType);
  const worker = typeof meta.worker === "boolean" ? meta.worker : null;
  const configuredModel = asString(meta.model);
  const cli = metadataCli(configuredModel);
  const sessions: AgentObservation["sessions"] = {};
  const codex = asString(meta.codex_session_id);
  const agy = asString(meta.agy_conversation_id);
  const claude = asString(meta.session_id);
  if (codex) sessions.codex = codex;
  if (agy) sessions.agy = agy;
  const harness: Harness = cli && isCodexBackedCli(cli) ? "codex" : cli === "agy" ? "agy" :
    codex && !agy ? "codex" : agy && !codex ? "agy" : "claude";
  // Spawn seeds session_id for every harness. Only Claude uses it.
  if (claude && harness === "claude") sessions.claude = claude;
  const provider = harness === "claude" ? "anthropic" : harness === "agy" ? "google" :
    cli === "lmstudio" || cli === "fugu" ? cli : cli === "codex" ? "openai" : "unknown";
  const epoch = typeof meta.created_epoch === "number" && meta.created_epoch > 0
    ? new Date(meta.created_epoch * 1000) : null;
  const createdAt = epoch && Number.isFinite(epoch.valueOf()) ? epoch.toISOString() : utcTime(meta.created);
  const retirement = asObject(manifest);
  const manifestTime = archiveKey && (retirement?.agentId === undefined || retirement.agentId === id) &&
    (retirement?.archiveKey === undefined || retirement.archiveKey === archiveKey)
    ? utcTime(retirement?.retiredAt) : null;
  const archiveLocalTime = !manifestTime && archiveKey ? folderTime(archiveKey) : null;
  const reported = asString(asObject(meta.transcript)?.sessionId);
  const role = classifyRole(id, declaredType, worker);
  const task = role.role === "coordinator" ? null : assignmentRole(asString(meta.prompt) ?? savedPrompt);
  const movedRecord = archiveKey ? asObject(moved) : null;
  const movedMachine = asString(movedRecord?.machine);
  const movedSession = asString(movedRecord?.sessionId);
  return {
    id, queueKey: asString(meta.queue_key), createdAt, archivedAt: manifestTime, archiveKey, archiveLocalTime,
    archiveTimeSource: manifestTime ? "manifest" : archiveLocalTime ? "folder" : null,
    archiveTimePrecision: manifestTime ? "millisecond" : archiveLocalTime ? "local_second" : null,
    declaredType, worker, configuredModel, harness, provider, sessions,
    transcriptSessionId: reported && isValidSessionId(reported) ? reported : undefined,
    ...role,
    reviewWorkload: declaredType === "reviewer" ? { kind: "reviewer", source: "declared_type" } :
      task ? { kind: task, source: "assignment_inferred" } : undefined,
    ...movedMachine && { movedTo: { machine: movedMachine, sessionId: movedSession && isValidSessionId(movedSession) ? movedSession : null } },
  };
}
