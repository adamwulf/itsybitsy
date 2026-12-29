/**
 * The DENIALS pane's model (SPEC §8.10): agent.log's denial lines grouped into
 * one row per unique tool call, path or domain, with the approvals each row
 * offers. Pure: the pane renders it, agent-permissions.ts applies approvals.
 */
import { dirname } from "node:path";
import type { DenialEntry } from "./agents";
import { toolMatchesPattern } from "./hooks/agent-path";
import { agyPolicyToolName } from "./hooks/agy-tools";
import { userHome } from "./home";
import { canonicalizeSandboxPath, compileSandboxPath, resolvePreparedAccess, withGrantedPaths, type PathOperation, type PreparedAccessTable } from "./sandbox";
import { isSandboxDomainAllowed, normalizeHostname } from "./sandbox-proxy";

/** One thing the user can approve for an agent. */
export type Approval =
  | { kind: "tool"; pattern: string }
  | { kind: "path"; op: PathOperation; path: string }
  | { kind: "domain"; domain: string };

/** What was denied; `other` is anything no approval covers. */
export type DenialSubject =
  /** `invoked` is the CLI's own name for the tool, `tool` the allow list's. */
  | { kind: "tool"; tool: string; invoked: string; command?: string }
  | { kind: "path"; op: PathOperation; path: string }
  | { kind: "domain"; domain: string }
  /** What only the kernel sandbox or its proxy blocks, and no approval lifts. */
  | { kind: "sandboxed" }
  | { kind: "other" };

/** The list's sections, in order. "Other" is kernel operations and collector alerts. */
export const DENIAL_SECTIONS = ["Paths", "Domains", "Terminal commands", "Other tools", "Other"] as const;
export type DenialSection = typeof DENIAL_SECTIONS[number];

export interface DenialGroup {
  /** Stable across reloads: the cursor and the selection follow it. */
  key: string;
  section: DenialSection;
  /** One line, no control characters. */
  label: string;
  subject: DenialSubject;
  count: number;
  /** The first denial's stamp. */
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
  /** Whether the kernel sandbox is on, and with it the proxy that `domains` is for. */
  sandboxed: boolean;
  domains: string[];
  /** Canonical. A refresh refuses a grant of anything in it. */
  agentsDir: string;
}

type Parsed = Pick<DenialGroup, "key" | "section" | "label" | "subject" | "approvals" | "blocked"> & {
  /** How many denials the line stands for, when more than one. */
  count?: number;
};

const JSON_STRING = '"(?:[^"\\\\]|\\\\.)*"';
const TOOL_CALL = new RegExp(`(?: — Tool not in allow list|^\\[PermissionRequest\\] Tool denied): ([^\\s("]+)(?:\\((${JSON_STRING})\\))?$`);
/** A deny-list hit: the command, if any, is an argument written in full, after others whose quotes are escaped (formatDenialLog). */
const DENY_LISTED = new RegExp(`^\\[PreToolUse\\] Permission denied: ([^\\s(]+)(?: \\((?:(?:.*?, )?(?:command|CommandLine)=(${JSON_STRING}))?.*\\))? — (?:Tool in deny list|tool denied by agent-type deny list)$`);
/** After ` — `, or after `apply_patch target rejected (<target>): ` for codex. */
const PATH_DENIAL = /^\[PreToolUse\] .*(?: — |\): )Access denied: (read|write) (\/.*) (?:is not in paths\.allowRead\/allowWrite|matches a paths\.deny entry.*)$/;
const KERNEL_DENIAL = new RegExp(`^\\[Sandbox\\] ([a-z][a-z0-9*-]*) process=(${JSON_STRING}).*? target=(${JSON_STRING}|null)(?: .*?(?:duplicates=(\\d+))?)?$`);
/** A structural rule's denial: the tool, and whether its arguments name a path. */
const STRUCTURAL_DENIAL = /^\[PreToolUse\] Permission denied: ([^\s(]+)(?: \((?:.*?, )?((?:file_|notebook_)?path=))?/;
const PROXY_DENIAL = new RegExp(`^\\[SandboxProxy\\] denied network-outbound target=(${JSON_STRING})$`);

function parseJsonString(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** Text from a log as one safe line. A control character shows as its symbol (␉, ␊), so that a tab and a typed `\t` look different. */
const oneLine = (text: string): string => text
  .replace(/[\x00-\x1f]/g, c => String.fromCharCode(0x2400 + c.charCodeAt(0)))
  .replace(/[\x7f-\x9f\u2028\u2029]/g, "\ufffd");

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

function parseTool(invoked: string, command: string | undefined): Parsed {
  // The log names the tool as the CLI does; the allow list names it as the policy does.
  const tool = agyPolicyToolName(invoked);
  const subject: DenialSubject = { kind: "tool", tool, invoked, command };
  const label = oneLine(command === undefined ? tool : `${tool}(${command})`);
  const section = tool === "Bash" || command !== undefined ? "Terminal commands" : "Other tools";
  const row = { key: `tool:${tool}:${command ?? ""}`, section, label, subject } as const;
  // Only Bash has patterns narrower than the tool's name.
  if (tool !== "Bash") return { ...row, approvals: [{ kind: "tool", pattern: tool }] };
  // An approval of the bare name would allow every command.
  if (command === undefined) return { ...row, approvals: [], blocked: "the log does not say which command" };
  const approvals = commandPatterns(command).map((pattern): Approval => ({ kind: "tool", pattern }));
  return { ...row, approvals, ...(approvals.length === 0 && { blocked: "no approval offered here matches this command" }) };
}

/** Whether approving `path` opens the whole home folder, as everything below it. */
export function opensHome(path: string): boolean {
  // As the grant is stored: a refresh resolves symlinks and letter case.
  const canonical = canonicalizeSandboxPath(path);
  return canonical === "/" || `${canonicalizeSandboxPath(userHome())}/`.startsWith(`${canonical}/`);
}

/** Why `path` cannot be approved, or undefined. An approval covers everything below the path. */
function pathBlocked(path: string): string | undefined {
  if (/[*?]/.test(path)) return "the path has a wildcard character in it";
  try {
    compileSandboxPath(path);
    return opensHome(path) ? "this would open your whole home folder" : undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Without `blocked`, which groupDenials looks up on disk once per path. */
function parsePath(op: PathOperation, path: string): Parsed {
  const subject = { kind: "path" as const, op, path };
  return { key: `path:${op}:${path}`, section: "Paths", label: `${op} ${oneLine(path)}`, subject, approvals: [subject] };
}

/** The allow-list entries for a denied domain, narrowest first: the name itself, then `*.` with each parent of two labels or more. */
export function domainPatterns(domain: string): string[] {
  const labels = domain.split(".");
  return [domain, ...labels.slice(1, -1).map((_, i) => `*.${labels.slice(i + 1).join(".")}`)];
}

function parseTarget(target: string): Parsed {
  const colon = target.lastIndexOf(":");
  const domain = normalizeHostname(target.slice(0, colon)) ?? "";
  const port = target.slice(colon + 1);
  // The proxy's own rule: only names, only on these ports.
  const blocked = port !== "80" && port !== "443" ? "the proxy allows only ports 80 and 443"
    : !isSandboxDomainAllowed(domain, ["*"]) ? "the proxy allows only domain names" : undefined;
  if (blocked) return { key: `target:${target}`, section: "Domains", label: oneLine(target), subject: { kind: "sandboxed" }, approvals: [], blocked };
  const approvals = domainPatterns(domain).map((pattern): Approval => ({ kind: "domain", domain: pattern }));
  return { key: `domain:${domain}`, section: "Domains", label: domain, subject: { kind: "domain", domain }, approvals };
}

/** One denial line, without its stamp. */
function parseDenial(body: string): Parsed {
  const path = PATH_DENIAL.exec(body);
  if (path) return parsePath(path[1] as PathOperation, path[2]!);
  const tool = TOOL_CALL.exec(body) ?? DENY_LISTED.exec(body);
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
    const count = Number(kernel[4] ?? 1);
    const op = operation.startsWith("file-read") ? "read" : operation.startsWith("file-write") ? "write" : null;
    if (op && on?.startsWith("/")) return { ...parsePath(op, on), count };
    const label = oneLine(`${operation} ${on ?? ""} (${parseJsonString(kernel[2]!) ?? "?"})`);
    return { key: `kernel:${label}`, section: "Other", label, subject: { kind: "sandboxed" }, approvals: [], blocked: "not a tool, path or domain", count };
  }
  // A structural rule or a collector alert.
  const alert = body.startsWith("[SandboxCollector]");
  const label = oneLine(alert ? body.replace(/ launch=\S+/, "") : body.replace(/^\[PreToolUse\] Permission denied: /, ""));
  const [, invoked = "", pathArgument] = STRUCTURAL_DENIAL.exec(body) ?? [];
  const section = alert ? "Other" : ["Bash", "Monitor"].includes(agyPolicyToolName(invoked)) ? "Terminal commands" : pathArgument ? "Paths" : "Other tools";
  return { key: `other:${label}`, section, label, subject: { kind: "other" }, approvals: [], blocked: alert ? "collector alert" : "no approval lifts this rule" };
}

/** One group per unique tool call, path or domain, in section order, the last one to be denied for the first time first. */
export function groupDenials(entries: readonly DenialEntry[]): DenialGroup[] {
  const groups = new Map<string, DenialGroup & { first: number }>();
  entries.forEach(({ line, timestamp, epoch }, first) => {
    const { count = 1, ...parsed } = parseDenial(line.replace(/^\[[^\]]*\] /, ""));
    const group = groups.get(parsed.key);
    if (!group) {
      const blocked = parsed.subject.kind === "path" ? pathBlocked(parsed.subject.path) : undefined;
      groups.set(parsed.key, { ...parsed, ...(blocked && { approvals: [], blocked }), count, timestamp, epoch, first });
    } else {
      group.count += count;
      if (epoch < group.epoch) Object.assign(group, { epoch, timestamp, first });
    }
  });
  // Stamps have whole seconds: the later line of two is the newer one.
  return [...groups.values()]
    .sort((a, b) => DENIAL_SECTIONS.indexOf(a.section) - DENIAL_SECTIONS.indexOf(b.section) || b.epoch - a.epoch || b.first - a.first)
    .map(({ first: _, ...group }) => group);
}

/** Whether the agent's policy allows what the group denied. */
export function isApproved({ subject }: DenialGroup, policy: AgentPolicy): boolean {
  switch (subject.kind) {
    case "tool": {
      // Codex's one edit tool goes by Write and Edit too (checkCodexPreToolUse).
      const names = subject.tool === "apply_patch" ? ["apply_patch", "Write", "Edit"] : [subject.tool];
      const matches = (pattern: string) => names.some(name => toolMatchesPattern(name, { command: subject.command }, pattern));
      return policy.allow.some(matches) && !policy.deny.some(pattern => matches(pattern) || pattern === subject.invoked);
    }
    case "path": return resolvePreparedAccess(policy.access, subject.path, subject.op) === "allow";
    case "domain": return !policy.sandboxed || isSandboxDomainAllowed(subject.domain, policy.domains);
    case "sandboxed": return !policy.sandboxed;
    case "other": return false;
  }
}

/** Why none of the group's approvals would work under `policy`: a deny rule beats them, or a refresh refuses the path. */
export function approvalRefused({ subject }: DenialGroup, policy: AgentPolicy): string {
  if (subject.kind !== "path") return "a deny rule covers it";
  const { path, op } = subject;
  const granted = withGrantedPaths(policy.access, op === "read" ? { allowRead: [path], allowWrite: [] } : { allowRead: [], allowWrite: [path] });
  return resolvePreparedAccess(granted, path, op) === "deny" ? "a deny rule covers it" : "no grant opens the agents directory";
}

const isAgentFile = (path: string, { agentsDir }: AgentPolicy): boolean => `${canonicalizeSandboxPath(path)}/`.startsWith(`${agentsDir}/`);

/** `policy` as it is once a refresh has added `approvals` to it, without the paths it refuses. */
export function withApprovals(approvals: readonly Approval[], policy: AgentPolicy): AgentPolicy {
  const paths = (op: PathOperation) => approvals.flatMap(a => a.kind === "path" && a.op === op && !isAgentFile(a.path, policy) ? [a.path] : []);
  return {
    ...policy,
    allow: [...policy.allow, ...approvals.flatMap(a => a.kind === "tool" ? [a.pattern] : [])],
    access: withGrantedPaths(policy.access, { allowRead: paths("read"), allowWrite: paths("write") }),
    domains: [...policy.domains, ...approvals.flatMap(a => a.kind === "domain" ? [a.domain] : [])],
  };
}

/** Whether approving `wide` approves all of `approval`: the same one, or a read at or below a path for writing. */
export function covers(wide: Approval, approval: Approval): boolean {
  if (wide.kind === "path" && approval.kind === "path" && wide.op === "write" && approval.op === "read") {
    return `${canonicalizeSandboxPath(approval.path)}/`.startsWith(`${canonicalizeSandboxPath(wide.path)}/`);
  }
  return JSON.stringify(wide) === JSON.stringify(approval);
}

/**
 * `approvals` without those another one covers. A read left below a path for
 * writing would, as the more specific entry, keep its own path read-only.
 */
export function mergedApprovals(approvals: readonly Approval[]): Approval[] {
  return approvals.reduce<Approval[]>((merged, approval) => merged.some(wide => covers(wide, approval)) ? merged
    : [...merged.filter(other => !covers(approval, other)), approval], []);
}

/**
 * `approval` for the nearest folder above its path, down to a path of one
 * element, whose grant would let the group's denied path through; undefined
 * when there is none.
 */
export function widerPath(group: DenialGroup, approval: Approval & { kind: "path" }, policy: AgentPolicy): Approval | undefined {
  for (let path = dirname(approval.path); path !== "/"; path = dirname(path)) {
    const wider = { ...approval, path };
    if (isApproved(group, withApprovals([wider], policy))) return wider;
  }
  return undefined;
}
