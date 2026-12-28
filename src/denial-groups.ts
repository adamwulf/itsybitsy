/**
 * The DENIALS pane's model (SPEC §8.10): agent.log's denial lines grouped into
 * one row per unique tool call, path or domain, with the approvals each row
 * offers. Pure: the pane renders it, agent-permissions.ts applies approvals.
 */
import type { DenialEntry } from "./agents";
import { toolMatchesPattern } from "./hooks/agent-path";
import { agyPolicyToolName } from "./hooks/agy-tools";
import { userHome } from "./home";
import { compileSandboxPath, resolvePreparedAccess, type PathOperation, type PreparedAccessTable } from "./sandbox";
import { isSandboxDomainAllowed } from "./sandbox-proxy";

/** One thing the user can approve for an agent. */
export type Approval =
  | { kind: "tool"; pattern: string }
  | { kind: "path"; op: PathOperation; path: string }
  | { kind: "domain"; domain: string };

/** What was denied; `other` is anything no approval covers. */
export type DenialSubject =
  | { kind: "tool"; tool: string; command?: string }
  | { kind: "path"; op: PathOperation; path: string }
  | { kind: "domain"; domain: string }
  | { kind: "other" };

export interface DenialGroup {
  /** Stable across reloads: the cursor and the selection follow it. */
  key: string;
  /** One line, no control characters. */
  label: string;
  subject: DenialSubject;
  count: number;
  /** The newest denial's stamp. */
  timestamp: string;
  epoch: number;
  /** Narrowest first; empty when `blocked` says why nothing can be approved. */
  approvals: Approval[];
  blocked?: string;
}

/** The policy an agent runs under now, for telling approved rows from denied ones. */
export interface AgentPolicy {
  allow: string[];
  deny: string[];
  access: PreparedAccessTable;
  domains: string[];
}

type Parsed = Pick<DenialGroup, "key" | "label" | "subject" | "approvals" | "blocked">;

const JSON_STRING = '"(?:[^"\\\\]|\\\\.)*"';
const TOOL_CALL = new RegExp(`(?: — Tool not in allow list|^\\[PermissionRequest\\] Tool denied): ([^\\s("]+)(?:\\((${JSON_STRING})\\))?$`);
/** After ` — `, or after `apply_patch target rejected (<target>): ` for codex. */
const PATH_DENIAL = /^\[PreToolUse\] .*(?: — |\): )Access denied: (read|write) (\/.*) (is not in paths\.allowRead\/allowWrite|matches a paths\.deny entry.*)$/;
const KERNEL_DENIAL = new RegExp(`^\\[Sandbox\\] ([a-z][a-z0-9*-]*) process=(${JSON_STRING}).*? target=(${JSON_STRING}|null)(?: |$)`);
const PROXY_DENIAL = new RegExp(`^\\[SandboxProxy\\] denied network-outbound target=(${JSON_STRING})$`);

function parseJsonString(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** Text from a log as one safe line. */
const oneLine = (text: string): string => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, c => JSON.stringify(c).slice(1, -1));

export function approvalLabel(approval: Approval): string {
  switch (approval.kind) {
    case "tool": return oneLine(approval.pattern);
    case "path": return `${approval.op} ${oneLine(approval.path)}`;
    case "domain": return approval.domain;
  }
}

/**
 * The allow-list patterns for a denied command, narrowest first: the exact
 * command, its program with a subcommand, its program alone. Only patterns the
 * hook itself matches against this command are offered.
 */
export function commandPatterns(command: string): string[] {
  const [program = "", subcommand = ""] = command.split(" ");
  const patterns = [`Bash(${command})`];
  if (/^[\w.\/~+-]+$/.test(program)) {
    if (/^[a-zA-Z][\w-]*$/.test(subcommand)) patterns.push(`Bash(${program} ${subcommand}:*)`);
    patterns.push(`Bash(${program}:*)`);
  }
  return patterns.filter(pattern => toolMatchesPattern("Bash", { command }, pattern));
}

function parseTool(loggedName: string, command: string | undefined): Parsed {
  // The log names the tool as the CLI does; the allow list names it as the policy does.
  const tool = agyPolicyToolName(loggedName);
  if (command !== undefined && tool !== "Monitor") {
    const approvals = commandPatterns(command).map((pattern): Approval => ({ kind: "tool", pattern }));
    return {
      key: `tool:Bash:${command}`, label: `Bash(${oneLine(command)})`, subject: { kind: "tool", tool: "Bash", command }, approvals,
      ...(approvals.length === 0 && { blocked: "no allow-list pattern can match this command" }),
    };
  }
  const subject: DenialSubject = { kind: "tool", tool };
  // An approval of the bare name would allow every command.
  if (tool === "Bash") return { key: "tool:Bash", label: tool, subject, approvals: [], blocked: "the log does not say which command" };
  return { key: `tool:${tool}`, label: oneLine(tool), subject, approvals: [{ kind: "tool", pattern: tool }] };
}

/** Why `path` cannot be approved, or undefined. An approval covers everything below the path. */
function pathBlocked(path: string): string | undefined {
  if (/[*?]/.test(path)) return "the path has a wildcard character in it";
  const home = userHome();
  if (path === "/" || path === home || home.startsWith(`${path}/`)) return "this would open your whole home folder";
  try {
    compileSandboxPath(path);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

function parsePath(op: PathOperation, path: string, blockedBy?: string): Parsed {
  const blocked = blockedBy ?? pathBlocked(path);
  return {
    key: `path:${op}:${path}`, label: `${op} ${oneLine(path)}`, subject: { kind: "path", op, path },
    approvals: blocked ? [] : [{ kind: "path", op, path }], ...(blocked && { blocked }),
  };
}

function parseTarget(target: string): Parsed {
  const colon = target.lastIndexOf(":");
  const domain = target.slice(0, colon).toLowerCase();
  const port = target.slice(colon + 1);
  // The proxy's own rule: only names, only on these ports.
  const blocked = port !== "80" && port !== "443" ? "the proxy allows only ports 80 and 443"
    : !isSandboxDomainAllowed(domain, ["*"]) ? "the proxy allows only domain names" : undefined;
  if (blocked) return { key: `target:${target}`, label: oneLine(target), subject: { kind: "other" }, approvals: [], blocked };
  return { key: `domain:${domain}`, label: domain, subject: { kind: "domain", domain }, approvals: [{ kind: "domain", domain }] };
}

/** One denial line, without its stamp. */
function parseDenial(body: string): Parsed {
  const path = PATH_DENIAL.exec(body);
  if (path) {
    return parsePath(path[1] as PathOperation, path[2]!, path[3]!.startsWith("matches") ? "a paths.deny entry covers it" : undefined);
  }
  const tool = TOOL_CALL.exec(body);
  if (tool) {
    const command = tool[2] === undefined ? undefined : parseJsonString(tool[2]);
    if (command !== null) return parseTool(tool[1]!, command);
  }
  const proxy = PROXY_DENIAL.exec(body);
  const target = proxy && parseJsonString(proxy[1]!);
  if (target) return parseTarget(target);
  const kernel = KERNEL_DENIAL.exec(body);
  if (kernel) {
    const operation = kernel[1]!;
    const on = kernel[3] === "null" ? null : parseJsonString(kernel[3]!);
    const op = operation.startsWith("file-read") ? "read" : operation.startsWith("file-write") ? "write" : null;
    if (op && on?.startsWith("/")) return parsePath(op, on);
    const label = oneLine(`${operation} ${on ?? ""} (${parseJsonString(kernel[2]!) ?? "?"})`);
    return { key: `kernel:${label}`, label, subject: { kind: "other" }, approvals: [], blocked: "not a tool, path or domain" };
  }
  // A structural rule, a deny-list hit, or a collector alert.
  const alert = body.startsWith("[SandboxCollector]");
  const label = oneLine(alert ? body.replace(/ launch=\S+/, "") : body.replace(/^\[PreToolUse\] Permission denied: /, ""));
  return { key: `other:${label}`, label, subject: { kind: "other" }, approvals: [], blocked: alert ? "collector alert" : "no approval lifts this rule" };
}

/** One group per unique tool call, path or domain, the most recently denied first. */
export function groupDenials(entries: readonly DenialEntry[]): DenialGroup[] {
  const groups = new Map<string, DenialGroup>();
  for (const { line, timestamp, epoch } of entries) {
    const parsed = parseDenial(line.replace(/^\[[^\]]*\] /, ""));
    const group = groups.get(parsed.key);
    if (!group) groups.set(parsed.key, { ...parsed, count: 1, timestamp, epoch });
    else {
      group.count++;
      if (epoch >= group.epoch) { group.epoch = epoch; group.timestamp = timestamp; }
    }
  }
  return [...groups.values()].sort((a, b) => b.epoch - a.epoch);
}

/** Whether the agent's current policy already allows what the group denied. */
export function isApproved({ subject }: DenialGroup, policy: AgentPolicy): boolean {
  switch (subject.kind) {
    case "tool": {
      const matches = (pattern: string) => toolMatchesPattern(subject.tool, { command: subject.command }, pattern);
      return policy.allow.some(matches) && !policy.deny.some(matches);
    }
    case "path": return resolvePreparedAccess(policy.access, subject.path, subject.op) === "allow";
    case "domain": return isSandboxDomainAllowed(subject.domain, policy.domains);
    case "other": return false;
  }
}

/** Whether `approval` would allow what the group denied: one approval can cover several rows. */
export function covers(approval: Approval, { subject }: DenialGroup): boolean {
  if (approval.kind === "tool") {
    return subject.kind === "tool" && toolMatchesPattern(subject.tool, { command: subject.command }, approval.pattern);
  }
  if (approval.kind === "domain") return subject.kind === "domain" && subject.domain === approval.domain;
  return subject.kind === "path" && (approval.op === "write" || subject.op === "read")
    && (subject.path === approval.path || subject.path.startsWith(`${approval.path}/`));
}
