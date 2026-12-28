import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDenials } from "./agents";
import { approvalLabel, commandPatterns, covers, groupDenials, isApproved, type AgentPolicy } from "./denial-groups";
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
const group = (...bodies: string[]) => groupDenials(parseDenials(bodies.map((body, i) => at(i, body))));
const policy = (over: Partial<AgentPolicy> = {}): AgentPolicy => ({
  allow: [], deny: [], domains: [], access: prepareAccessTable({ allowRead: [], allowWrite: [], deny: [], runtimeRoots: [], runtimeDenyRoots: [] }), ...over,
});

describe("groupDenials", () => {
  test("counts each unique call once, the most recently denied first", () => {
    const groups = group(bash("git push"), bash("npm test"), bash("git push"));
    expect(groups.map(g => [g.label, g.count, g.timestamp])).toEqual([
      ["Bash(git push)", 2, "2026-12-28 16:00:02"],
      ["Bash(npm test)", 1, "2026-12-28 16:00:01"],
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
    const groups = group(strip(formatAgentDenial("Example.com", 443)), strip(formatAgentDenial("example.com", 80)));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 2, approvals: [{ kind: "domain", domain: "example.com" }] });
    for (const [host, port] of [["example.com", 22], ["10.0.0.1", 443], ["::1", 443]] as const) {
      const [row] = group(strip(formatAgentDenial(host, port)));
      expect(row!.approvals).toEqual([]);
      expect(row!.blocked).toContain("the proxy allows only");
    }
  });

  test("a PermissionRequest denial shares the row of the same PreToolUse denial", () => {
    const groups = group(bash("git push"), '[PermissionRequest] Tool denied: Bash("git push")', "[PermissionRequest] Tool denied: WebFetch");
    expect(groups.map(g => [g.label, g.count])).toEqual([["WebFetch", 1], ["Bash(git push)", 2]]);
    // Without its command, an approval of the name would allow every command.
    expect(group("[PermissionRequest] Tool denied: Bash")[0]!.approvals).toEqual([]);
  });

  test("agy's tool names become the names its allow list uses", () => {
    const [row] = group(formatDenialLog("view_file", { AbsolutePath: "/x" }, allowListDenialReason("view_file")));
    expect(row!.approvals).toEqual([{ kind: "tool", pattern: "Read" }]);
    const [shell] = group(formatDenialLog("run_command", { CommandLine: "ls" }, allowListDenialReason("run_command", "ls")));
    expect(shell!.label).toBe("Bash(ls)");
  });

  test("rows no approval can lift say why", () => {
    const other = (body: string) => { const [row] = group(body); expect(row!.approvals).toEqual([]); return row!.blocked; };
    expect(other(formatDenialLog("Read", {}, "Access denied: read /etc/x matches a paths.deny entry \"/etc\""))).toContain("paths.deny");
    expect(other(formatDenialLog("Bash", { command: "cat x" }, "Access denied: bash command references main repo"))).toContain("no approval lifts");
    expect(other(kernel("mach-lookup", "com.apple.x"))).toContain("not a tool, path or domain");
    expect(other(kernel("file-read-data", join(home, "a*b")))).toContain("wildcard");
  });

  test("a path that would open the home folder is not offered", () => {
    for (const path of ["/", home, join(home, "..")]) {
      expect(group(kernel("file-read-data", path === join(home, "..") ? realpathSync(path) : path))[0]!.blocked).toContain("home folder");
    }
    expect(group(kernel("file-read-data", join(home, "Documents")))[0]!.approvals).toHaveLength(1);
  });

  test("a label is one line without control characters", () => {
    expect(group(bash("printf 'a\nb\x1b[31m'"))[0]!.label).toBe("Bash(printf 'a\\nb\\u001b[31m')");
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

describe("approvals", () => {
  test("isApproved follows the agent's current policy, deny lists included", () => {
    const file = join(home, "Documents/a.txt");
    const [domain, path, tool] = group(bash("git push origin"), kernel("file-read-data", file),
      '[SandboxProxy] denied network-outbound target="api.example.com:443"');
    expect([tool!, path!, domain!].map(g => isApproved(g, policy()))).toEqual([false, false, false]);
    const access = prepareAccessTable({ allowRead: [join(home, "Documents")], allowWrite: [], deny: [], runtimeRoots: [], runtimeDenyRoots: [] });
    const granted = policy({ allow: ["Bash(git push:*)"], domains: ["*.example.com"], access });
    expect([tool!, path!, domain!].map(g => isApproved(g, granted))).toEqual([true, true, true]);
    expect(isApproved(tool!, { ...granted, deny: ["Bash(git:*)"] })).toBe(false);
  });

  test("one approval covers every row it would allow", () => {
    const [read, write, push, pull] = group(bash("git pull"), bash("git push"), kernel("file-write-data", join(home, "d/a")), kernel("file-read-data", join(home, "d/a")));
    expect([push!, pull!].map(g => covers({ kind: "tool", pattern: "Bash(git:*)" }, g))).toEqual([true, true]);
    expect([push!, pull!].map(g => covers({ kind: "tool", pattern: "Bash(git push:*)" }, g))).toEqual([true, false]);
    expect([read!, write!].map(g => covers({ kind: "path", op: "write", path: join(home, "d") }, g))).toEqual([true, true]);
    expect([read!, write!].map(g => covers({ kind: "path", op: "read", path: join(home, "d") }, g))).toEqual([true, false]);
    expect(covers({ kind: "path", op: "read", path: join(home, "d") }, push!)).toBe(false);
  });

  test("approvalLabel names exactly what is granted", () => {
    expect(approvalLabel({ kind: "path", op: "read", path: "/a" })).toBe("read /a");
    expect(approvalLabel({ kind: "tool", pattern: "Bash(git:*)" })).toBe("Bash(git:*)");
  });
});
