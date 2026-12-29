import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDenials } from "./agents";
import { approvalLabel, approvalRefused, commandPatterns, domainPatterns, groupDenials, isApproved, widerPath, withApprovals, type AgentPolicy, type Approval, type DenialGroup } from "./denial-groups";
import { resetUserHome, setUserHome } from "./home";
import { allowListDenialReason, formatDenialLog } from "./hooks/shared";
import { prepareAccessTable } from "./sandbox";
import { formatAgentDenial } from "./sandbox-proxy";

let home: string;
beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), "denial-groups-")));
  setUserHome(home);
});
afterEach(async () => {
  resetUserHome();
  await rm(home, { recursive: true, force: true });
});

const at = (second: number, body: string) => `[2026-12-28 16:00:${String(second).padStart(2, "0")}] ${body}`;
const bash = (command: string) => formatDenialLog("Bash", { command }, allowListDenialReason("Bash", command));
const kernel = (operation: string, target: string, pid = 1) =>
  `[Sandbox] ${operation} process="cat" pid=${pid} target=${JSON.stringify(target)} launch=l boot=b mach=${pid}`;
const proxied = (host: string) => `[SandboxProxy] denied network-outbound target="${host}:443"`;
const group = (...bodies: string[]) => groupDenials(parseDenials(bodies.map((body, i) => at(i, body))));
const table = (paths: { allowRead?: string[]; allowWrite?: string[]; deny?: string[] } = {}) =>
  prepareAccessTable({ allowRead: [], allowWrite: [], deny: [], runtimeRoots: [], runtimeDenyRoots: [], ...paths });
const policy = (over: Partial<AgentPolicy> = {}): AgentPolicy => ({
  allow: [], deny: [], sandboxed: true, domains: [], access: table(), agentsDir: "/repo/.itsybitsy/agents", ...over,
});
/** Whether each row is allowed once `approvals` join `current`. */
const covered = (approvals: Approval[], rows: (DenialGroup | undefined)[], current = policy()) =>
  rows.map(row => isApproved(row!, withApprovals(approvals, current)));

describe("groupDenials", () => {
  test("counts each unique call once, the last one to be first denied on top: a repeat moves no row", () => {
    const groups = group(bash("git push"), bash("npm test"), bash("git push"));
    expect(groups.map(g => [g.label, g.count, g.timestamp])).toEqual([
      ["Bash(npm test)", 1, "2026-12-28 16:00:01"],
      ["Bash(git push)", 2, "2026-12-28 16:00:00"],
    ]);
  });

  test("puts paths, domains, terminal commands, other tools and the rest in sections, each sorted on its own", () => {
    const structural = (tool: string, input: Record<string, unknown>, reason: string) => formatDenialLog(tool, input, `Access denied: ${reason}`);
    const groups = group(
      proxied("a.example"), bash("make"), kernel("file-read-data", join(home, "a")), kernel("mach-lookup", "com.apple.x"),
      "[PermissionRequest] Tool denied: WebFetch", "[SandboxCollector] ERROR: launch=l collector unavailable",
      structural("Bash", { command: "cat /x", description: "path=/x" }, "bash command references main repo"),
      structural("Grep", { pattern: "a, b", path: "/x" }, "work in your worktree, not the main repo"),
      structural("Task", { prompt: "go" }, "this agent cannot spawn sub-agents"),
      '[SandboxProxy] denied network-outbound target="10.0.0.1:443"',
      kernel("file-read-data", join(home, "b")), proxied("b.example"), bash("ls"),
    );
    const sections = new Map<string, string[]>();
    for (const { section, label } of groups) sections.set(section, [...sections.get(section) ?? [], label]);
    expect([...sections]).toEqual([
      ["Paths", [`read ${join(home, "b")}`, expect.stringMatching(/^Grep /), `read ${join(home, "a")}`]],
      ["Domains", ["b.example", "10.0.0.1:443", "a.example"]],
      ["Terminal commands", ["Bash(ls)", expect.stringMatching(/^Bash \(command="cat \/x"/), "Bash(make)"]],
      ["Other tools", [expect.stringMatching(/^Task /), "WebFetch"]],
      ["Other", ["[SandboxCollector] ERROR: collector unavailable", "mach-lookup com.apple.x (cat)"]],
    ]);
  });

  test("adds the kernel's duplicate reports, and puts the later line of one second first", () => {
    const file = join(home, "a.txt");
    const groups = groupDenials(parseDenials([
      at(1, `${kernel("file-read-data", file)} duplicates=29`), at(1, bash("make")), at(1, kernel("file-read-data", file, 2)), at(1, bash("ls")),
    ]));
    expect(groups.map(g => [g.label, g.count])).toEqual([[`read ${file}`, 30], ["Bash(ls)", 1], ["Bash(make)", 1]]);
  });

  test("only Bash gets command patterns: other tools are approved by name, one row per command", () => {
    const monitor = (command: string) => formatDenialLog("Monitor", { command }, allowListDenialReason("Monitor", command));
    const groups = group(monitor("tail -f a"), monitor("tail -f b"), '[PermissionRequest] Tool denied: mcp__shell__run("ls -la")');
    expect(groups.map(g => [g.label, g.approvals])).toEqual([
      ["mcp__shell__run(ls -la)", [{ kind: "tool", pattern: "mcp__shell__run" }]],
      ["Monitor(tail -f b)", [{ kind: "tool", pattern: "Monitor" }]],
      ["Monitor(tail -f a)", [{ kind: "tool", pattern: "Monitor" }]],
    ]);
  });

  test("a hook denial, a kernel denial and codex's apply_patch denial of one path are one row", () => {
    const path = join(home, "notes/a b.txt");
    const reason = `Access denied: write ${path} is not in paths.allowRead/allowWrite`;
    const groups = group(
      formatDenialLog("Write", { file_path: path }, reason),
      kernel("file-write-create", path, 1),
      kernel("file-write-data", path, 2),
      formatDenialLog("apply_patch", {}, `apply_patch target rejected (${path}): ${reason}`),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 4, label: `write ${path}`, approvals: [{ kind: "path", op: "write", path }] });
  });

  test("a proxy denial offers its domain, whatever the port of the two it allows", () => {
    const strip = (line: string) => line.trim().replace(/^\[[^\]]*\] /, "");
    const groups = group(...[["Example.com", 443], ["example.com", 80], ["example.com.", 443]].map(([host, port]) => strip(formatAgentDenial(host as string, port as number))));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 3, approvals: [{ kind: "domain", domain: "example.com" }] });
    for (const [host, port] of [["example.com", 22], ["10.0.0.1", 443], ["::1", 443]] as const) {
      const [row] = group(strip(formatAgentDenial(host, port)));
      expect(row!.approvals).toEqual([]);
      expect(row!.blocked).toContain("the proxy allows only");
    }
  });

  test("a PermissionRequest denial shares the row of the same PreToolUse denial", () => {
    const groups = group(bash("git push"), '[PermissionRequest] Tool denied: Bash("git push")', "[PermissionRequest] Tool denied: WebFetch");
    expect(groups.map(g => [g.label, g.count])).toEqual([["Bash(git push)", 2], ["WebFetch", 1]]);
    // Without its command, an approval of the name would allow every command.
    expect(group("[PermissionRequest] Tool denied: Bash")[0]!.approvals).toEqual([]);
  });

  test("a deny-list hit is the same call's row, whatever the hook that logged it", () => {
    const groups = group(
      bash("git push"),
      formatDenialLog("Bash", { description: "Push, then \"wait\"", command: "git push", timeout: 5 }, "Tool in deny list"),
      formatDenialLog("Bash", { command: "git push", description: "Not command=\"ls\"" }, "Tool in deny list"),
      formatDenialLog("Bash", { command: "git push" }, "tool denied by agent-type deny list"),
      formatDenialLog("run_command", { Cwd: "/x", CommandLine: "git push" }, "tool denied by agent-type deny list"),
      formatDenialLog("Edit", { file_path: "/x/y.ts" }, "Tool in deny list"),
      formatDenialLog("WebFetch", {}, "Tool in deny list"),
    );
    expect(groups.map(g => [g.label, g.count])).toEqual([["Bash(git push)", 5], ["WebFetch", 1], ["Edit", 1]]);
    expect(isApproved(groups[0]!, policy({ allow: ["Bash(git:*)"] }))).toBe(true);
  });

  test("agy's tool names become the names its allow list uses", () => {
    const [row] = group(formatDenialLog("view_file", { AbsolutePath: "/x" }, allowListDenialReason("view_file")));
    expect(row!.approvals).toEqual([{ kind: "tool", pattern: "Read" }]);
    const [shell] = group(formatDenialLog("run_command", { CommandLine: "ls" }, allowListDenialReason("run_command", "ls")));
    expect(shell!.label).toBe("Bash(ls)");
  });

  test("rows no approval can lift say why", () => {
    const other = (body: string) => { const [row] = group(body); expect(row!.approvals).toEqual([]); return row!.blocked; };
    expect(other(formatDenialLog("Bash", { command: "cat x" }, "Access denied: bash command references main repo"))).toContain("no approval lifts");
    expect(other(kernel("mach-lookup", "com.apple.x"))).toContain("not a tool, path or domain");
    expect(other(kernel("file-read-data", join(home, "a*b")))).toContain("wildcard");
  });

  test("a path that would open the home folder is not offered", async () => {
    for (const path of ["/", home, join(home, "..")]) {
      expect(group(kernel("file-read-data", path === join(home, "..") ? realpathSync(path) : path))[0]!.blocked).toContain("home folder");
    }
    expect(group(kernel("file-read-data", join(home, "Documents")))[0]!.approvals).toHaveLength(1);
    // Under any name: a refresh stores the path a symlink leads to.
    await symlink(home, join(home, "me"));
    expect(group(kernel("file-read-data", join(home, "me")))[0]!.blocked).toContain("home folder");
  });

  test("a label is one line without control characters", () => {
    expect(group(bash("printf 'a\nb\x1b[31m'"))[0]!.label).toBe("Bash(printf 'a␊b␛[31m')");
    expect(group(bash('printf "a\\tb"'), bash('printf "a\tb"')).map(row => row.label)).toEqual(['Bash(printf "a␉b")', 'Bash(printf "a\\tb")']);
  });
});

describe("commandPatterns", () => {
  test("offers the exact command, then its program and subcommand, then its program", () => {
    expect(commandPatterns("git push origin main --force")).toEqual(["Bash(git push origin main --force)", "Bash(git push:*)", "Bash(git:*)"]);
    expect(commandPatterns("ls -la")).toEqual(["Bash(ls -la)", "Bash(ls:*)"]);
    expect(commandPatterns("/usr/bin/make")).toEqual(["Bash(/usr/bin/make)", "Bash(/usr/bin/make:*)"]);
  });

  test("offers no prefix that is not a plain word, and no pattern the hook would not match", () => {
    expect(commandPatterns("FOO=1 npm test")).toEqual(["Bash(FOO=1 npm test)"]);
    // The hook's exact pattern is one line; the prefix still matches.
    expect(commandPatterns("cat <<EOF\nx\nEOF")).toEqual(["Bash(cat:*)"]);
  });
});

describe("domainPatterns", () => {
  test("offers the domain, then every name under each of its parents, down to a parent of two labels", () => {
    expect(domainPatterns("foo.bar.mumble.com")).toEqual(["foo.bar.mumble.com", "*.bar.mumble.com", "*.mumble.com"]);
    expect(domainPatterns("api.mumble.com")).toEqual(["api.mumble.com", "*.mumble.com"]);
    expect(domainPatterns("mumble.com")).toEqual(["mumble.com"]);
    expect(domainPatterns("intranet")).toEqual(["intranet"]);
  });

  test("the proxy lets the denied domain through on every one of them", () => {
    const [row] = group(proxied("foo.bar.mumble.com"));
    expect(row!.approvals.map(approval => covered([approval], [row]))).toEqual([[true], [true], [true]]);
  });
});

describe("approvals", () => {
  test("isApproved follows the agent's current policy, deny lists included", () => {
    const file = join(home, "Documents/a.txt");
    const [path, domain, tool] = group(bash("git push origin"), kernel("file-read-data", file),
      '[SandboxProxy] denied network-outbound target="api.example.com:443"');
    expect([tool!, path!, domain!].map(g => isApproved(g, policy()))).toEqual([false, false, false]);
    const access = table({ allowRead: [join(home, "Documents")] });
    const granted = policy({ allow: ["Bash(git push:*)"], domains: ["*.example.com"], access });
    expect([tool!, path!, domain!].map(g => isApproved(g, granted))).toEqual([true, true, true]);
    expect(isApproved(tool!, { ...granted, deny: ["Bash(git:*)"] })).toBe(false);
  });

  test("one approval covers every row it would allow", () => {
    const [read, write, push, pull] = group(bash("git pull"), bash("git push"), kernel("file-write-data", join(home, "d/a")), kernel("file-read-data", join(home, "d/a")));
    expect(covered([{ kind: "tool", pattern: "Bash(git:*)" }], [push, pull])).toEqual([true, true]);
    expect(covered([{ kind: "tool", pattern: "Bash(git push:*)" }], [push, pull])).toEqual([true, false]);
    expect(covered([{ kind: "path", op: "write", path: join(home, "d") }], [read, write])).toEqual([true, true]);
    expect(covered([{ kind: "path", op: "read", path: join(home, "d") }], [read, write, push])).toEqual([true, false, false]);
    expect(covered([{ kind: "domain", domain: "a.example" }], group(proxied("a.example"), proxied("b.example")))).toEqual([false, true]);
  });

  test("an approval does not cover a row that a deny rule or a more specific read-only path still blocks", () => {
    const [read, write, push] = group(bash("git push"), kernel("file-write-data", join(home, "d/a")), kernel("file-read-data", join(home, "d/a")));
    const parent: Approval = { kind: "path", op: "write", path: join(home, "d") };
    expect(covered([parent], [read, write], policy({ access: table({ deny: [join(home, "d/a")] }) }))).toEqual([false, false]);
    expect(covered([parent], [read, write], policy({ access: table({ allowRead: [join(home, "d/a")] }) }))).toEqual([true, false]);
    // The same when the read-only path is approved along with it.
    expect(covered([parent, ...read!.approvals], [read, write])).toEqual([true, false]);
    expect(covered([{ kind: "tool", pattern: "Bash(git:*)" }], [push], policy({ deny: ["Bash(git push:*)"] }))).toEqual([false]);
  });

  test("widerPath offers no folder whose grant a more specific read-only path beats", () => {
    const [write] = group(kernel("file-write-data", join(home, "d/e/a")));
    const exact: Approval = { kind: "path", op: "write", path: join(home, "d/e/a") };
    expect(widerPath(write!, exact, policy())).toEqual({ ...exact, path: join(home, "d/e") });
    expect(widerPath(write!, exact, policy({ access: table({ allowRead: [exact.path] }) }))).toBeUndefined();
    expect(widerPath(write!, { ...exact, path: "/opt" }, policy())).toBeUndefined();
  });

  test("an approval covers the denied path however the agent spelled it: letter case, or through a symlink", async () => {
    await mkdir(join(home, "Client Assets"));
    await symlink(join(home, "Client Assets"), join(home, "link"));
    const [linked, typed] = group(kernel("file-read-data", join(home, "client assets")), kernel("file-read-data", join(home, "link/a")));
    expect(covered(typed!.approvals, [typed])).toEqual([true]);
    expect(covered([{ kind: "path", op: "read", path: join(home, "Client Assets") }], [linked])).toEqual([true]);
    expect(covered([{ kind: "path", op: "read", path: join(home, "link") }], [linked])).toEqual([true]);
  });

  test("with the sandbox off, what only it blocks is no longer denied", () => {
    const rows = group(proxied("a.example"), '[SandboxProxy] denied network-outbound target="a.example:8443"', kernel("mach-lookup", "com.apple.x"),
      kernel("file-read-data", join(home, "a")), formatDenialLog("Bash", { command: "cat x" }, "Access denied: bash command references main repo"));
    const approved = (current: AgentPolicy) => rows.filter(row => isApproved(row, current)).map(row => row.label);
    expect(approved(policy())).toEqual([]);
    expect(approved(policy({ sandboxed: false }))).toEqual(["a.example:8443", "a.example", "mach-lookup com.apple.x (cat)"]);
  });

  test("a path in the agents directory cannot be granted, and says so unless a deny rule covers it", async () => {
    const agentsDir = join(home, "agents");
    const [sibling] = group(kernel("file-write-create", join(agentsDir, "other/repo/a")));
    const current = policy({ agentsDir });
    expect(covered(sibling!.approvals, [sibling], current)).toEqual([false]);
    expect(approvalRefused(sibling!, current)).toBe("no grant opens the agents directory");
    expect(approvalRefused(sibling!, policy({ agentsDir, access: table({ deny: [join(agentsDir, "other")] }) }))).toBe("a deny rule covers it");
    expect(covered(sibling!.approvals, [sibling])).toEqual([true]);
  });

  test("codex's apply_patch goes by Write and Edit, and agy's own tool names deny", () => {
    const [patch] = group("[PermissionRequest] Tool denied: apply_patch");
    expect(isApproved(patch!, policy({ allow: ["Edit"] }))).toBe(true);
    expect(isApproved(patch!, policy({ allow: ["apply_patch"], deny: ["Write"] }))).toBe(false);
    const [view] = group(formatDenialLog("view_file", { AbsolutePath: "/x" }, allowListDenialReason("view_file")));
    expect(isApproved(view!, policy({ allow: ["Read"] }))).toBe(true);
    expect(isApproved(view!, policy({ allow: ["Read"], deny: ["view_file"] }))).toBe(false);
  });

  test("approvalLabel names exactly what is granted", () => {
    expect(approvalLabel({ kind: "path", op: "read", path: "/a" })).toBe("read /a");
    expect(approvalLabel({ kind: "tool", pattern: "Bash(git:*)" })).toBe("Bash(git:*)");
  });
});
