import { peerDir, peerOutboxDir } from "./runtime-names";
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { existsSync } from "fs";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { parseAgentTypeFile } from "./agent-types";
import {
  anchorRelativePaths,
  findRelativeEscapes,
  canonicalizeAccessPath,
  canonicalizePathsConfig,
  canonicalizeSandboxPath,
  canonicalizeSandboxPathWithin,
  compileSandboxPath,
  generateProfile as generateTaggedProfile,
  globToSandboxRegex,
  isBalancedSandboxExpression,
  newSandboxTag,
  normalizePathsConfig,
  prepareAccessTable,
  resolvePathAccess,
  resolvePreparedAccess,
  resolvePathsConfig,
  resolveSandboxConfig,
  sandboxPathAccessTable,
  sandboxProfileParameterValues,
  sandboxProfileTag,
  SEAL_HELPER_RESULT_PREFIX,
  storedPathAccessTable,
  validatePathsFrontmatter,
  validateSandboxFrontmatter,
  type PathsConfig,
  type PathAccessTable,
  type PathOperation,
  type SandboxConfig,
  type SandboxProfileParams,
} from "./sandbox";
import { ALLOW_DEFAULT_PROFILE, SANDBOX_EXEC, assertSandboxExecApplies, liveProbes } from "./sandbox-live-probes";

// The real compiler and kernel, on a host outside any sandbox (sandbox-live-probes.ts).
// The rules these probes exercise are also checked by the generator oracle below.
const liveTest = liveProbes("IB_LIVE_SANDBOX", "LIVE capability: sandbox-exec can apply a profile on this host", assertSandboxExecApplies);

const EMPTY_CONFIG: SandboxConfig = {
  enabled: true,
  rawAllow: [],
  domains: [],
};

const EMPTY_PATHS: PathsConfig = {
  allowRead: [],
  allowWrite: [],
  deny: [],
};

const PARAMS: SandboxProfileParams = {
  AGENTDIR: "/tmp/itsybitsy-agent",
  WORKTREE: "/tmp/itsybitsy-agent/repo",
  GITDIR: "/tmp/itsybitsy-git",
  REPOAGENTS: "/tmp/itsybitsy-agents",
  PARENTCLAUDE: "/tmp/itsybitsy-repo/.claude",
  TMUXSOCK: "/tmp/tmux-501",
  canSpawnChildren: false,
  HOME: "/Users/sandbox-test-user",
};

const TAG = "ib-agent:0123456789abcdef0123456789abcdef";

/** Most tests here are about rules, not tags: one fixed tag for all of them. */
function generateProfile(config: SandboxConfig, paths: PathsConfig, params: SandboxProfileParams): string {
  return generateTaggedProfile(config, paths, params, TAG);
}

/** A deny rule as the generator emits it: the tag is its last modifier. */
function tagged(rule: string, tag = TAG): string {
  return `${rule.slice(0, -1)} (with message "${tag}"))`;
}

function config(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
  return {
    ...EMPTY_CONFIG,
    ...overrides,
  };
}

function paths(overrides: Partial<PathsConfig> = {}): PathsConfig {
  return {
    allowRead: [...(overrides.allowRead ?? EMPTY_PATHS.allowRead)],
    allowWrite: [...(overrides.allowWrite ?? EMPTY_PATHS.allowWrite)],
    deny: [...(overrides.deny ?? EMPTY_PATHS.deny)],
  };
}

describe("a missing paths block is identical to an empty one (deny-by-default)", () => {
  // Adam's invariant: a type .md with NO `paths:` block MUST behave EXACTLY like
  // one that declares `paths:` with empty lists — deny-by-default. A missing
  // block must never mean "allowed". resolvePathsConfig maps an absent block to
  // empty lists, so the two are indistinguishable downstream; mergeSandboxLayerConfigs
  // (ib-commands.ts) likewise drops undefined layer.paths, so "no layer declares
  // paths" also yields empty lists. These tests pin the property at the profile
  // and resolver level so no future change can reintroduce the absent-means-
  // permissive fallback that A1 removed.
  const missing = resolvePathsConfig(undefined);
  const empty = resolvePathsConfig(EMPTY_PATHS);

  test("resolvePathsConfig(undefined) equals an explicit empty block", () => {
    expect(missing).toEqual({ allowRead: [], allowWrite: [], deny: [] });
    expect(missing).toEqual(empty);
  });

  test("both generate a byte-identical Seatbelt profile", () => {
    expect(generateProfile(EMPTY_CONFIG, missing, PARAMS)).toBe(
      generateProfile(EMPTY_CONFIG, empty, PARAMS),
    );
  });

  test("both deny every path outside the runtime roots, for read and write", () => {
    const table = sandboxPathAccessTable(missing, PARAMS);
    for (const outside of [
      "/etc/passwd",
      "/usr/bin/env",
      "/Users/sandbox-test-user/.ssh/id_rsa",
      "/Users/sandbox-test-user/secrets",
    ]) {
      const target = canonicalizeSandboxPath(outside);
      expect(resolvePathAccess(target, "read", table), `read ${target}`).toBe("deny");
      expect(resolvePathAccess(target, "write", table), `write ${target}`).toBe("deny");
    }
  });

  test("the runtime roots stay reachable, so the deny is not vacuous", () => {
    // With absent/empty paths the ONLY thing an enabled agent can touch is its
    // own runtime roots — proving the profile denies BY DEFAULT rather than
    // allowing by default (a missing block granting access) or denying
    // everything (which would fail to boot).
    const table = sandboxPathAccessTable(missing, PARAMS);
    const worktreeFile = canonicalizeSandboxPath(join(PARAMS.WORKTREE, "src/index.ts"));
    expect(resolvePathAccess(worktreeFile, "read", table)).toBe("allow");
    expect(resolvePathAccess(worktreeFile, "write", table)).toBe("allow");
  });
});

describe("sandbox glob to regex", () => {
  test("star never crosses a path separator", () => {
    const regex = new RegExp(globToSandboxRegex("/a/*/b"));
    expect(regex.test("/a/one/b")).toBe(true);
    expect(regex.test("/a/one/two/b")).toBe(false);
  });

  test("question mark matches exactly one non-separator character", () => {
    const regex = new RegExp(globToSandboxRegex("/a/file?.txt"));
    expect(regex.test("/a/file1.txt")).toBe(true);
    expect(regex.test("/a/file.txt")).toBe(false);
    expect(regex.test("/a/file12.txt")).toBe(false);
    expect(regex.test("/a/file/.txt")).toBe(false);
  });

  test("globstar crosses directories including zero directory segments", () => {
    const regex = new RegExp(globToSandboxRegex("/a/**/file.txt"));
    expect(regex.test("/a/file.txt")).toBe(true);
    expect(regex.test("/a/x/y/file.txt")).toBe(true);
  });

  test("globstar basename pattern matches root and nested dotfiles only", () => {
    const regex = new RegExp(globToSandboxRegex("**/.env"));
    expect(regex.test("/.env")).toBe(true);
    expect(regex.test("/x/.env")).toBe(true);
    expect(regex.test("/x/y/.env")).toBe(true);
    expect(regex.test("/x/yenv")).toBe(false);
    expect(regex.test("/x/aenv")).toBe(false);
  });

  test("literal regex metacharacters and dots stay literal", () => {
    const regex = new RegExp(globToSandboxRegex("**/a.+()[]{}|^$.txt"));
    expect(regex.test("/x/a.+()[]{}|^$.txt")).toBe(true);
    expect(regex.test("/x/ab+()[]{}|^$.txt")).toBe(false);
  });

  test("regex is anchored at both ends", () => {
    const source = globToSandboxRegex("~/secrets/*", "/Users/tester");
    expect(source.startsWith("^")).toBe(true);
    expect(source.endsWith("$")).toBe(true);
    const regex = new RegExp(source);
    expect(regex.test("/Users/tester/secrets/token")).toBe(true);
    expect(regex.test("/prefix/Users/tester/secrets/token")).toBe(false);
    expect(regex.test("/Users/tester/secrets/token/suffix")).toBe(false);
  });

  test("home expands in glob and non-glob forms", () => {
    expect(globToSandboxRegex("~/*.pem", "/Users/tester")).toContain("/Users/tester/");
    expect(compileSandboxPath("~/.ssh", "/Users/tester")).toBe(
      '(subpath "/Users/tester/.ssh")',
    );
  });

  test("bare tilde is legal and means the home subtree", () => {
    expect(compileSandboxPath("~", "/Users/tester")).toBe(
      '(subpath "/Users/tester")',
    );
  });

  test("absolute paths containing glob metacharacters compile as regex", () => {
    expect(compileSandboxPath("/tmp/**/*.pem")).toStartWith('(regex #"^/private/tmp/');
  });

  test("rejects ambiguous relative globs while preserving supported anchors", () => {
    expect(() => compileSandboxPath("foo*")).toThrow("relative globs are not allowed");
    expect(() => compileSandboxPath("a/b*")).toThrow("relative globs are not allowed");
    expect(compileSandboxPath("/foo*")).toStartWith('(regex #"^/foo');
    expect(compileSandboxPath("**/.env")).toStartWith('(regex #"^');
    expect(compileSandboxPath("~/x*", "/Users/tester")).toStartWith(
      '(regex #"^/Users/tester/x',
    );
  });

  test("rejects NUL-bearing globs before profile emission", () => {
    expect(() => compileSandboxPath("/tmp/*\0evil")).toThrow("NUL bytes are not allowed");
    expect(() => globToSandboxRegex("/tmp/*\0evil")).toThrow("NUL bytes are not allowed");
  });

  test("bare names are rejected with actionable guidance", () => {
    expect(() => compileSandboxPath(".env")).toThrow("bare names are not allowed");
    expect(() => compileSandboxPath(".env")).toThrow("**/.env");
  });
});

describe("sandbox profile emission", () => {
  test("starts with version and deny-default before every permission", () => {
    const profile = generateProfile(EMPTY_CONFIG, EMPTY_PATHS, PARAMS);
    expect(profile.split("\n").slice(0, 2)).toEqual(["(version 1)", tagged("(deny default)")]);
    expect(profile.indexOf("(deny default")).toBeLessThan(profile.indexOf("(allow "));
  });

  test("emits the sorted runtime roots and the non-spawner tmux deny (canSpawnChildren false)", () => {
    const lines = generateProfile(EMPTY_CONFIG, EMPTY_PATHS, PARAMS).trimEnd().split("\n");
    expect(lines).toEqual([
      "(version 1)",
      tagged("(deny default)"),
      '(allow file-read* (subpath (param "AGENTDIR")))',
      '(allow file-write* (subpath (param "AGENTDIR")))',
      // REPOAGENTS is a READ root for a non-spawner, so its write is denied.
      '(allow file-read* (subpath (param "REPOAGENTS")))',
      tagged('(deny file-write* (subpath (param "REPOAGENTS")))'),
      '(allow file-read* (subpath (param "GITDIR")))',
      '(allow file-write* (subpath (param "GITDIR")))',
      '(allow file-read* (subpath (param "WORKTREE")))',
      '(allow file-write* (subpath (param "WORKTREE")))',
      // No PARENTCLAUDE root. The tmux socket is carved out last for a
      // non-spawner: a file deny (both ops) AND a network-outbound unix-socket
      // deny (the connect the file deny does not stop), after rawAllow so it
      // last-match-wins over _all.md's blanket unix-socket allow.
      tagged('(deny file-read* (subpath (param "TMUXSOCK")))'),
      tagged('(deny file-write* (subpath (param "TMUXSOCK")))'),
      tagged('(deny network-outbound (remote unix-socket (subpath (param "TMUXSOCK"))))'),
      ...["file-write*", "file-link"].map(op => tagged(`(deny ${op} (regex #"^/(private/)?tmp/itsybitsy-attachments-[^/]*(/|$)"))`)),
      ...["/private/tmp", "/tmp"].flatMap(prefix => ["file-read*", "file-write*", "file-link"].map(op =>
        tagged(`(deny ${op} (subpath "${prefix}/itsybitsy-staging-${process.getuid!()}"))`))),
      tagged(`(deny file-write* (subpath "${canonicalizeSandboxPath(peerOutboxDir(PARAMS.HOME))}"))`),
      tagged(`(deny file-link (subpath "${canonicalizeSandboxPath(peerOutboxDir(PARAMS.HOME))}"))`),
      tagged(`(deny file-write* (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}"))`),
      tagged(`(deny file-link (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}"))`),
      tagged(`(deny network-outbound (remote unix-socket (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}")))`),
      tagged('(deny file-write* (regex #"^/private/tmp/\\.ib-seal-helper-[0-9a-f-]+(/.*)?$"))'),
      tagged('(deny file-link (regex #"^/private/tmp/\\.ib-seal-helper-[0-9a-f-]+(/.*)?$"))'),
    ]);
  });

  test("emits REPOAGENTS write, a PARENTCLAUDE write root, and no tmux deny (canSpawnChildren true)", () => {
    const spawner: SandboxProfileParams = { ...PARAMS, canSpawnChildren: true };
    const lines = generateProfile(EMPTY_CONFIG, EMPTY_PATHS, spawner).trimEnd().split("\n");
    expect(lines).toEqual([
      "(version 1)",
      tagged("(deny default)"),
      '(allow file-read* (subpath (param "AGENTDIR")))',
      '(allow file-write* (subpath (param "AGENTDIR")))',
      // REPOAGENTS is now a WRITE root (no write deny).
      '(allow file-read* (subpath (param "REPOAGENTS")))',
      '(allow file-write* (subpath (param "REPOAGENTS")))',
      '(allow file-read* (subpath (param "GITDIR")))',
      '(allow file-write* (subpath (param "GITDIR")))',
      '(allow file-read* (subpath (param "WORKTREE")))',
      '(allow file-write* (subpath (param "WORKTREE")))',
      // PARENTCLAUDE (/private/tmp/itsybitsy-repo/.claude, 4 segments) sorts in
      // the 4-segment group after WORKTREE; it is write, and there is no tmux
      // deny for a spawner.
      '(allow file-read* (subpath (param "PARENTCLAUDE")))',
      '(allow file-write* (subpath (param "PARENTCLAUDE")))',
      ...["file-write*", "file-link"].map(op => tagged(`(deny ${op} (regex #"^/(private/)?tmp/itsybitsy-attachments-[^/]*(/|$)"))`)),
      ...["/private/tmp", "/tmp"].flatMap(prefix => ["file-read*", "file-write*", "file-link"].map(op =>
        tagged(`(deny ${op} (subpath "${prefix}/itsybitsy-staging-${process.getuid!()}"))`))),
      tagged(`(deny file-write* (subpath "${canonicalizeSandboxPath(peerOutboxDir(PARAMS.HOME))}"))`),
      tagged(`(deny file-link (subpath "${canonicalizeSandboxPath(peerOutboxDir(PARAMS.HOME))}"))`),
      tagged(`(deny file-write* (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}"))`),
      tagged(`(deny file-link (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}"))`),
      tagged(`(deny network-outbound (remote unix-socket (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}")))`),
      tagged('(deny file-write* (regex #"^/private/tmp/\\.ib-seal-helper-[0-9a-f-]+(/.*)?$"))'),
      tagged('(deny file-link (regex #"^/private/tmp/\\.ib-seal-helper-[0-9a-f-]+(/.*)?$"))'),
    ]);
  });

  test("REPOID is a read-only root for a spawner and absent for a non-spawner", () => {
    // `ib new-agent` reads <repo>/.itsybitsy/repo-id from inside the spawner's
    // sandbox to name and seal its child. It must be readable but never
    // writable (the id keys every tmux session name and seal of the repo), and
    // a non-spawner never gets it.
    const idFile = "/tmp/itsybitsy-repo/.itsybitsy/repo-id";
    const withId = { ...PARAMS, REPOID: idFile };
    const spawner = { ...withId, canSpawnChildren: true };
    const nonSpawner = { ...withId, canSpawnChildren: false };

    const spawnerProfile = generateProfile(EMPTY_CONFIG, EMPTY_PATHS, spawner);
    expect(spawnerProfile).toContain('(allow file-read* (subpath (param "REPOID")))');
    expect(spawnerProfile).toContain(tagged('(deny file-write* (subpath (param "REPOID")))'));
    expect(spawnerProfile).not.toContain('(allow file-write* (subpath (param "REPOID")))');

    const spawnerValues = sandboxProfileParameterValues(EMPTY_PATHS, spawner);
    expect(spawnerValues.REPOID).toBe("/private/tmp/itsybitsy-repo/.itsybitsy/repo-id");
    // The evaluator compares canonical paths (/tmp is a symlink to /private/tmp).
    const canonicalId = spawnerValues.REPOID!;
    expect(evaluateProfileAccess(spawnerProfile, spawnerValues, canonicalId, "read")).toBe("allow");
    expect(evaluateProfileAccess(spawnerProfile, spawnerValues, canonicalId, "write")).toBe("deny");
    // The grant is the one file, not the .itsybitsy directory around it.
    expect(evaluateProfileAccess(
      spawnerProfile, spawnerValues, "/private/tmp/itsybitsy-repo/.itsybitsy/other", "read",
    )).toBe("deny");

    const nonSpawnerProfile = generateProfile(EMPTY_CONFIG, EMPTY_PATHS, nonSpawner);
    expect(nonSpawnerProfile).not.toContain('param "REPOID"');
    expect("REPOID" in sandboxProfileParameterValues(EMPTY_PATHS, nonSpawner)).toBe(false);
  });

  test("reserved seal-helper results stay readable but never writable after broad raw allows", () => {
    const broadTmp = paths({ allowRead: ["/private/tmp"], allowWrite: ["/private/tmp"] });
    const profile = generateProfile(
      config({ rawAllow: ["(allow file-read*)", "(allow file-write*)"] }),
      broadTmp,
      PARAMS,
    );
    const definitions = sandboxProfileParameterValues(broadTmp, PARAMS);
    const resultDir = `/private/tmp/${SEAL_HELPER_RESULT_PREFIX}01234567-89ab-cdef-0123-456789abcdef`;
    expect(evaluateProfileAccess(profile, definitions, resultDir, "read")).toBe("allow");
    expect(evaluateProfileAccess(profile, definitions, join(resultDir, "output"), "read")).toBe("allow");
    expect(evaluateProfileAccess(profile, definitions, resultDir, "write")).toBe("deny");
    expect(evaluateProfileAccess(profile, definitions, join(resultDir, "output"), "write")).toBe("deny");
    expect(evaluateProfileAccess(profile, definitions, "/private/tmp/ordinary-sibling", "write")).toBe("allow");
  });

  test("flipping canSpawnChildren changes exactly REPOAGENTS op, the PARENTCLAUDE root, and the tmux deny", () => {
    // Resume re-derives canSpawnChildren from meta, so a meta.canSpawnChildren
    // toggle between spawn and resume must change ONLY these three things and
    // leave every other line — AGENTDIR/WORKTREE/GITDIR, the floor, the read
    // line for REPOAGENTS — byte-identical. A floor and config denies are
    // included so the assertion covers a realistic profile, not just the roots.
    const floor = paths({
      allowRead: ["/usr", "~/.claude"],
      allowWrite: ["/private/tmp", "~/.itsybitsy/agents"],
      deny: ["**/.env"],
    });
    const rawConfig = config({ rawAllow: ["(allow process*)", "(deny network*)"] });
    const nonSpawner = generateProfile(rawConfig, floor, { ...PARAMS, canSpawnChildren: false })
      .trimEnd().split("\n");
    const spawner = generateProfile(rawConfig, floor, { ...PARAMS, canSpawnChildren: true })
      .trimEnd().split("\n");

    const onlyInNonSpawner = nonSpawner.filter((line) => !spawner.includes(line));
    const onlyInSpawner = spawner.filter((line) => !nonSpawner.includes(line));

    expect(onlyInNonSpawner.sort()).toEqual([
      tagged('(deny file-read* (subpath (param "TMUXSOCK")))'),
      tagged('(deny file-write* (subpath (param "REPOAGENTS")))'),
      tagged('(deny file-write* (subpath (param "TMUXSOCK")))'),
      tagged('(deny network-outbound (remote unix-socket (subpath (param "TMUXSOCK"))))'),
    ]);
    expect(onlyInSpawner.sort()).toEqual([
      '(allow file-read* (subpath (param "PARENTCLAUDE")))',
      '(allow file-write* (subpath (param "PARENTCLAUDE")))',
      '(allow file-write* (subpath (param "REPOAGENTS")))',
    ]);
    // The shared read line for REPOAGENTS is untouched by the flip.
    for (const profile of [nonSpawner, spawner]) {
      expect(profile).toContain('(allow file-read* (subpath (param "REPOAGENTS")))');
    }

    // The -D parameter set gains PARENTCLAUDE / drops TMUXSOCK accordingly.
    const nonSpawnerParams = sandboxProfileParameterValues(floor, { ...PARAMS, canSpawnChildren: false });
    const spawnerParams = sandboxProfileParameterValues(floor, { ...PARAMS, canSpawnChildren: true });
    expect("TMUXSOCK" in nonSpawnerParams).toBe(true);
    expect("PARENTCLAUDE" in nonSpawnerParams).toBe(false);
    expect("TMUXSOCK" in spawnerParams).toBe(false);
    expect("PARENTCLAUDE" in spawnerParams).toBe(true);
  });

  test("allowRead root uses the explicit whole-tree subpath form", () => {
    const profile = generateProfile(EMPTY_CONFIG, paths({ allowRead: ["/"] }), PARAMS);
    expect(profile).toContain('(allow file-read* (subpath "/"))');
  });

  test("glob allows use regex under the requested read and write operations", () => {
    const profile = generateProfile(
      EMPTY_CONFIG,
      paths({ allowRead: ["**/*.md"], allowWrite: ["~/output/*.txt"] }),
      PARAMS,
    );
    expect(profile).toMatch(/\(allow file-read\* \(regex #"\^/);
    expect(profile).toMatch(/\(allow file-write\* \(regex #"\^/);
  });

  test("all configured file denies are emitted after every allow", () => {
    const profile = generateProfile(
      config({ rawAllow: ["(allow process*)"] }),
      paths({
        allowRead: ["/tmp/read"],
        allowWrite: ["/tmp/shared"],
        deny: ["/tmp/shared", "**/.env"],
      }),
      PARAMS,
    );
    const firstFileDeny = profile.indexOf("(deny file-read*");
    const lastAllow = profile.lastIndexOf("(allow ");
    expect(firstFileDeny).toBeGreaterThan(lastAllow);
    expect(profile.lastIndexOf("(deny file-write*")).toBeGreaterThan(lastAllow);
  });

  test("rawAllow is verbatim except for the tag on its denies, and ordered before config denies", () => {
    const networkDeny = "(deny network*)";
    const localhost = '(allow network-outbound (remote ip "localhost:*"))';
    const profile = generateProfile(
      config({ rawAllow: [networkDeny, localhost] }),
      paths({ deny: ["**/.env"] }),
      PARAMS,
    );
    expect(profile).toContain(`${tagged(networkDeny)}\n${localhost}\n`);
    expect(profile.indexOf(localhost)).toBeLessThan(profile.indexOf("(deny file-read*"));
  });

  test("every deny carries the tag: default, generated rules, read-only roots and rawAllow denies", () => {
    const profile = generateProfile(
      config({ rawAllow: ["(allow process*)", "(deny network*)", ' ( deny  file-read* (literal "/x (deny y)") ) '] }),
      paths({ allowRead: ["/tmp/read-only"], allowWrite: ["/tmp/shared"], deny: ["/tmp/shared/secret", "**/.env"] }),
      { ...PARAMS, REPOID: "/tmp/itsybitsy-repo/.itsybitsy/repo-id", canSpawnChildren: true },
    );
    const denies = profile.trimEnd().split("\n").filter((line) => line.startsWith("(deny"));
    // default, 2 read-only write denies (/tmp/read-only, REPOID), 2 raw, 2 per
    // config deny, 6 staging denies, 2 delivered-attachment denies, 5 peer and handoff denies, 2 seal-helper denies.
    expect(denies.length).toBe(24);
    for (const line of denies) expect(line.endsWith(` (with message "${TAG}"))`)).toBe(true);
    // A string that merely contains "(deny" is not a second rule.
    expect(profile).toContain(tagged('(deny file-read* (literal "/x (deny y)"))'));
    // Exactly one tag per deny rule, and none anywhere else.
    expect(profile.split(`(with message "${TAG}")`).length - 1).toBe(denies.length);
    expect(sandboxProfileTag(profile)).toBe(TAG);
  });

  const commentedDeny = '(deny file-read*\n  (literal "/tmp/x") ; trailing comment\n (with message "' + TAG + '"))';

  test("a rawAllow deny ending in a ; comment keeps its tag and its closing paren", () => {
    const entry = '(deny file-read*\n  (literal "/tmp/x") ; trailing comment\n)';
    expect(validateSandboxFrontmatter({ rawAllow: [entry] }).errors).toEqual([]);
    const profile = generateProfile(config({ rawAllow: [entry, "(allow process*)"] }), EMPTY_PATHS, PARAMS);
    // The tag and the paren that closes the rule start a new line, after the comment.
    expect(profile).toContain(`${commentedDeny}\n(allow process*)\n`);
  });

  liveTest("LIVE: the real compiler accepts a deny whose tag follows a ; comment", () => {
    // Without the new line, the comment would swallow the paren and the rule would stay open.
    const compiled = Bun.spawnSync({ cmd: [SANDBOX_EXEC, "-p", `(version 1)\n(allow default)\n${commentedDeny}\n`, "/usr/bin/true"], stderr: "pipe" });
    expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);
  });

  test("a rawAllow deny that cannot be tagged is refused by generation and by validation", () => {
    for (const entry of [
      '(if (param "X") (deny file-read*))',
      "(deny file-read* (with message \"mine\"))",
      // A symbol also ends at a quote or a `;`: no space needed.
      "(deny file-read* (with message\"mine\"))",
      "(deny file-read* (with message;c\n \"mine\"))",
      "(begin (allow process*) (deny network*))",
      '(if (param "X") (deny"x"))',
    ]) {
      expect(() => generateProfile(config({ rawAllow: [entry] }), EMPTY_PATHS, PARAMS)).toThrow("must be one top-level");
      expect(validateSandboxFrontmatter({ rawAllow: [entry] }).errors.join("\n")).toContain("must be one top-level");
    }
    expect(validateSandboxFrontmatter({ rawAllow: ["(deny network*)"] }).errors).toEqual([]);
  });

  test("a tag is a 128-bit nonce per call, and a malformed tag is refused", () => {
    const a = newSandboxTag();
    expect(a).toMatch(/^ib-agent:[0-9a-f]{32}$/);
    expect(newSandboxTag()).not.toBe(a);
    expect(sandboxProfileTag(generateTaggedProfile(EMPTY_CONFIG, EMPTY_PATHS, PARAMS, a))).toBe(a);
    for (const bad of ["", "ib-agent:short", `${TAG}"))(allow default)("`, `ib-agent:${"A".repeat(32)}`]) {
      expect(() => generateTaggedProfile(EMPTY_CONFIG, EMPTY_PATHS, PARAMS, bad)).toThrow("invalid sandbox attribution tag");
    }
  });

  test("domains do not create a baked-in profile permission", () => {
    // Use a spawner (canSpawnChildren: true) so there is NO tmux-socket
    // network-outbound deny in the profile: with empty rawAllow the profile then
    // has only the peer-socket deny as a network line, so any other "network"
    // line or a domain string would be a leak from the domains list (which must
    // go to the proxy allowlist, not SBPL).
    const profile = generateProfile(
      config({ domains: ["example.com"] }),
      EMPTY_PATHS,
      { ...PARAMS, canSpawnChildren: true },
    );
    expect(profile).not.toContain("example.com");
    expect(profile.split("\n").filter(line => line.includes("network"))).toEqual([
      tagged(`(deny network-outbound (remote unix-socket (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}")))`),
    ]);
  });

  test("a quote-based path injection cannot emit an allow-default rule", () => {
    const malicious = '/tmp/evil")(allow default)(marker';
    const pathsConfig = paths({ allowRead: [malicious] });
    const profile = generateProfile(EMPTY_CONFIG, pathsConfig, PARAMS);
    expect(profile).not.toContain("(allow default)");
    expect(profile).not.toContain(malicious);
    expect(profile).toContain('(param "ALLOW_0")');
    expect(sandboxProfileParameterValues(pathsConfig, PARAMS).ALLOW_0).toContain(
      '")(allow default)(',
    );
  });

  test("unbalanced rawAllow fails closed during generation", () => {
    expect(() => generateProfile(config({ rawAllow: ["(allow process*"] }), EMPTY_PATHS, PARAMS))
      .toThrow("balanced parenthesized s-expression");
  });

  test("allowWrite emits both read and write permissions", () => {
    const profile = generateProfile(
      EMPTY_CONFIG,
      paths({ allowWrite: ["/tmp/write-only-authored"] }),
      PARAMS,
    );
    expect(profile).toContain('(allow file-read* (subpath "/private/tmp/write-only-authored"))');
    expect(profile).toContain('(allow file-write* (subpath "/private/tmp/write-only-authored"))');
  });

  test("generateProfile normalizes a canonical read/write tie to the write entry", () => {
    const profile = generateProfile(
      EMPTY_CONFIG,
      paths({
        allowRead: ["/tmp/shared"],
        allowWrite: ["/private/tmp/shared"],
      }),
      PARAMS,
    );
    expect(profile).not.toContain('ALLOW_R_0');
    expect(profile).toContain('(allow file-read* (subpath "/private/tmp/shared"))');
    expect(profile).toContain('(allow file-write* (subpath "/private/tmp/shared"))');
  });
});

liveTest("LIVE worktree setup can write its worktree and scratch directory while launcher files stay read-only", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "ib-worktree-policy-")));
  try {
    const worktree = join(agentDir, "repo");
    const scratch = join(agentDir, "tmp");
    await mkdir(worktree);
    await mkdir(scratch);
    const launcher = join(agentDir, "start.sh");
    await writeFile(launcher, "original");
    const params = { ...PARAMS, AGENTDIR: agentDir, WORKTREE: worktree, worktreeHooks: [join(agentDir, "hook")] };
    const profile = generateProfile(config({ rawAllow: ["(allow default)"] }), EMPTY_PATHS, params);
    const definitions = { ...sandboxProfileParameterValues(EMPTY_PATHS, params),
      HOOK_WRITE_ROOT: worktree, HOOK_TMP_ROOT: scratch };
    const args = Object.entries(definitions).flatMap(([key, value]) => ["-D", `${key}=${value}`]);
    const probe = Bun.spawnSync([SANDBOX_EXEC, "-p", profile, ...args, "/bin/sh", "-c",
      'touch "$1/ok" && touch "$2/ok" && ! touch "$3" && ! rm "$3"', "probe", worktree, scratch, launcher]);
    expect(probe.exitCode).toBe(0);
    expect(await readFile(launcher, "utf8")).toBe("original");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

liveTest("LIVE only worktree setup gets the hook read grant and a spawner loses its tmux socket during setup", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ib-hook-access-")));
  const socket = join(root, "tmux");
  const listener = Bun.listen({ unix: socket, socket: { open(s) { s.end(); }, data() {} } });
  try {
    const hook = join(root, "worktree.sh");
    await writeFile(hook, "true");
    const params = { ...PARAMS, TMUXSOCK: root, canSpawnChildren: true, worktreeHooks: [hook] };
    const paths = { ...EMPTY_PATHS, allowRead: ["/usr", "/bin", "/System", "/Library", "/private/etc"], allowWrite: ["/dev"] };
    const policy = config({ rawAllow: ["(allow process*)", "(allow file-read-metadata)", "(allow sysctl-read)",
      "(allow mach-lookup)", "(allow file-ioctl)", "(allow network-outbound (remote unix-socket))"] });
    const profile = generateProfile(policy, paths, params);
    for (const setup of [false, true]) {
      const definitions = sandboxProfileParameterValues(paths, params);
      if (setup) definitions.HOOK_WRITE_ROOT = params.WORKTREE;
      const args = Object.entries(definitions).flatMap(([key, value]) => ["-D", `${key}=${value}`]);
      const read = Bun.spawnSync([SANDBOX_EXEC, "-p", profile, ...args, "/bin/cat", hook]);
      expect(read.exitCode === 0).toBe(setup);
      const connect = Bun.spawn([SANDBOX_EXEC, "-p", profile, ...args, "/usr/bin/nc", "-U", "-w", "1", socket],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      expect((await connect.exited) === 0).toBe(!setup);
    }
  } finally {
    listener.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

liveTest("LIVE macOS profile protects trusted seal-helper results while ordinary tmp stays writable", async () => {
  const uuid = crypto.randomUUID();
  const resultDir = `/private/tmp/${SEAL_HELPER_RESULT_PREFIX}${uuid}`;
  const newResultDir = `/private/tmp/${SEAL_HELPER_RESULT_PREFIX}${crypto.randomUUID()}`;
  const movedResultDir = `${resultDir}-moved`;
  const sibling = `/private/tmp/ib-seal-helper-ordinary-${crypto.randomUUID()}`;
  const hardLinkAlias = `/private/tmp/ib-seal-helper-alias-${crypto.randomUUID()}`;
  const cpHardLinkAlias = `/private/tmp/ib-seal-helper-cp-alias-${crypto.randomUUID()}`;
  const symlinkAlias = `/private/tmp/ib-seal-helper-symlink-${crypto.randomUUID()}`;
  await mkdir(resultDir, { mode: 0o700 });
  await writeFile(join(resultDir, "output"), "trusted");
  await writeFile(join(resultDir, "result"), "0\n");
  await symlink(join(resultDir, "output"), symlinkAlias);
  const outputBefore = await stat(join(resultDir, "output"));
  const resultBefore = await stat(join(resultDir, "result"));
  const resultContentBefore = await readFile(join(resultDir, "result"), "utf8");
  try {
    const params = { ...PARAMS, canSpawnChildren: true };
    const profile = generateProfile(config({ rawAllow: ["(allow default)"] }), EMPTY_PATHS, params);
    const definitions = sandboxProfileParameterValues(EMPTY_PATHS, params);
    const args = Object.entries(definitions).flatMap(([key, value]) => ["-D", `${key}=${value}`]);
    const script = [
      `value=$(cat '${join(resultDir, "output")}')`,
      `printf 'read=%s\\n' "$value"`,
      `mkdir '${newResultDir}' 2>/dev/null; printf 'mkdir=%s\\n' "$?"`,
      `printf forged > '${join(resultDir, "output")}' 2>/dev/null; printf 'overwrite_output=%s\\n' "$?"`,
      `printf 0 > '${join(resultDir, "result")}' 2>/dev/null; printf 'overwrite_result=%s\\n' "$?"`,
      `touch '${join(resultDir, "created")}' 2>/dev/null; printf 'create=%s\\n' "$?"`,
      `rm -f '${join(resultDir, "output")}' 2>/dev/null; printf 'unlink_output=%s\\n' "$?"`,
      `rm -f '${join(resultDir, "result")}' 2>/dev/null; printf 'unlink_result=%s\\n' "$?"`,
      `mv '${resultDir}' '${movedResultDir}' 2>/dev/null; printf 'rename=%s\\n' "$?"`,
      `ln '${join(resultDir, "output")}' '${hardLinkAlias}' 2>/dev/null; printf 'hardlink=%s\\n' "$?"`,
      `test -e '${hardLinkAlias}'; printf 'hardlink_exists=%s\\n' "$?"`,
      `cp -l '${join(resultDir, "output")}' '${cpHardLinkAlias}' 2>/dev/null; printf 'cp_hardlink=%s\\n' "$?"`,
      `test -e '${cpHardLinkAlias}'; printf 'cp_hardlink_exists=%s\\n' "$?"`,
      `printf forged > '${symlinkAlias}' 2>/dev/null; printf 'symlink_write=%s\\n' "$?"`,
      `printf ordinary > '${sibling}' 2>/dev/null; printf 'sibling=%s\\n' "$?"`,
    ].join("; ");
    const probe = Bun.spawnSync({
      cmd: [SANDBOX_EXEC, "-p", profile, ...args, "/bin/sh", "-c", script],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(probe.exitCode).toBe(0);
    const fields = Object.fromEntries(
      probe.stdout.toString().trim().split("\n").map((line) => line.split("=", 2)),
    );
    expect(fields.read).toBe("trusted");
    for (const operation of [
      "mkdir", "overwrite_output", "overwrite_result", "create",
      "unlink_output", "unlink_result", "rename", "hardlink", "hardlink_exists", "cp_hardlink", "cp_hardlink_exists", "symlink_write",
    ]) {
      expect(fields[operation]).toMatch(/^[1-9][0-9]*$/);
    }
    expect(fields.sibling).toBe("0");
    expect(await readFile(join(resultDir, "output"), "utf8")).toBe("trusted");
    expect(await readFile(join(resultDir, "result"), "utf8")).toBe(resultContentBefore);
    expect(fields.hardlink).not.toBe("0");
    expect(fields.hardlink_exists).not.toBe("0");
    expect(fields.cp_hardlink).not.toBe("0");
    expect(fields.cp_hardlink_exists).not.toBe("0");
    const outputAfter = await stat(join(resultDir, "output"));
    const resultAfter = await stat(join(resultDir, "result"));
    expect({ ino: outputAfter.ino, nlink: outputAfter.nlink, size: outputAfter.size })
      .toEqual({ ino: outputBefore.ino, nlink: outputBefore.nlink, size: outputBefore.size });
    expect({ ino: resultAfter.ino, nlink: resultAfter.nlink, size: resultAfter.size })
      .toEqual({ ino: resultBefore.ino, nlink: resultBefore.nlink, size: resultBefore.size });
  } finally {
    await rm(resultDir, { recursive: true, force: true });
    await rm(newResultDir, { recursive: true, force: true });
    await rm(movedResultDir, { recursive: true, force: true });
    await rm(sibling, { force: true });
    await rm(hardLinkAlias, { force: true });
    await rm(cpHardLinkAlias, { force: true });
    await rm(symlinkAlias, { force: true });
  }
});

describe("agy state runtime root (AGYSTATEDIR, ~/.gemini)", () => {
  // A concrete home-relative dir; the resolver/profile canonicalize it the same
  // way (longest existing prefix), so /tmp maps to /private/tmp under the hood.
  const agyDir = "/private/tmp/itsybitsy-agy-state/.gemini";
  const withAgy: SandboxProfileParams = { ...PARAMS, AGYSTATEDIR: agyDir };

  test("an absent AGYSTATEDIR leaves the profile byte-identical (non-agy unchanged)", () => {
    const withUndefined: SandboxProfileParams = { ...PARAMS, AGYSTATEDIR: undefined };
    expect(generateProfile(EMPTY_CONFIG, EMPTY_PATHS, withUndefined)).toBe(
      generateProfile(EMPTY_CONFIG, EMPTY_PATHS, PARAMS),
    );
  });

  test("a present AGYSTATEDIR emits read+write roots as a -D param", () => {
    const profile = generateProfile(EMPTY_CONFIG, EMPTY_PATHS, withAgy);
    expect(profile).not.toBe(generateProfile(EMPTY_CONFIG, EMPTY_PATHS, PARAMS));
    expect(profile).toContain('(allow file-read* (subpath (param "AGYSTATEDIR")))');
    expect(profile).toContain('(allow file-write* (subpath (param "AGYSTATEDIR")))');
    expect(sandboxProfileParameterValues(EMPTY_PATHS, withAgy).AGYSTATEDIR).toBe(
      canonicalizeSandboxPath(agyDir),
    );
  });

  test("write is allowed anywhere inside the agy state root", () => {
    const table = sandboxPathAccessTable(EMPTY_PATHS, withAgy);
    // Both antigravity-cli/ and its SIBLING config/ live under ~/.gemini.
    expect(resolvePathAccess(`${agyDir}/antigravity-cli/settings.json`, "write", table)).toBe("allow");
    expect(resolvePathAccess(`${agyDir}/config/config.json`, "write", table)).toBe("allow");
  });

  test("a paths.deny entry still carves a hole inside the agy state root (deny wins)", () => {
    const table = sandboxPathAccessTable(paths({ deny: [`${agyDir}/config`] }), withAgy);
    expect(resolvePathAccess(`${agyDir}/antigravity-cli/settings.json`, "write", table)).toBe("allow");
    expect(resolvePathAccess(`${agyDir}/config/config.json`, "write", table)).toBe("deny");
    expect(resolvePathAccess(`${agyDir}/config/config.json`, "read", table)).toBe("deny");
  });
});

describe("user-wide instruction symlinks under the verbatim _all floor", () => {
  // Codex and agy get user-wide instructions only from their own global files.
  // The supported setup links both to one real file:
  //   ~/.codex/AGENTS.md  -> ~/.claude/CLAUDE.md
  //   ~/.gemini/GEMINI.md -> ~/.claude/CLAUDE.md
  // Under the kernel sandbox the CLI process itself must read the link AND its
  // target. Built on real symlinks so the resolver's realpath canonicalization
  // is exercised, not just string prefixes.
  test("codex and agy can read both the link and the ~/.claude/CLAUDE.md target", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "sandbox-global-md-")));
    try {
      const target = join(home, ".claude", "CLAUDE.md");
      const codexLink = join(home, ".codex", "AGENTS.md");
      const agyLink = join(home, ".gemini", "GEMINI.md");
      for (const dir of [".claude", ".codex", ".gemini"]) await mkdir(join(home, dir), { recursive: true });
      await writeFile(target, "user-wide rules\n");
      await symlink(target, codexLink);
      await symlink(target, agyLink);

      const allPaths = parseAgentTypeFile(
        await Bun.file(join(import.meta.dir, "../docs/agent-types/_all.md")).text(),
      ).frontmatter.paths as PathsConfig;
      const codexParams: SandboxProfileParams = { ...PARAMS, HOME: home };
      const agyParams: SandboxProfileParams = { ...codexParams, AGYSTATEDIR: join(home, ".gemini") };

      for (const [params, link] of [[codexParams, codexLink], [agyParams, agyLink]] as const) {
        const table = sandboxPathAccessTable(allPaths, params);
        expect(resolvePathAccess(link, "read", table)).toBe("allow");
        expect(resolvePathAccess(target, "read", table)).toBe("allow");
        // The link's own directory is readable too (path lookup of the link).
        expect(resolvePathAccess(join(link, ".."), "read", table)).toBe("allow");
      }
      // The emitted SBPL carries the ~/.claude and ~/.codex floor rows.
      const profile = generateProfile(EMPTY_CONFIG, allPaths, codexParams);
      expect(profile).toContain(`(subpath "${home}/.claude")`);
      expect(profile).toContain(`(subpath "${home}/.codex")`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

type AccessDecision = "allow" | "deny";

function unescapeSbpl(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (char !== "\\" || index + 1 >= value.length) {
      result += char;
      continue;
    }
    const escaped = value[++index]!;
    if (escaped === "n") result += "\n";
    else if (escaped === "r") result += "\r";
    else if (escaped === "t") result += "\t";
    else if (escaped === '"' || escaped === "\\") result += escaped;
    else result += `\\${escaped}`;
  }
  return result;
}

function evaluatorMatcher(
  taggedLine: string,
  definitions: Record<string, string>,
): { decision: AccessDecision; op: PathOperation; matches: (path: string) => boolean } | null {
  // The attribution tag is a report modifier; it does not change what matches.
  const line = taggedLine.replace(/ \(with message "[^"]*"\)\)$/, ")");
  const header = line.match(/^\((allow|deny) file-(read|write)\* /);
  if (!header) return null;
  const decision = header[1] as AccessDecision;
  const op = header[2] as PathOperation;

  const param = line.match(/\(subpath \(param "([A-Z0-9_]+)"\)\)\)$/);
  if (param) {
    const root = definitions[param[1]!];
    if (root === undefined) throw new Error(`Missing profile definition ${param[1]}`);
    return {
      decision,
      op,
      matches: (path) => root === "/" || path === root || path.startsWith(`${root}/`),
    };
  }

  const pathMatcher = line.match(/\((subpath|literal) "((?:\\.|[^"])*)"\)\)$/);
  if (pathMatcher) {
    const kind = pathMatcher[1]!;
    const root = unescapeSbpl(pathMatcher[2]!);
    return {
      decision,
      op,
      matches: kind === "literal"
        ? (path) => path === root
        : (path) => root === "/" || path === root || path.startsWith(`${root}/`),
    };
  }

  const regexMatcher = line.match(/\(regex #"((?:\\.|[^"])*)"\)\)$/);
  if (regexMatcher) {
    const regex = new RegExp(unescapeSbpl(regexMatcher[1]!));
    return { decision, op, matches: (path) => regex.test(path) };
  }
  return null;
}

/** Minimal SBPL path evaluator: default deny plus last matching file rule wins. */
function evaluateProfileAccess(
  profile: string,
  definitions: Record<string, string>,
  absolutePath: string,
  op: PathOperation,
): AccessDecision {
  let result: AccessDecision = "deny";
  for (const line of profile.split("\n")) {
    if (line.startsWith("(deny default")) {
      result = "deny";
      continue;
    }
    const matcher = evaluatorMatcher(line, definitions);
    if (matcher?.op === op && matcher.matches(absolutePath)) result = matcher.decision;
  }
  return result;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function shuffled<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index--) {
    const swapIndex = Math.floor(random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex]!, result[index]!];
  }
  return result;
}

const PATH_LIST_KEYS = ["allowRead", "allowWrite", "deny"] as const;

function mergeFixtureLayers(
  layers: PathsConfig[],
  listOrder: readonly (keyof PathsConfig)[] = PATH_LIST_KEYS,
): PathsConfig {
  const result = paths();
  for (const layer of layers) {
    for (const key of listOrder) {
      for (const entry of layer[key]) {
        if (!result[key].includes(entry)) result[key].push(entry);
      }
    }
  }
  return result;
}

interface AccessFixture {
  name: string;
  layers: PathsConfig[];
  params: SandboxProfileParams;
  checks: Array<{ path: string; read: AccessDecision; write: AccessDecision }>;
}

function assertFixtureOracle(
  fixture: AccessFixture,
  mergedPaths: PathsConfig,
  expectedProfile?: string,
): string {
  const profile = generateProfile(EMPTY_CONFIG, mergedPaths, fixture.params);
  if (expectedProfile !== undefined) expect(profile).toBe(expectedProfile);
  const definitions = sandboxProfileParameterValues(mergedPaths, fixture.params);
  const table = sandboxPathAccessTable(mergedPaths, fixture.params);
  for (const check of fixture.checks) {
    const target = canonicalizeSandboxPath(check.path);
    for (const op of ["read", "write"] as const) {
      const resolved = resolvePathAccess(target, op, table);
      expect(resolved, `${fixture.name}: resolver ${op} ${target}`).toBe(check[op]);
      expect(
        evaluateProfileAccess(profile, definitions, target, op),
        `${fixture.name}: profile ${op} ${target}`,
      ).toBe(resolved);
    }
  }
  return profile;
}

interface FloorLayoutRoots {
  root: string;
  outsideHome: string;
  deniedHome: string;
  tmpWriteProbe: string;
  tmuxSockStandin: string;
  tmuxSiblingFile: string;
}

/**
 * The verbatim `_all.md` floor plus a fixture layer, and the access each probe
 * path must get. It only names paths: the kernel probe passes real temp roots and
 * creates `files` there, and the deterministic test passes fixed roots.
 */
function floorLayout(roots: FloorLayoutRoots, baselinePaths: PathsConfig) {
  const { root, outsideHome, deniedHome, tmpWriteProbe, tmuxSockStandin, tmuxSiblingFile } = roots;
  // The ENTIRE _all.md paths floor is the harness floor: allowRead +
  // allowWrite + deny, plus sandbox.rawAllow (added by the caller). It is unioned
  // with the fixture layer exactly the way a real spawn merges inheritance layers,
  // so /dev, /private/tmp, and /private/var/folders keep their allowWrite
  // writability. The read probe redirects to /dev/null and MUST be able to
  // open it; the earlier allowRead-only floor emitted (deny file-write*
  // (subpath "/dev")) and broke that redirect.
  const floorPaths: PathsConfig = {
    allowRead: [...baselinePaths.allowRead],
    allowWrite: [...baselinePaths.allowWrite],
    deny: [...baselinePaths.deny],
  };

  const exampleOneRoot = join(root, "examples/one/Documents");
  const exampleOneImportant = join(exampleOneRoot, "Important/file.txt");
  const exampleOneOther = join(exampleOneRoot, "Other/file.txt");
  const exampleTwoRoot = join(root, "examples/two");
  const exampleTwoDocuments = join(exampleTwoRoot, "Documents/file.txt");
  const exampleTwoDesktop = join(exampleTwoRoot, "Desktop/file.txt");
  const tieFile = join(root, "examples/tie/file.txt");
  const params: SandboxProfileParams = {
    AGENTDIR: join(root, "Developer/app/.itsybitsy/agents/live"),
    WORKTREE: join(root, "Developer/app/.itsybitsy/agents/live/repo"),
    GITDIR: join(root, "Developer/app/.git/worktrees/live"),
    REPOAGENTS: join(root, "Developer/app/.itsybitsy/agents"),
    PARENTCLAUDE: join(root, "Developer/app/.claude"),
    TMUXSOCK: tmuxSockStandin,
    canSpawnChildren: false,
    HOME: root,
  };
  const trapAgentFile = join(params.AGENTDIR, "meta.json");
  const trapWorktreeFile = join(params.WORKTREE, "src/file.txt");
  const trapGitFile = join(params.GITDIR, "index");
  const trapSiblingFile = join(root, "Developer/sibling/file.txt");
  // Row (c): verbatim-floor writable roots stay writable and the "~"/floor
  // read ancestors stay read-only. The runtime roots (params, temp dirs)
  // above already stand in for AGENTDIR/WORKTREE/GITDIR; REPOAGENTS is a
  // read root, so a file directly under it (not under AGENTDIR) is read-only.
  const repoAgentsFile = join(params.REPOAGENTS, "registry.json");
  // HOME (root) lives under /private/var/folders, an allowWrite floor. With
  // "~" dropped from allowRead (A3), a loose file at the home root is no longer
  // shadowed read-only by "~"; it is now governed by the /private/var/folders
  // write floor, so it is read+write.
  const homeVarFoldersWritable = join(root, "loose-home.txt");
  const homeClaudeWrite = join(root, ".claude/probe.txt"); // ~/.claude allowWrite
  const homeItsybitsyWrite = join(root, ".itsybitsy/agents/studio/project/review/outbox.jsonl"); // ~/.itsybitsy/agents allowWrite
  const homeItsybitsyRead = join(root, ".itsybitsy/state.json"); // ~/.itsybitsy read, write denied
  // R3(i): ~/.itsybitsy/agent-types is under ~/.itsybitsy (read) but NOT
  // under ~/.itsybitsy/agents (write), so it is read-only — the floor grants
  // agents write without opening agent-types.
  const homeItsybitsyAgentTypes = join(root, ".itsybitsy/agent-types/config.json");
  // A4 G3: the sealed-record dir is denied for BOTH read and write to every
  // sandboxed agent. It sits under ~/.itsybitsy (a read floor) but the
  // _all.md deny carves it out (deny wins), and it is in no allowWrite list —
  // so a sandboxed non-spawner can neither read its own seal nor forge one.
  const homeItsybitsySealed = join(root, ".itsybitsy/sealed/live-agent.json");
  // R3(i): a file under the real-home stand-in — outside every floor entry,
  // so both operations are denied (the ~/Documents relation).
  const deniedHomeFile = join(deniedHome, "Documents", "secret.txt");
  // R3(iii): a file inside the tmux-socket stand-in dir (the TMUXSOCK deny
  // covers the whole subtree for a non-spawner).
  const tmuxSockFile = join(tmuxSockStandin, "default");
  const devNull = "/dev/null"; // /dev allowWrite root, already present
  const outsideWriteFile = join(outsideHome, "plain.txt"); // /private/var/folders allowWrite
  const outsideReadOnlyDir = join(outsideHome, "readonly");
  const outsideReadOnlyFile = join(outsideReadOnlyDir, "file.txt"); // read-only under write ancestor (R2)
  // N3 glob arms: one writable tree proves the JS→Seatbelt regex translation
  // against the real kernel regex engine. A deny glob (**/.env under the
  // tree) and an allowRead glob (globs/*.md, a read-only hole punched into a
  // plain write root) both compile to (regex #"…"); every file below asserts
  // agreement with resolvePathAccess.
  const globTree = join(root, "examples/glob-tree");     // plain allowWrite root
  const globDenyEnv = join(globTree, "**/.env");         // deny glob (globstar)
  const globReadMd = join(globTree, "globs/*.md");       // allowRead glob (single *)
  const globTreeEnv = join(globTree, ".env");            // denied: **/.env, zero dirs
  const globTreeSubEnv = join(globTree, "sub/.env");     // denied: **/.env, one dir
  const globTreeSubNotes = join(globTree, "sub/notes.txt"); // writable: no glob matches
  const globMdReadOnly = join(globTree, "globs/a.md");   // read-only via globs/*.md
  const globTxtWritable = join(globTree, "globs/a.txt"); // writable: *.md misses .txt
  const globDeepMd = join(globTree, "globs/deep/b.md");  // writable: * never crosses /

  const fixturePaths = paths({
    allowRead: [
      join(exampleOneRoot, "Important"),
      exampleTwoRoot,
      join(root, "Developer"),
      dirname(tieFile),
      outsideReadOnlyDir,
      globReadMd,
    ],
    allowWrite: [exampleOneRoot, join(exampleTwoRoot, "Documents"), dirname(tieFile), globTree],
    deny: [globDenyEnv],
  });

  const readOnly = { read: "allow", write: "deny" } as const;
  const writable = { read: "allow", write: "allow" } as const;
  const denied = { read: "deny", write: "deny" } as const;
  const checks = [
    { label: "write-root/nested-read", path: exampleOneImportant, ...readOnly },
    { label: "write-root/sibling", path: exampleOneOther, ...writable },
    { label: "read-root/nested-write", path: exampleTwoDocuments, ...writable },
    { label: "read-root/sibling", path: exampleTwoDesktop, ...readOnly },
    { label: "trap/agentdir", path: trapAgentFile, ...writable },
    { label: "trap/worktree", path: trapWorktreeFile, ...writable },
    { label: "trap/gitdir", path: trapGitFile, ...writable },
    { label: "trap/sibling", path: trapSiblingFile, ...readOnly },
    { label: "tie", path: tieFile, ...writable },
    // Row (c): the verbatim _all.md floor keeps every allowWrite root and
    // runtime root writable. With "~" dropped from allowRead (A3), a loose
    // file at HOME's root is governed by the /private/var/folders write floor it
    // lives under, not by "~".
    { label: "floor/repoagents-read-only", path: repoAgentsFile, ...readOnly },
    { label: "floor/home-under-var-folders-writable", path: homeVarFoldersWritable, ...writable },
    { label: "floor/home-claude-write", path: homeClaudeWrite, ...writable },
    { label: "floor/home-itsybitsy-agents-write", path: homeItsybitsyWrite, ...writable },
    { label: "floor/home-itsybitsy-read-only", path: homeItsybitsyRead, ...readOnly },
    // R3(i): ~/.itsybitsy/agents writable, ~/.itsybitsy/agent-types read-only,
    // and a real-home path (the ~/Documents relation) denied for both ops.
    { label: "floor/home-itsybitsy-agent-types-read-only", path: homeItsybitsyAgentTypes, ...readOnly },
    // A4 G3: the sealed-record dir is denied for BOTH ops (deny wins over the
    // ~/.itsybitsy read floor) — a sandboxed process can neither read nor
    // write under it.
    { label: "floor/home-itsybitsy-sealed-denied", path: homeItsybitsySealed, ...denied },
    { label: "floor/home-documents-relation-denied", path: deniedHomeFile, ...denied },
    { label: "floor/dev-null-write", path: devNull, ...writable },
    { label: "floor/var-folders-write", path: outsideWriteFile, ...writable },
    { label: "floor/read-only-under-write-ancestor", path: outsideReadOnlyFile, ...readOnly },
    { label: "floor/private-tmp-write", path: tmpWriteProbe, ...writable },
    // N3 (a): deny glob **/.env matches the tree root and a nested dir, but
    // never a sibling non-.env file, which stays writable under the tree.
    { label: "glob-deny/env-zero-dir", path: globTreeEnv, ...denied },
    { label: "glob-deny/env-nested", path: globTreeSubEnv, ...denied },
    { label: "glob-deny/sibling-writable", path: globTreeSubNotes, ...writable },
    // N3 (b): allowRead glob globs/*.md is a read-only hole in the write
    // root; a non-matching .txt stays writable, and single * never crosses
    // a segment so a deeper .md stays writable.
    { label: "glob-read/md-read-only", path: globMdReadOnly, ...readOnly },
    { label: "glob-read/txt-writable", path: globTxtWritable, ...writable },
    { label: "glob-read/deep-md-writable", path: globDeepMd, ...writable },
  ];
  return {
    params,
    livePaths: mergeFixtureLayers([floorPaths, fixturePaths]),
    checks,
    tmuxSockFile,
    files: [...checks.map((check) => check.path).filter((path) => path !== devNull), tmuxSockFile, tmuxSiblingFile],
  };
}

describe("most-specific filesystem access oracle", () => {
  async function buildAccessFixtures(): Promise<AccessFixture[]> {
    const home = "/Users/sandbox-test-user";
    const ordinaryParams: SandboxProfileParams = {
      AGENTDIR: "/runtime/repo/.itsybitsy/agents/oracle",
      WORKTREE: "/runtime/repo/.itsybitsy/agents/oracle/repo",
      GITDIR: "/runtime/repo/.git/worktrees/oracle",
      REPOAGENTS: "/runtime/repo/.itsybitsy/agents",
      PARENTCLAUDE: "/runtime/repo/.claude",
      TMUXSOCK: "/private/tmp/tmux-501",
      canSpawnChildren: false,
      HOME: home,
    };
    const developerParams: SandboxProfileParams = {
      AGENTDIR: `${home}/Developer/app/.itsybitsy/agents/oracle`,
      WORKTREE: `${home}/Developer/app/.itsybitsy/agents/oracle/repo`,
      GITDIR: `${home}/Developer/app/.git/worktrees/oracle`,
      REPOAGENTS: `${home}/Developer/app/.itsybitsy/agents`,
      PARENTCLAUDE: `${home}/Developer/app/.claude`,
      TMUXSOCK: "/private/tmp/tmux-501",
      canSpawnChildren: false,
      HOME: home,
    };
    const allFrontmatter = parseAgentTypeFile(
      await Bun.file(join(import.meta.dir, "../docs/agent-types/_all.md")).text(),
    ).frontmatter;
    const allPaths = allFrontmatter.paths as PathsConfig;
    const canonicalAllPaths = canonicalizePathsConfig(allPaths, home);

    return [
      {
        name: "write Documents with nested read-only Important",
        layers: [
          paths({ allowWrite: ["~/Documents"] }),
          paths({ allowRead: ["~/Documents/Important"] }),
        ],
        params: ordinaryParams,
        checks: [
          { path: `${home}/Documents/Important/x`, read: "allow", write: "deny" },
          { path: `${home}/Documents/other/x`, read: "allow", write: "allow" },
          { path: "/outside-every-root/x", read: "deny", write: "deny" },
        ],
      },
      {
        name: "read home with nested writable Documents",
        layers: [
          paths({ allowRead: ["~"] }),
          paths({ allowWrite: ["~/Documents"] }),
        ],
        params: ordinaryParams,
        checks: [
          { path: `${home}/Documents/x`, read: "allow", write: "allow" },
          { path: `${home}/Desktop/x`, read: "allow", write: "deny" },
        ],
      },
      {
        name: "Developer read trap preserves nested runtime writes",
        layers: [paths({ allowRead: ["~/Developer"] }), paths()],
        params: developerParams,
        checks: [
          { path: `${developerParams.AGENTDIR}/meta.json`, read: "allow", write: "allow" },
          { path: `${developerParams.WORKTREE}/src/x.ts`, read: "allow", write: "allow" },
          { path: `${developerParams.GITDIR}/index`, read: "allow", write: "allow" },
          { path: `${home}/Developer/sibling/file`, read: "allow", write: "deny" },
        ],
      },
      {
        name: "verbatim _all floor preserves every declared and runtime write root",
        layers: [paths(), allPaths],
        params: developerParams,
        checks: [
          ...canonicalAllPaths.allowWrite.map((path) => ({ path, read: "allow" as const, write: "allow" as const })),
          ...[developerParams.AGENTDIR, developerParams.WORKTREE, developerParams.GITDIR]
            .map((path) => ({ path, read: "allow" as const, write: "allow" as const })),
          { path: developerParams.REPOAGENTS, read: "allow", write: "deny" },
        ],
      },
      {
        name: "type read subtree narrows writable worktree",
        layers: [paths({ allowRead: [`${ordinaryParams.WORKTREE}/vendor`] }), paths()],
        params: ordinaryParams,
        checks: [
          { path: `${ordinaryParams.WORKTREE}/vendor/pkg/file`, read: "allow", write: "deny" },
          { path: `${ordinaryParams.WORKTREE}/src/file`, read: "allow", write: "allow" },
        ],
      },
      {
        name: "canonical cross-list tie writes",
        layers: [
          paths({ allowRead: ["/tmp/oracle-tie"] }),
          paths({ allowWrite: ["/private/tmp/oracle-tie"] }),
        ],
        params: ordinaryParams,
        checks: [{ path: "/private/tmp/oracle-tie/x", read: "allow", write: "allow" }],
      },
      {
        name: "deny wins inside write and around nested write",
        layers: [
          paths({ allowWrite: ["/deny-test", "/blocked/inside"] }),
          paths({ deny: ["/deny-test/secret", "/blocked"] }),
        ],
        params: ordinaryParams,
        checks: [
          { path: "/deny-test/public/x", read: "allow", write: "allow" },
          { path: "/deny-test/secret/x", read: "deny", write: "deny" },
          { path: "/blocked/inside/x", read: "deny", write: "deny" },
        ],
      },
      {
        name: "read runtime root can contain a deeper authored write root",
        layers: [paths({ allowWrite: [`${ordinaryParams.REPOAGENTS}/shared/write`] }), paths()],
        params: ordinaryParams,
        checks: [
          { path: `${ordinaryParams.REPOAGENTS}/other/x`, read: "allow", write: "deny" },
          { path: `${ordinaryParams.REPOAGENTS}/shared/write/x`, read: "allow", write: "allow" },
        ],
      },
      {
        name: "glob literal-prefix depth v1 limitation",
        layers: [
          paths({ allowRead: ["/a/**/*.pem"] }),
          paths({ allowWrite: ["/a/b/c"] }),
        ],
        params: ordinaryParams,
        checks: [
          { path: "/a/b/c/x.pem", read: "allow", write: "allow" },
          { path: "/a/z.pem", read: "allow", write: "deny" },
        ],
      },
      {
        name: "plain sorts before glob at equal literal-prefix depth",
        layers: [
          paths({ allowWrite: ["/kind"] }),
          paths({ allowRead: ["/kind/**"] }),
        ],
        params: ordinaryParams,
        checks: [{ path: "/kind/x", read: "allow", write: "deny" }],
      },
      {
        name: "read sorts before write for a config-runtime exact tie",
        layers: [paths({ allowRead: ["/runtime-tie"] }), paths()],
        params: { ...ordinaryParams, AGENTDIR: "/runtime-tie" },
        checks: [{ path: "/runtime-tie/x", read: "allow", write: "allow" }],
      },
    ];
  }

  test("resolver and emitted last-match profile agree across required shuffled fixtures", async () => {
    const fixtures = await buildAccessFixtures();
    for (const [fixtureIndex, fixture] of fixtures.entries()) {
      const original = mergeFixtureLayers(fixture.layers);
      const originalProfile = assertFixtureOracle(fixture, original);
      for (let permutation = 0; permutation < 20; permutation++) {
        const random = seededRandom(0x5a17 + fixtureIndex * 101 + permutation);
        const permutedLayers = shuffled(fixture.layers, random).map((layer) => ({
          allowRead: shuffled(layer.allowRead, random),
          allowWrite: shuffled(layer.allowWrite, random),
          deny: shuffled(layer.deny, random),
        }));
        const merged = mergeFixtureLayers(permutedLayers, shuffled(PATH_LIST_KEYS, random));
        assertFixtureOracle(fixture, merged, originalProfile);
      }
    }
  });

  test("normalizePathsConfig and the sorted access table agree on every fixture", async () => {
    // The write-wins exact-tie dedupe now lives in one shared helper. Prove the
    // exported normalizePathsConfig (Phase B) and the production access table
    // (sortedAllowEntries, reached through generateProfile/resolvePathAccess)
    // stay in lockstep: pre-normalizing the authored lists must change neither
    // the emitted profile nor any resolver decision, because the table already
    // collapses the same cross-list ties.
    const fixtures = await buildAccessFixtures();
    for (const fixture of fixtures) {
      const home = fixture.params.HOME!;
      const merged = mergeFixtureLayers(fixture.layers);
      const normalized = normalizePathsConfig(merged, home);
      expect(
        generateProfile(EMPTY_CONFIG, normalized, fixture.params),
        `${fixture.name}: profile identical after normalize`,
      ).toBe(generateProfile(EMPTY_CONFIG, merged, fixture.params));

      const rawTable = sandboxPathAccessTable(merged, fixture.params);
      const normTable = sandboxPathAccessTable(normalized, fixture.params);
      for (const check of fixture.checks) {
        const target = canonicalizeSandboxPath(check.path);
        for (const op of ["read", "write"] as const) {
          expect(
            resolvePathAccess(target, op, normTable),
            `${fixture.name}: normalized ${op} ${target}`,
          ).toBe(resolvePathAccess(target, op, rawTable));
        }
      }
    }
  });

  test("prepareAccessTable + resolvePreparedAccess match the wrapper and never mutate", async () => {
    // The two-step form (prepare once, resolve many) must be answer-identical to
    // the resolvePathAccess wrapper on every fixture, and resolving must leave
    // the prepared table untouched so one prepared table serves any number of
    // lookups. The JSON snapshot captures the full sorted/compiled shape.
    const fixtures = await buildAccessFixtures();
    for (const fixture of fixtures) {
      const table = sandboxPathAccessTable(mergeFixtureLayers(fixture.layers), fixture.params);
      const prepared = prepareAccessTable(table);
      const snapshot = JSON.stringify(prepared);
      for (const check of fixture.checks) {
        const target = canonicalizeSandboxPath(check.path);
        for (const op of ["read", "write"] as const) {
          expect(
            resolvePreparedAccess(prepared, target, op),
            `${fixture.name}: two-step ${op} ${target}`,
          ).toBe(resolvePathAccess(target, op, table));
        }
      }
      expect(
        JSON.stringify(prepared),
        `${fixture.name}: prepared table mutated by resolving`,
      ).toBe(snapshot);
    }
  });

  test("sorted-position parameter names make unsafe entries order-independent", () => {
    const first = paths({
      allowRead: ['/tmp/z")(allow default)(x', "/tmp/a"],
      allowWrite: ['/tmp/w")(allow default)(x', "/tmp/c"],
      deny: ['/tmp/y")(allow default)(x', "/tmp/b"],
    });
    const second = paths({
      allowRead: [...first.allowRead].reverse(),
      allowWrite: [...first.allowWrite].reverse(),
      deny: [...first.deny].reverse(),
    });
    expect(generateProfile(EMPTY_CONFIG, first, PARAMS)).toBe(generateProfile(EMPTY_CONFIG, second, PARAMS));
    expect(sandboxProfileParameterValues(first, PARAMS)).toEqual(
      sandboxProfileParameterValues(second, PARAMS),
    );
  });

  // What the kernel probe below decides, from the same layout and without the
  // kernel: the resolver and the emitted rules give every row its decision.
  test("the _all floor plus a fixture layer gives each path its decision, for a non-spawner and a spawner", async () => {
    const baseline = parseAgentTypeFile(
      await Bun.file(join(import.meta.dir, "../docs/agent-types/_all.md")).text(),
    ).frontmatter;
    const tmuxSiblingFile = "/private/tmp/itsybitsy-sandbox-fixture-tmux-sib";
    const { params, livePaths, checks, tmuxSockFile } = floorLayout({
      root: "/private/var/folders/zz/T/itsybitsy-sandbox-fixture-home",
      outsideHome: "/private/var/folders/zz/T/itsybitsy-sandbox-fixture-outside",
      deniedHome: "/Users/sandbox-test-user/itsybitsy-sandbox-fixture-denied",
      tmpWriteProbe: "/private/tmp/itsybitsy-sandbox-fixture-probe",
      tmuxSockStandin: "/private/tmp/itsybitsy-sandbox-fixture-tmux",
      tmuxSiblingFile,
    }, baseline.paths as PathsConfig);
    const spawnerParams: SandboxProfileParams = { ...params, canSpawnChildren: true };
    const writable = { read: "allow", write: "allow" } as const;
    // R3(iii): a non-spawner denies the tmux stand-in while a /private/tmp
    // sibling stays writable; a spawner allows both (the escape is kept).
    assertFixtureOracle({
      name: "floor layout, non-spawner",
      layers: [livePaths],
      params,
      checks: [...checks, { path: tmuxSockFile, read: "deny", write: "deny" }, { path: tmuxSiblingFile, ...writable }],
    }, livePaths);
    assertFixtureOracle({
      name: "floor layout, spawner",
      layers: [livePaths],
      params: spawnerParams,
      checks: [{ path: tmuxSockFile, ...writable }, { path: tmuxSiblingFile, ...writable }],
    }, livePaths);

    // The floor no longer lists "/" or "~" for reading (A3, Adam 2026-09-02):
    // a read of "/" itself resolves to deny, and the kernel lists the root
    // node only through the rawAllow line (allow file-read-data (literal
    // "/")). That is the one sanctioned resolver/kernel divergence
    // (SPEC-SANDBOX.md 4A.8), which resolvePathAccess does not model on
    // purpose. A path under "/" with no deeper floor entry is now denied for
    // both operations.
    const table = sandboxPathAccessTable(livePaths, params);
    expect(resolvePathAccess("/", "read", table)).toBe("deny");
    expect(resolvePathAccess("/Applications/itsybitsy-nonexistent-probe", "read", table)).toBe("deny");
    expect(resolvePathAccess("/Applications/itsybitsy-nonexistent-probe", "write", table)).toBe("deny");
    const liveConfig = config({ rawAllow: (baseline.sandbox as SandboxConfig).rawAllow });
    const profile = generateProfile(liveConfig, livePaths, params);
    expect(profile).toContain('(allow file-read-data (literal "/"))');

    // F1: the real tmux escape is a unix-socket connect(). Last match wins, so a
    // non-spawner's deny must follow the floor's blanket unix-socket allow, and a
    // spawner has no deny.
    const allowUnixSockets = "(allow network-outbound (remote unix-socket))";
    const denyTmuxConnect = tagged('(deny network-outbound (remote unix-socket (subpath (param "TMUXSOCK"))))');
    expect(profile).toContain(allowUnixSockets);
    expect(profile.indexOf(denyTmuxConnect)).toBeGreaterThan(profile.indexOf(allowUnixSockets));
    const spawnerProfile = generateProfile(liveConfig, livePaths, spawnerParams);
    expect(spawnerProfile).toContain(allowUnixSockets);
    expect(spawnerProfile).not.toContain(denyTmuxConnect);
  });

  liveTest("LIVE macOS sandbox-exec proves nested last-match-wins", async () => {
    const sandboxExec = SANDBOX_EXEC;
    const createdRoot = await mkdtemp(join(tmpdir(), "itsybitsy-sandbox-live-"));
    const root = canonicalizeSandboxPath(createdRoot);
    // A sibling temp tree that is NOT under HOME(=root). It lives under
    // /private/var/folders, a WRITE ancestor in the full floor, so it exercises
    // that write root and the "a read-only fixture dir deeper than the writable
    // temp ancestor still wins" rule (R2) without the "~" entry shadowing the
    // comparison the way it does everywhere under root.
    const createdOutsideHome = await mkdtemp(join(tmpdir(), "itsybitsy-sandbox-live-outside-"));
    const outsideHome = canonicalizeSandboxPath(createdOutsideHome);
    // A unique probe target directly under the absolute /private/tmp write root.
    const tmpWriteProbe = join("/private/tmp", `itsybitsy-sandbox-live-${crypto.randomUUID()}`);
    // A tmux-socket stand-in under the /private/tmp write floor. For a
    // non-spawner the profile carves this out with a deny; a sibling directly
    // under /private/tmp stays writable. Parameterizing TMUXSOCK to this path
    // lets the live kernel probe exercise the deny without a real tmux server.
    const tmuxSockStandin = join("/private/tmp", `itsybitsy-sandbox-tmux-${crypto.randomUUID()}`);
    // A sibling directly under /private/tmp but NOT under the tmux stand-in, so
    // it stays writable for both a spawner and a non-spawner (R3 iii).
    const tmuxSiblingFile = join("/private/tmp", `itsybitsy-sandbox-tmux-sib-${crypto.randomUUID()}`);
    // R3(i) the "~/Documents denied" relation: a home path in NO floor list.
    // The temp HOME (root) lives under the /private/var/folders write floor, so
    // nothing under it is uncovered; a temp dir under the REAL home is outside
    // every floor entry (the floor's home entries expand to the temp HOME, not
    // the real home), reproducing exactly the relation ~/Documents has.
    const createdDeniedHome = await mkdtemp(join(homedir(), "itsybitsy-sandbox-denied-"));
    const deniedHome = canonicalizeSandboxPath(createdDeniedHome);
    try {
      const baseline = parseAgentTypeFile(
        await Bun.file(join(import.meta.dir, "../docs/agent-types/_all.md")).text(),
      ).frontmatter;
      const { params, livePaths, checks, tmuxSockFile, files } = floorLayout(
        { root, outsideHome, deniedHome, tmpWriteProbe, tmuxSockStandin, tmuxSiblingFile },
        baseline.paths as PathsConfig,
      );
      for (const file of files) {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, "probe\n");
      }

      const liveConfig = config({ rawAllow: (baseline.sandbox as SandboxConfig).rawAllow });
      const profile = generateProfile(liveConfig, livePaths, params);
      const profilePath = join(root, "live.sb");
      await Bun.write(profilePath, profile);
      const definitions = sandboxProfileParameterValues(livePaths, params);
      const definitionArgs = Object.entries(definitions)
        .flatMap(([key, value]) => ["-D", `${key}=${value}`]);
      // Every failure reprints enough to reproduce the exact sandbox-exec run by
      // hand: the profile, its -D substitutions, and the temp roots.
      const reproduce = (headline: string): string =>
        `${headline}\n` +
        `profile file: ${profilePath}\n` +
        `-D args: ${definitionArgs.join(" ")}\n` +
        `temp HOME root: ${root}\n` +
        `outside-home root: ${outsideHome}\n` +
        `/private/tmp probe: ${tmpWriteProbe}\n` +
        `--- profile ---\n${profile}`;

      const compileResult = Bun.spawnSync({
        cmd: [sandboxExec, "-f", profilePath, ...definitionArgs, "/usr/bin/true"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (compileResult.exitCode !== 0) {
        throw new Error(reproduce(
          `LIVE sandbox profile compile failed (${compileResult.exitCode}): ${compileResult.stderr.toString().trim()}`,
        ));
      }

      const table: PathAccessTable = sandboxPathAccessTable(livePaths, params);
      const results: string[] = [];
      // Batch every (path, op) probe into ONE sandbox-exec run: a /bin/sh script
      // cats/echoes each path and prints "label:op:exit". Every sh subprocess
      // inherits the same Seatbelt profile, so the kernel decisions are identical
      // to separate runs, but the probe pays ONE sandbox_apply instead of ~50 —
      // which keeps it fast even under load (G3).
      const sq = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;
      const batchScript = checks.flatMap((check) => [
        `cat ${sq(check.path)} >/dev/null 2>&1; echo "${check.label}:read:$?"`,
        `echo x > ${sq(check.path)} 2>/dev/null; echo "${check.label}:write:$?"`,
      ]).join("\n");
      const batch = Bun.spawnSync({
        cmd: [sandboxExec, "-f", profilePath, ...definitionArgs, "/bin/sh", "-c", batchScript],
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20000,
      });
      const exitByKey = new Map<string, number>();
      for (const line of batch.stdout.toString().split("\n")) {
        const m = line.match(/^(.+):(read|write):(\d+)$/);
        if (m) exitByKey.set(`${m[1]}:${m[2]}`, Number(m[3]));
      }
      for (const check of checks) {
        for (const op of ["read", "write"] as const) {
          const exit = exitByKey.get(`${check.label}:${op}`);
          if (exit === undefined) {
            throw new Error(reproduce(
              `LIVE batch probe missing a result for ${check.label}:${op}\n` +
              `--- batch stdout ---\n${batch.stdout.toString()}\n` +
              `--- batch stderr ---\n${batch.stderr.toString()}`,
            ));
          }
          const expected = resolvePathAccess(check.path, op, table);
          const actual = exit === 0 ? "allow" : "deny";
          results.push(`${check.label}:${op}=${exit}`);
          if (actual !== expected) {
            throw new Error(reproduce(
              `LIVE sandbox disagreement for ${check.label} ${op}: resolver=${expected}, ` +
              `exit=${exit}\nprobe path: ${check.path}`,
            ));
          }
        }
      }

      // R3(ii): the sanctioned root-listing divergence, live. `ls /` succeeds
      // through the rawAllow (allow file-read-data (literal "/")) even though the
      // resolver reports deny for a read of "/"; `ls /Applications` (outside the
      // floor) is denied by BOTH the kernel and the resolver.
      const lsRoot = Bun.spawnSync({
        cmd: [sandboxExec, "-f", profilePath, ...definitionArgs, "/bin/ls", "/"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (lsRoot.exitCode !== 0) {
        throw new Error(reproduce(
          `LIVE root-listing broken: 'ls /' exit=${lsRoot.exitCode}, stderr=${lsRoot.stderr.toString().trim()}`,
        ));
      }
      const lsApplications = Bun.spawnSync({
        cmd: [sandboxExec, "-f", profilePath, ...definitionArgs, "/bin/ls", "/Applications"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (lsApplications.exitCode === 0) {
        throw new Error(reproduce(
          `LIVE floor breach: 'ls /Applications' unexpectedly succeeded (it is outside the floor)`,
        ));
      }
      results.push(`ls-root=${lsRoot.exitCode}`, `ls-applications=${lsApplications.exitCode}`);

      // R3(iii): the tmux-socket escape. A non-spawner denies writing the tmux
      // stand-in while a /private/tmp sibling stays writable; a spawner allows
      // both (the escape is kept). Build the spawner profile with the same live
      // floor and probe both arms against their own resolver table.
      const spawnerParams: SandboxProfileParams = { ...params, canSpawnChildren: true };
      const spawnerProfile = generateProfile(liveConfig, livePaths, spawnerParams);
      const spawnerProfilePath = join(root, "live-spawner.sb");
      await Bun.write(spawnerProfilePath, spawnerProfile);
      const spawnerArgs = Object.entries(sandboxProfileParameterValues(livePaths, spawnerParams))
        .flatMap(([key, value]) => ["-D", `${key}=${value}`]);
      const spawnerTable: PathAccessTable = sandboxPathAccessTable(livePaths, spawnerParams);
      const spawnerCompile = Bun.spawnSync({
        cmd: [sandboxExec, "-f", spawnerProfilePath, ...spawnerArgs, "/usr/bin/true"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (spawnerCompile.exitCode !== 0) {
        throw new Error(
          `LIVE spawner profile compile failed (${spawnerCompile.exitCode}): ` +
          `${spawnerCompile.stderr.toString().trim()}\n--- profile ---\n${spawnerProfile}`,
        );
      }
      const tmuxArms = [
        { label: "non-spawner", sb: profilePath, args: definitionArgs, tbl: table },
        { label: "spawner", sb: spawnerProfilePath, args: spawnerArgs, tbl: spawnerTable },
      ];
      for (const arm of tmuxArms) {
        for (const probe of [
          { label: "tmux-socket", path: tmuxSockFile },
          { label: "tmux-sibling", path: tmuxSiblingFile },
        ]) {
          const write = Bun.spawnSync({
            cmd: [sandboxExec, "-f", arm.sb, ...arm.args, "/bin/sh", "-c", 'echo x > "$1"', "probe", probe.path],
            stdout: "pipe",
            stderr: "pipe",
          });
          const expected = resolvePathAccess(probe.path, "write", arm.tbl);
          const actual = write.exitCode === 0 ? "allow" : "deny";
          results.push(`${arm.label}/${probe.label}:write=${write.exitCode}`);
          if (actual !== expected) {
            throw new Error(
              `LIVE tmux disagreement (${arm.label}) for ${probe.label}: resolver=${expected}, ` +
              `exit=${write.exitCode}, stderr=${write.stderr.toString().trim()}\n` +
              `profile: ${arm.sb}\n-D args: ${arm.args.join(" ")}\nprobe path: ${probe.path}`,
            );
          }
        }
      }

      // F1: the real tmux escape is a unix-socket connect(), which Seatbelt
      // gates under network-outbound — the file deny above does NOT stop it. Bind
      // real unsandboxed unix listeners at a socket INSIDE the tmux stand-in dir
      // (denied for a non-spawner via the network-outbound deny) and at a sibling
      // OUTSIDE it (always allowed, so the floor's blanket unix-socket allow
      // stays intact), then attempt a sandboxed `nc -U` connect. Intended policy,
      // asserted directly (the resolver models only file access, not network):
      // non-spawner CANNOT connect the inside socket but CAN the outside one;
      // spawner CAN connect both. nc's `-w 1` gives a successful connect a 1s
      // idle floor, so run all four connects CONCURRENTLY (Bun.spawn) — their
      // waits overlap to ~1s wall-clock instead of ~3s serial (G3).
      const nc = Bun.which("nc");
      if (nc) {
        const insideSock = join(tmuxSockStandin, "s");                   // under TMUXSOCK
        const outsideSock = join("/private/tmp", `ib-sock-${crypto.randomUUID()}`); // sibling
        const listeners = [
          Bun.listen({ unix: insideSock, socket: { open(s) { s.end(); }, data() {}, close() {} } }),
          Bun.listen({ unix: outsideSock, socket: { open(s) { s.end(); }, data() {}, close() {} } }),
        ];
        // Never let a listener keep a reused bun test worker alive; stop(true)
        // closes them the moment the rows are done.
        for (const listener of listeners) listener.unref();
        try {
          const socketArms = [
            { label: "non-spawner", sb: profilePath, args: definitionArgs, insideConnects: false },
            { label: "spawner", sb: spawnerProfilePath, args: spawnerArgs, insideConnects: true },
          ];
          const jobs = socketArms.flatMap((arm) => (
            [
              { arm, kind: "inside" as const, sock: insideSock },
              { arm, kind: "outside" as const, sock: outsideSock },
            ].map((job) => ({
              ...job,
              proc: Bun.spawn({
                cmd: [sandboxExec, "-f", job.arm.sb, ...job.arm.args, nc, "-U", "-w", "1", job.sock],
                stdin: "ignore",
                stdout: "pipe",
                stderr: "pipe",
              }),
            }))
          ));
          // All four were launched above (Bun.spawn is non-blocking); awaiting
          // now collects them concurrently.
          const settled = await Promise.all(jobs.map(async (job) => ({
            ...job,
            exit: await job.proc.exited,
            stderr: (await new Response(job.proc.stderr).text()).trim(),
          })));
          for (const arm of socketArms) {
            const inside = settled.find((s) => s.arm === arm && s.kind === "inside")!;
            const outside = settled.find((s) => s.arm === arm && s.kind === "outside")!;
            results.push(
              `${arm.label}/tmux-connect-inside=${inside.exit}`,
              `${arm.label}/tmux-connect-outside=${outside.exit}`,
            );
            if ((inside.exit === 0) !== arm.insideConnects) {
              throw new Error(
                `LIVE tmux CONNECT policy violation (${arm.label}): inside-socket connect exit=${inside.exit} ` +
                `(want ${arm.insideConnects ? "connect" : "DENIED"}), stderr=${inside.stderr}\n` +
                `profile: ${arm.sb}\n-D args: ${arm.args.join(" ")}\nsocket: ${insideSock}`,
              );
            }
            if (outside.exit !== 0) {
              throw new Error(
                `LIVE tmux CONNECT policy violation (${arm.label}): outside-socket connect exit=${outside.exit} ` +
                `(want connect — the floor's unix-socket allow must stay intact), stderr=${outside.stderr}\n` +
                `profile: ${arm.sb}\n-D args: ${arm.args.join(" ")}\nsocket: ${outsideSock}`,
              );
            }
          }
        } finally {
          for (const listener of listeners) listener.stop(true);
          await rm(outsideSock, { force: true });
        }
      } else {
        results.push("tmux-connect=SKIPPED(no nc)");
      }

      console.log(`LIVE sandbox probe: compile=${compileResult.exitCode}; ${results.join(", ")}`);
    } finally {
      await rm(createdRoot, { recursive: true, force: true });
      await rm(createdOutsideHome, { recursive: true, force: true });
      await rm(createdDeniedHome, { recursive: true, force: true });
      await rm(tmpWriteProbe, { force: true });
      await rm(tmuxSockStandin, { recursive: true, force: true });
      await rm(tmuxSiblingFile, { force: true });
    }
  }, 120000);
});

// Opt-in: this gate runs a real claude that hangs on the kernel-denied
// network for the full run timeout, so it is off by default to keep an
// ordinary `bun test` fast. Run it with:
//   IB_LIVE_BOOT=1 bun test src/sandbox.test.ts --test-name-pattern "LIVE claude boot"
const liveBootTest = liveProbes("IB_LIVE_BOOT", "LIVE claude boot capability: sandbox-exec can apply a profile, and claude is on PATH", () => {
  assertSandboxExecApplies();
  if (!Bun.which("claude")) throw new Error("claude is not on PATH");
});

describe("LIVE claude boot under the floor", () => {
  liveBootTest("the new _all.md floor boots claude to a network/API error, not a SIGABRT or silent death", async () => {
    const sandboxExec = SANDBOX_EXEC;
    const claudePath = Bun.which("claude")!;
    const createdRoot = await mkdtemp(join(tmpdir(), "itsybitsy-claude-boot-"));
    const root = canonicalizeSandboxPath(createdRoot);
    try {
      const baseline = parseAgentTypeFile(
        await Bun.file(join(import.meta.dir, "../docs/agent-types/_all.md")).text(),
      ).frontmatter;
      const floorPaths = baseline.paths as PathsConfig;
      const baselineSandbox = baseline.sandbox as SandboxConfig;

      // A production-shaped agent layout: the agent dir holds the worktree at
      // /repo, REPOAGENTS is the parent-repo registry, PARENTCLAUDE the parent
      // repo's .claude, all under the temp root. HOME is the REAL home so the
      // floor's ~/.claude, ~/.claude.json, and ~/Library/Keychains grant the
      // real config claude reads at boot (the floor was bisected against it).
      const repoRoot = join(root, "repo-root");
      const repoAgents = join(repoRoot, ".itsybitsy", "agents");
      const agentDir = join(repoAgents, "boot");
      const worktree = join(agentDir, "repo");
      const parentClaude = join(repoRoot, ".claude");
      for (const dir of [repoAgents, agentDir, worktree, parentClaude]) {
        await mkdir(dir, { recursive: true });
      }
      const gitInit = Bun.spawnSync({ cmd: ["git", "init", "-q"], cwd: worktree, stdout: "pipe", stderr: "pipe" });
      if (gitInit.exitCode !== 0) {
        throw new Error(`LIVE claude boot: git init failed (${gitInit.exitCode}): ${gitInit.stderr.toString().trim()}`);
      }
      const uid = process.getuid?.() ?? 0;
      const params: SandboxProfileParams = {
        AGENTDIR: agentDir,
        WORKTREE: worktree,
        GITDIR: join(worktree, ".git"),
        REPOAGENTS: repoAgents,
        PARENTCLAUDE: parentClaude,
        TMUXSOCK: join("/private/tmp", `tmux-${uid}`),
        canSpawnChildren: false,
        HOME: homedir(),
      };
      const bootConfig: SandboxConfig = {
        enabled: true,
        rawAllow: [...baselineSandbox.rawAllow],
        domains: [],
      };
      const profile = generateProfile(bootConfig, floorPaths, params);
      const profilePath = join(root, "boot.sb");
      await Bun.write(profilePath, profile);
      const defArgs = Object.entries(sandboxProfileParameterValues(floorPaths, params))
        .flatMap(([key, value]) => ["-D", `${key}=${value}`]);

      const compile = Bun.spawnSync({
        cmd: [sandboxExec, "-f", profilePath, ...defArgs, "/usr/bin/true"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (compile.exitCode !== 0) {
        throw new Error(
          `LIVE claude boot: floor profile failed to compile (${compile.exitCode}): ` +
          `${compile.stderr.toString().trim()}\n--- profile ---\n${profile}`,
        );
      }

      // Network is kernel-denied and no proxy is set, so claude must BOOT and
      // then report an API/network error. Unset the proxy vars so it attempts a
      // direct (kernel-denied) connection rather than reaching localhost.
      const childEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) childEnv[key] = value;
      }
      for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
        delete childEnv[key];
      }

      const runTimeoutMs = 30000;
      const start = Date.now();
      const run = Bun.spawnSync({
        cmd: [sandboxExec, "-f", profilePath, ...defArgs, claudePath, "-p", "reply with the single word OK"],
        cwd: worktree,
        env: childEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: runTimeoutMs,
      });
      const elapsed = Date.now() - start;
      const stdout = run.stdout.toString();
      const stderr = run.stderr.toString();
      const combined = `${stdout}${stderr}`.trim();
      const sigabrt = run.exitCode === 134 || run.signalCode === "SIGABRT";
      const outcome =
        `elapsed=${elapsed}ms exit=${run.exitCode} signal=${run.signalCode ?? "none"} ` +
        `stdout.len=${stdout.length} stderr.len=${stderr.length}`;

      // A BROKEN floor makes Bun/Node SIGABRT at init (a missing root-dir read,
      // docs/SANDBOX-BASELINE-MINIMAL.md §(a)) — a near-instant zero-output
      // crash. A BOOTED claude instead reaches the network layer; with the
      // kernel denying egress and no proxy, this claude version hangs silently
      // retrying and is killed at the timeout (exit 143 — the baseline's
      // documented "fully offline" fail-closed proof, and identical to its
      // UNSANDBOXED offline behavior). The two are distinguished by SIGABRT and
      // by whether claude ran long enough to have booted and reached the
      // network. bootReachedMs is far above a crash (~1s) and comfortably below
      // the booted-then-hung run (it hangs to the 30s run timeout).
      const bootReachedMs = 15000;
      const booted = combined.length > 0 || elapsed >= bootReachedMs;
      if (sigabrt || !booted) {
        throw new Error(
          `LIVE claude boot FAILED under the floor ` +
          `(${sigabrt ? "SIGABRT — a read path is missing" : "fast silent death — claude did not reach boot"}): ${outcome}\n` +
          `--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n` +
          `profile: ${profilePath}\n-D args: ${defArgs.join(" ")}\n--- profile ---\n${profile}`,
        );
      }

      expect(sigabrt).toBe(false);
      expect(booted).toBe(true);
      console.log(
        `LIVE claude boot: BOOTED under the floor (no SIGABRT; ran ${elapsed}ms then blocked on the ` +
        `kernel-denied network — the baseline exit-143 fail-closed proof). ${outcome}\n` +
        `stdout(first 300): ${stdout.slice(0, 300).replace(/\s+/g, " ").trim() || "(empty)"}\n` +
        `stderr(first 300): ${stderr.slice(0, 300).replace(/\s+/g, " ").trim() || "(empty)"}`,
      );
    } finally {
      await rm(createdRoot, { recursive: true, force: true });
    }
  }, 60000);
});

describe("resolver input contract", () => {
  test("each entry point rejects relative input with an error naming itself", () => {
    const table = sandboxPathAccessTable(EMPTY_PATHS, PARAMS);
    expect(() => resolvePathAccess("relative/path", "read", table))
      .toThrow("resolvePathAccess requires an absolute path");
    const prepared = prepareAccessTable(table);
    expect(() => resolvePreparedAccess(prepared, "relative/path", "read"))
      .toThrow("resolvePreparedAccess requires an absolute path");
  });

  test("the target is canonicalized so /tmp and /private/tmp resolve identically", () => {
    // The write root is canonical (/private/tmp/…). A Phase B caller passing the
    // /tmp spelling must resolve the same, not silently deny — the resolver
    // canonicalizes the input the same way the table entries were canonicalized.
    const table = sandboxPathAccessTable(paths({ allowWrite: ["/private/tmp/canon-agree"] }), PARAMS);
    for (const op of ["read", "write"] as const) {
      const viaTmp = resolvePathAccess("/tmp/canon-agree/file", op, table);
      const viaPrivate = resolvePathAccess("/private/tmp/canon-agree/file", op, table);
      expect(viaTmp).toBe("allow");
      expect(viaTmp).toBe(viaPrivate);
    }
  });
});

describe("sandbox config resolution (default enabled)", () => {
  test("an omitted sandbox block still resolves to an ENABLED sandbox", () => {
    expect(resolveSandboxConfig({})).toEqual({
      enabled: true,
      rawAllow: [],
      domains: [],
    });
  });

  test("explicit false disables sandboxing without changing lists or source", () => {
    const source: SandboxConfig = { enabled: false, rawAllow: ["(allow process*)"], domains: ["example.com"] };
    const resolved = resolveSandboxConfig({ sandbox: source });
    expect(resolved).toEqual(source);
    expect(resolved).not.toBe(source);
    expect(source.enabled).toBe(false);
  });

  test("an omitted enabled value defaults true while preserving lists", () => {
    expect(resolveSandboxConfig({ sandbox: { rawAllow: [], domains: ["example.com"] } }))
      .toEqual({ enabled: true, rawAllow: [], domains: ["example.com"] });
  });

  test("an explicit enabled:true resolves enabled with its lists carried through", () => {
    const explicit = config({ domains: ["example.com"] });
    expect(resolveSandboxConfig({ sandbox: explicit })).toEqual({
      enabled: true,
      rawAllow: [],
      domains: ["example.com"],
    });
  });

  test("returns fresh lists rather than aliasing resolved inputs", () => {
    const explicit = config({ domains: ["original.example"] });
    const resolved = resolveSandboxConfig({ sandbox: explicit });
    resolved.domains.push("new.example");
    expect(explicit.domains).toEqual(["original.example"]);
  });

  test("paths resolve independently and return fresh lists", () => {
    const explicit = paths({ allowRead: ["/original"] });
    const resolved = resolvePathsConfig(explicit);
    resolved.allowRead.push("/new");
    expect(explicit.allowRead).toEqual(["/original"]);
  });
});

describe("paths normalization", () => {
  test("canonical exact duplicates in allowRead and allowWrite collapse to allowWrite", () => {
    const original = paths({
      allowRead: ["/tmp/shared", "/tmp/read-only"],
      allowWrite: ["/private/tmp/shared"],
    });
    expect(normalizePathsConfig(original, "/Users/tester")).toEqual({
      allowRead: ["/tmp/read-only"],
      allowWrite: ["/private/tmp/shared"],
      deny: [],
    });
    expect(original.allowRead).toEqual(["/tmp/shared", "/tmp/read-only"]);
  });

  test("the same glob in both lists is a write-wins exact tie", () => {
    expect(normalizePathsConfig(paths({
      allowRead: ["~/shared/*.txt"],
      allowWrite: ["~/shared/*.txt"],
    }), "/Users/tester").allowRead).toEqual([]);
  });

  test.each([
    ["/tmp/shared/*.md", "/private/tmp/shared/*.md"],
    ["~/shared/*.md", "/Users/tester/shared/*.md"],
  ])("canonical glob spellings collapse from allowRead into allowWrite", (readEntry, writeEntry) => {
    expect(normalizePathsConfig(paths({
      allowRead: [readEntry],
      allowWrite: [writeEntry],
    }), "/Users/tester")).toEqual({
      allowRead: [],
      allowWrite: [writeEntry],
      deny: [],
    });
  });
});

describe("sandbox path canonicalization", () => {
  test("canonicalizes /tmp to /private/tmp", () => {
    expect(canonicalizeSandboxPath("/tmp/itsybitsy-x")).toBe("/private/tmp/itsybitsy-x");
    expect(compileSandboxPath("/tmp/itsybitsy-x")).toBe(
      '(subpath "/private/tmp/itsybitsy-x")',
    );
  });

  test("canonicalizes through the longest existing prefix for a missing directory", () => {
    const missing = `/tmp/itsybitsy-never-created-${crypto.randomUUID()}/child`;
    expect(canonicalizeSandboxPath(missing)).toBe(missing.replace("/tmp/", "/private/tmp/"));
  });
});

// The PreToolUse hooks run inside the agent's kernel sandbox, where realpathSync
// opens its argument (file-read-data) and every denied open is a kernel denial.
// canonicalizeSandboxPathWithin resolves symlinks with lstat/readlink only and
// calls realpathSync only where `mayRead` admits it.
describe("canonicalization without reading what the agent may not read", () => {
  async function fixture(): Promise<string> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ib-canon-within-")));
    await mkdir(join(root, "Real", "Sub"), { recursive: true });
    await writeFile(join(root, "Real", "File.txt"), "x");
    await writeFile(join(root, "Real", "Sub", "Deep.txt"), "x");
    await mkdir(join(root, "Outside"));
    await writeFile(join(root, "Outside", "F.txt"), "x");
    await symlink(join(root, "Real"), join(root, "abs-link"));
    await symlink("Real/../Real/Sub", join(root, "rel-link"));
    await symlink("abs-link", join(root, "chain-link"));
    await symlink(join(root, "missing", "x"), join(root, "dangling"));
    await symlink("loop-b", join(root, "loop-a"));
    await symlink("loop-a", join(root, "loop-b"));
    await symlink(join(root, "Real", "File.txt"), join(root, "file-link"));
    await symlink("File.txt/", join(root, "Real", "file-slash-link"));
    await symlink("/tmp", join(root, "tmp-link"));
    return root;
  }

  const spellings = (root: string): string[] => [
    "/",
    root,
    join(root, "Real"),
    join(root, "Real", "File.txt"),
    join(root, "Real", "new", "deeper"),
    join(root, "Real", "File.txt", "x"),
    join(root, "abs-link", "File.txt"),
    join(root, "abs-link", "new"),
    join(root, "rel-link"),
    join(root, "rel-link", "x"),
    join(root, "chain-link", "Sub", "Deep.txt"),
    join(root, "dangling"),
    join(root, "dangling", "x"),
    join(root, "loop-a", "x"),
    join(root, "file-link"),
    join(root, "file-link", "x"),
    join(root, "Real", "file-slash-link"),
    join(root, "tmp-link", "itsybitsy-within-x"),
    "/tmp/itsybitsy-within-x/y",
  ];

  test("reading every prefix gives exactly canonicalizeSandboxPath", async () => {
    const root = await fixture();
    try {
      for (const path of spellings(root)) {
        expect(canonicalizeSandboxPathWithin(path, () => true), path).toBe(canonicalizeSandboxPath(path));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reading no prefix still resolves symlinks and the existing prefix the same way", async () => {
    const root = await fixture();
    try {
      for (const path of spellings(root)) {
        expect(canonicalizeSandboxPathWithin(path, () => false), path).toBe(canonicalizeSandboxPath(path));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("mayRead is asked about symlink-resolved prefixes, longest first", async () => {
    const root = await fixture();
    try {
      const asked: string[] = [];
      canonicalizeSandboxPathWithin(join(root, "chain-link", "File.txt", "missing"), (path) => {
        asked.push(path);
        return false;
      });
      expect(asked.slice(0, 3)).toEqual([join(root, "Real", "File.txt"), join(root, "Real"), root]);
      expect(asked).not.toContain("/");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // realpath corrects the admitted prefix; a listing of it corrects the first
  // component below (and so on, one per pass, while the prefix stays admitted).
  test("letter case is corrected only where mayRead admits a prefix", async () => {
    const root = await fixture();
    try {
      const miscased = join(root, "real", "FILE.TXT");
      if (!existsSync(miscased)) return; // case-sensitive volume: nothing to correct
      expect(canonicalizeSandboxPathWithin(miscased, () => true)).toBe(join(root, "Real", "File.txt"));
      expect(canonicalizeSandboxPathWithin(miscased, () => false)).toBe(miscased);
      expect(canonicalizeSandboxPathWithin(miscased, (path) => path === root)).toBe(join(root, "Real", "FILE.TXT"));
      expect(canonicalizeSandboxPathWithin(miscased, (path) => path === join(root, "real"))).toBe(
        join(root, "Real", "File.txt"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("canonicalizeAccessPath opens only where the table may allow a read (kernelSandboxed)", async () => {
    const root = await fixture();
    try {
      const table: PathAccessTable = {
        allowRead: [join(root, "Real")],
        allowWrite: [],
        deny: [join(root, "Real", "Sub")],
        runtimeRoots: [],
        runtimeDenyRoots: [],
      };
      const opening = prepareAccessTable(table);
      const inSandbox = { ...prepareAccessTable(table), kernelSandboxed: true };
      // Correctly spelled: the same canonical path as canonicalizeSandboxPath.
      for (const path of spellings(root)) {
        expect(canonicalizeAccessPath(inSandbox, path), path).toBe(canonicalizeSandboxPath(path));
      }
      expect(resolvePreparedAccess(inSandbox, join(root, "abs-link", "File.txt"), "read")).toBe("allow");
      expect(resolvePreparedAccess(inSandbox, join(root, "rel-link", "Deep.txt"), "read")).toBe("deny");
      expect(resolvePreparedAccess(inSandbox, join(root, "Outside", "F.txt"), "read")).toBe("deny");

      const miscasedAllowed = join(root, "real", "file.txt");
      if (!existsSync(miscasedAllowed)) return; // case-sensitive volume
      // Without the flag it IS canonicalizeSandboxPath, on a spelling where the
      // two canonicalizers differ (the flagged one does not open under the deny).
      const underDeny = join(root, "Real", "Sub", "DEEP.TXT");
      expect(canonicalizeAccessPath(opening, underDeny)).toBe(canonicalizeSandboxPath(underDeny));
      expect(canonicalizeAccessPath(opening, underDeny)).toBe(join(root, "Real", "Sub", "Deep.txt"));
      expect(canonicalizeAccessPath(inSandbox, underDeny)).toBe(underDeny);
      // An allow entry matches regardless of case, so realpath corrects it.
      expect(canonicalizeAccessPath(inSandbox, miscasedAllowed)).toBe(join(root, "Real", "File.txt"));
      // A miscased spelling of the deny entry is still read and corrected, so
      // the deny still matches.
      expect(canonicalizeAccessPath(inSandbox, join(root, "Real", "sub", "deep.txt"))).toBe(
        join(root, "Real", "Sub", "Deep.txt"),
      );
      // Under the deny entry as spelled, and outside every allow entry, nothing
      // is opened: the spelled case stays, and the decision is deny either way.
      expect(canonicalizeAccessPath(inSandbox, join(root, "Real", "Sub", "DEEP.TXT"))).toBe(
        join(root, "Real", "Sub", "DEEP.TXT"),
      );
      expect(canonicalizeAccessPath(inSandbox, join(root, "outside", "f.txt"))).toBe(join(root, "outside", "f.txt"));
      for (const path of [
        miscasedAllowed, join(root, "Real", "sub", "deep.txt"), join(root, "Real", "Sub", "DEEP.TXT"),
        join(root, "outside", "f.txt"),
      ]) {
        expect(resolvePreparedAccess(inSandbox, path, "read"), path).toBe(resolvePreparedAccess(opening, path, "read"));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Review round 1: an allow entry deeper than the existing prefix (a glob, or
  // a new leaf) must still get the case corrected, or a deny entry (on-disk
  // case) misses the typed spelling.
  test("kernelSandboxed decisions on miscased spellings equal the opening canonicalizer's", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ib-canon-case-")));
    try {
      for (const dir of ["Data/Secret", "Secret/build", "proj/build", "other"]) {
        await mkdir(join(root, dir), { recursive: true });
      }
      for (const file of [
        "Data/file.txt", "Data/Secret/old.log", "Secret/old.log", "Secret/build/x", "proj/build/x", "other/old.log",
      ]) await writeFile(join(root, file), "x");
      if (!existsSync(join(root, "DATA"))) return; // case-sensitive volume: no case to correct

      const tables = [
        { name: "plain", allowWrite: [join(root, "Data")], deny: [join(root, "Data", "Secret")] },
        { name: "glob", allowWrite: [`${root}/**/*.log`], deny: [join(root, "Secret")] },
        { name: "**/ glob", allowWrite: ["**/build/**"], deny: [join(root, "Secret")] },
      ];
      const spellings = [
        // existing leaves
        "DATA/FILE.TXT", "data/secret/OLD.LOG", "DATA/Secret/old.log", "SECRET/OLD.LOG", "secret/build/X",
        "PROJ/BUILD/x", "OTHER/OLD.LOG",
        // new leaves
        "DATA/new.txt", "data/SECRET/new.log", "SECRET/new.log", "secret/BUILD/new", "proj/BUILD/new",
        "OTHER/new.log", "Other/NEW.LOG",
      ];
      let denied = 0;
      for (const { name, allowWrite, deny } of tables) {
        const table: PathAccessTable = { allowRead: [], allowWrite, deny, runtimeRoots: [], runtimeDenyRoots: [] };
        const opening = prepareAccessTable(table);
        const inSandbox = { ...prepareAccessTable(table), kernelSandboxed: true };
        for (const spelling of spellings) {
          for (const op of ["read", "write"] as const) {
            const expected = resolvePreparedAccess(opening, join(root, spelling), op);
            if (expected === "deny") denied += 1;
            expect(resolvePreparedAccess(inSandbox, join(root, spelling), op), `${name} ${op} ${spelling}`)
              .toBe(expected);
          }
        }
      }
      // The reviewer's probe: allowWrite <root>/**/*.log, deny <root>/Secret.
      const probe = { allowRead: [], allowWrite: [`${root}/**/*.log`], deny: [join(root, "Secret")], runtimeRoots: [], runtimeDenyRoots: [] };
      expect(resolvePreparedAccess({ ...prepareAccessTable(probe), kernelSandboxed: true }, join(root, "SECRET", "new.log"), "write"))
        .toBe("deny");
      expect(denied).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Review round 3: a deny entry that matches only the directory as typed (an
  // end-anchored glob, or a plain entry in another case) refused the prefix,
  // and its component kept the typed case. A listing of the admitted parent now
  // gives it the on-disk spelling.
  test.each([
    { name: "b", allowRead: () => [], allowWrite: () => ["**/*.ts"], deny: (r: string) => ["**/WORK", join(r, "work")],
      paths: ["WORK/new.ts", "WORK/old.ts"], newLeafWrite: "deny" },
    { name: "c", allowRead: () => [], allowWrite: (r: string) => [join(r, "proj")],
      deny: (r: string) => ["**/src", join(r, "proj", "Src")], paths: ["proj/src/new.ts", "proj/src/old.ts"],
      newLeafWrite: "deny" },
    { name: "d", allowRead: (r: string) => [join(r, "proj", "Docs")], allowWrite: (r: string) => [join(r, "proj")],
      deny: () => ["**/docs"], paths: ["proj/docs/new.md", "proj/docs/old.md"], newLeafWrite: "deny" },
    // The reverse: typed exactly like the deny entry, on disk `.TEST-SECRET`, which the
    // deny does not match: allowed, as with the opening canonicalizer.
    { name: "e (reverse)", allowRead: () => [], allowWrite: (r: string) => [join(r, "cfg")], deny: () => ["**/.test-secret"],
      paths: ["cfg/.test-secret"], newLeafWrite: "allow" },
  ])("kernelSandboxed: a component refused by a typed-case deny gets its on-disk case ($name)", async (c) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ib-canon-refused-")));
    try {
      for (const dir of ["work", "proj/Src", "proj/Docs", "cfg"]) await mkdir(join(root, dir), { recursive: true });
      for (const file of ["work/old.ts", "proj/Src/old.ts", "proj/Docs/old.md", "cfg/.TEST-SECRET"]) {
        await writeFile(join(root, file), "x");
      }
      if (!existsSync(join(root, "WORK"))) return; // case-sensitive volume: no case to correct
      const table: PathAccessTable = {
        allowRead: c.allowRead(root), allowWrite: c.allowWrite(root), deny: c.deny(root),
        runtimeRoots: [], runtimeDenyRoots: [],
      };
      const opening = prepareAccessTable(table);
      const inSandbox = { ...prepareAccessTable(table), kernelSandboxed: true };
      expect(resolvePreparedAccess(inSandbox, join(root, c.paths[0]!), "write"), `write ${c.paths[0]}`)
        .toBe(c.newLeafWrite);
      for (const path of c.paths) {
        for (const op of ["read", "write"] as const) {
          expect(resolvePreparedAccess(inSandbox, join(root, path), op), `${op} ${path}`)
            .toBe(resolvePreparedAccess(opening, join(root, path), op));
        }
        expect(canonicalizeAccessPath(inSandbox, join(root, path)), path).toBe(canonicalizeSandboxPath(join(root, path)));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Review round 4: the refused component's on-disk name is found by identity
  // (APFS also folds ſ to s, which toLowerCase does not), and with no single
  // entry the canonicalization throws instead of keeping the typed name.
  test("kernelSandboxed: a refused component's on-disk name is found by identity, or it throws", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ib-canon-identity-")));
    try {
      await mkdir(join(root, "work", "repos"), { recursive: true });
      const table: PathAccessTable = {
        allowRead: [], allowWrite: ["**/*.ts"], deny: [`${root}/work/*`], runtimeRoots: [], runtimeDenyRoots: [],
      };
      const inSandbox = { ...prepareAccessTable(table), kernelSandboxed: true };
      const folded = join(root, "work", "repoſ", "new.ts");
      if (existsSync(join(root, "work", "repoſ"))) {
        expect(canonicalizeAccessPath(inSandbox, folded)).toBe(join(root, "work", "repos", "new.ts"));
      }
      const spy = spyOn(fs, "readdirSync").mockImplementation((() => []) as unknown as typeof fs.readdirSync);
      try {
        expect(() => canonicalizeAccessPath(inSandbox, join(root, "work", "repos", "new.ts")))
          .toThrow("No single on-disk name");
      } finally {
        spy.mockRestore();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // At most one pass per component: a deep chain where every level needs its
  // own pass still settles (the old fixed bound of 64 returned a partly
  // corrected path), and names that never settle throw.
  test("kernelSandboxed: a 70-level chain settles; unsettled names throw", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ib-canon-deep-")));
    try {
      const levels = Array.from({ length: 70 }, () => "d");
      await mkdir(join(root, ...levels), { recursive: true });
      if (!existsSync(join(root, "D"))) return; // case-sensitive volume
      const table: PathAccessTable = {
        allowRead: [], allowWrite: ["**/*.ts"], deny: ["**/D"], runtimeRoots: [], runtimeDenyRoots: [],
      };
      const inSandbox = { ...prepareAccessTable(table), kernelSandboxed: true };
      const typed = join(root, ...levels.map(() => "D"), "new.ts");
      expect(canonicalizeAccessPath(inSandbox, typed)).toBe(join(root, ...levels, "new.ts"));

      // A listing that never returns a stable spelling (and a deny on both
      // spellings, so the component stays refused): fail closed.
      const bothRefused = {
        ...prepareAccessTable({ ...table, deny: ["**/D", "**/d"] }),
        kernelSandboxed: true,
      };
      let flip = false;
      const spy = spyOn(fs, "readdirSync").mockImplementation((() => {
        flip = !flip;
        return [flip ? "d" : "D"];
      }) as unknown as typeof fs.readdirSync);
      try {
        expect(() => canonicalizeAccessPath(bothRefused, join(root, "D", "new.ts"))).toThrow("did not settle");
      } finally {
        spy.mockRestore();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("storedPathAccessTable on the stored canonical forms equals sandboxPathAccessTable", async () => {
    const created = await mkdtemp(join(tmpdir(), "ib-stored-table-"));
    try {
      // tmpdir() is /var/folders/… (not canonical), like an uncanonicalized root.
      const home = join(created, "home");
      const agentDir = join(created, "repo", ".itsybitsy", "agents", "a1");
      await mkdir(join(agentDir, "repo"), { recursive: true });
      await mkdir(join(home, ".ssh"), { recursive: true });
      await mkdir(join(created, "repo", ".git"), { recursive: true });
      const authored: PathsConfig = {
        allowRead: ["~/.claude", "/tmp/itsybitsy-stored-ro", "/usr"],
        allowWrite: ["~/.claude/projects/*/memory/**", "/private/tmp"],
        deny: ["~/.ssh", "~/.aws", "**/.env", "~/.itsybitsy/sealed"],
      };
      for (const canSpawnChildren of [false, true]) {
        const params: SandboxProfileParams = {
          AGENTDIR: agentDir,
          WORKTREE: join(agentDir, "repo"),
          GITDIR: join(created, "repo", ".git"),
          REPOAGENTS: join(created, "repo", ".itsybitsy", "agents"),
          PARENTCLAUDE: join(created, "repo", ".claude"),
          REPOID: join(created, "repo", ".itsybitsy", "repo-id"),
          TMUXSOCK: "/tmp/tmux-stored-table-test",
          canSpawnChildren,
          PROJECTDIR: join(home, ".claude", "projects", "x"),
          SCRATCHPAD: "/tmp/claude-stored-table-test/x",
          HOME: home,
        };
        const stored = canonicalizePathsConfig(authored, home);
        expect(storedPathAccessTable(stored, params)).toEqual(sandboxPathAccessTable(authored, params));
      }
    } finally {
      await rm(created, { recursive: true, force: true });
    }
  });

  test("storedPathAccessTable uses entries as stored and rejects a non-canonical one", async () => {
    const created = await realpath(await mkdtemp(join(tmpdir(), "ib-stored-verbatim-")));
    try {
      await mkdir(join(created, "target"));
      await symlink(join(created, "target"), join(created, "link"));
      const params: SandboxProfileParams = {
        AGENTDIR: join(created, "agent"),
        WORKTREE: join(created, "agent", "repo"),
        GITDIR: join(created, ".git"),
        REPOAGENTS: join(created, "agents"),
        PARENTCLAUDE: join(created, ".claude"),
        TMUXSOCK: join(created, "tmux"),
        canSpawnChildren: false,
        HOME: created,
      };
      // A stored entry is never re-resolved (it is what the profile was built
      // from), so a symlink that appears at it later does not move it.
      const stored = prepareAccessTable(storedPathAccessTable(
        { allowRead: [join(created, "link")], allowWrite: [], deny: [] },
        params,
      ));
      expect(resolvePreparedAccess(stored, join(created, "target", "f"), "read")).toBe("deny");
      expect(resolvePathAccess(
        join(created, "target", "f"),
        "read",
        sandboxPathAccessTable({ allowRead: [join(created, "link")], allowWrite: [], deny: [] }, params),
      )).toBe("allow");
      // A home-relative entry is authored, not stored: fail closed.
      expect(() => prepareAccessTable(storedPathAccessTable(
        { allowRead: ["~/x"], allowWrite: [], deny: [] },
        params,
      ))).toThrow();
    } finally {
      await rm(created, { recursive: true, force: true });
    }
  });
});

describe("system-info in the _all floor", () => {
  // git, codex and df query free disk space many times a minute; denied, each
  // query is a `system-info vfs.disk-space` kernel denial.
  test("allows the free-disk-space query and no other system-info", async () => {
    const floor = parseAgentTypeFile(
      await Bun.file(join(import.meta.dir, "../docs/agent-types/_all.md")).text(),
    ).frontmatter.sandbox as SandboxConfig;
    const systemInfo = floor.rawAllow.filter((rule) => /system-info/.test(rule));
    expect(systemInfo).toEqual(['(allow system-info (info-type "vfs.disk-space"))']);
    const profile = generateProfile(floor, resolvePathsConfig(), PARAMS);
    expect(profile).toContain('\n(allow system-info (info-type "vfs.disk-space"))\n');
  });
});

describe("sandbox frontmatter validation", () => {
  test("accepts the complete flat schema (rawAllow + domains, no enabled)", () => {
    expect(validateSandboxFrontmatter({ rawAllow: [], domains: [] })).toEqual({
      errors: [],
      warnings: [],
    });
  });

  test.each([null, "str", 42, ["list"]])(
    "invalid sandbox shapes are rejected (%p)",
    (value) => {
      expect(validateSandboxFrontmatter(value).errors).toEqual([
        "sandbox must be a boolean or an object with enabled, rawAllow and domains fields",
      ]);
    },
  );

  test.each([true, false])("accepts boolean shorthand and enabled field %s", (enabled) => {
    expect(validateSandboxFrontmatter(enabled).errors).toEqual([]);
    expect(validateSandboxFrontmatter({ enabled }).errors).toEqual([]);
  });

  test.each(["false", "true  # note", 0, null])("rejects non-boolean enabled %p", (enabled) => {
    expect(validateSandboxFrontmatter({ enabled }).errors).toEqual(["sandbox.enabled must be a boolean"]);
  });

  test("reports invalid enablement alongside list errors", () => {
    const result = validateSandboxFrontmatter({ enabled: "false", domains: "not-a-list" });
    expect(result.errors).toContain("sandbox.enabled must be a boolean");
    expect(result.errors).toContain("sandbox.domains must be a list");
  });

  test.each(["rawAllow", "domains"] as const)(
    "rejects non-array %s",
    (key) => {
      const result = validateSandboxFrontmatter({ [key]: "not-a-list" });
      expect(result.errors).toContain(`sandbox.${key} must be a list`);
    },
  );

  test.each(["allowRead", "allowWrite", "deny"])(
    "rejects legacy sandbox.%s with paths migration guidance",
    (key) => {
      const result = validateSandboxFrontmatter({ [key]: ["/tmp"] });
      expect(result.errors).toContain(`sandbox.${key} has moved; move it to paths.${key}`);
    },
  );

  test("rejects non-string list entries", () => {
    const result = validateSandboxFrontmatter({ domains: ["example.com", 42] });
    expect(result.errors).toContain("sandbox.domains[1] must be a string, got number");
  });

  test("rejects unknown keys", () => {
    const result = validateSandboxFrontmatter({ filesystem: {} });
    expect(result.errors).toContain('sandbox contains unknown key "filesystem"');
  });

  test("rejects malformed and multiple raw s-expressions", () => {
    expect(validateSandboxFrontmatter({ rawAllow: ["allow process*"] }).errors[0])
      .toContain("balanced parenthesized s-expression");
    expect(validateSandboxFrontmatter({ rawAllow: ["(allow process*) (allow default)"] }).errors[0])
      .toContain("balanced parenthesized s-expression");
  });

  test("balanced-expression parser ignores parentheses and escaped quotes in strings", () => {
    expect(isBalancedSandboxExpression('(allow network-outbound (remote ip "localhost:(*)"))')).toBe(true);
    expect(isBalancedSandboxExpression('(allow network-outbound (remote ip "x\\\"(y)"))')).toBe(true);
  });

  test.each(["(allow default)", "(allow file-read*)", "(allow file-write*)"])(
    "warns rather than rejects catch-all rawAllow %s",
    (entry) => {
      const result = validateSandboxFrontmatter({ rawAllow: [entry] });
      expect(result.errors).toEqual([]);
      expect(result.warnings[0]).toContain("catch-all rule");
      expect(result.warnings[0]).toContain(entry);
    },
  );
});

describe("paths frontmatter validation", () => {
  test("accepts all three lists and an empty object", () => {
    expect(validatePathsFrontmatter(EMPTY_PATHS).errors).toEqual([]);
    expect(validatePathsFrontmatter({}).errors).toEqual([]);
  });

  test.each(["allowRead", "allowWrite", "deny"] as const)(
    "rejects non-list and non-string paths.%s values",
    (key) => {
      expect(validatePathsFrontmatter({ [key]: "bad" }).errors)
        .toContain(`paths.${key} must be a list`);
      expect(validatePathsFrontmatter({ [key]: [42] }).errors)
        .toContain(`paths.${key}[0] must be a string, got number`);
    },
  );

  test("rejects unknown keys and every invalid path grammar form", () => {
    expect(validatePathsFrontmatter({ extra: [] }).errors)
      .toContain('paths contains unknown key "extra"');
    for (const entry of ["bare", "relative/*", "/tmp/nul\0path"]) {
      expect(validatePathsFrontmatter({ allowRead: [entry] }).errors.length).toBeGreaterThan(0);
    }
  });

  test("rejects different cross-list globs with the same literal prefix", () => {
    const result = validatePathsFrontmatter({
      allowRead: ["~/Documents/**/*.pdf"],
      allowWrite: ["~/Documents/**/*.txt"],
    }, "/Users/tester");
    expect(result.errors).toContain(
      'paths.allowRead entry "~/Documents/**/*.pdf" and paths.allowWrite entry "~/Documents/**/*.txt" are different globs with the same literal prefix "/Users/tester/Documents/"',
    );
  });

  test("rejects home and absolute globs that share a canonical prefix", () => {
    const result = validatePathsFrontmatter({
      allowRead: ["~/Documents/*.md"],
      allowWrite: ["/Users/tester/Documents/*.txt"],
    }, "/Users/tester");
    expect(result.errors).toContain(
      'paths.allowRead entry "~/Documents/*.md" and paths.allowWrite entry "/Users/tester/Documents/*.txt" are different globs with the same literal prefix "/Users/tester/Documents/"',
    );
  });

  test("rejects /tmp and /private/tmp globs that share a canonical prefix", () => {
    const result = validatePathsFrontmatter({
      allowRead: ["/tmp/itsybitsy/*.md"],
      allowWrite: ["/private/tmp/itsybitsy/*.txt"],
    });
    expect(result.errors).toContain(
      'paths.allowRead entry "/tmp/itsybitsy/*.md" and paths.allowWrite entry "/private/tmp/itsybitsy/*.txt" are different globs with the same literal prefix "/private/tmp/itsybitsy/"',
    );
  });

  test("allows the same glob in both lists", () => {
    expect(validatePathsFrontmatter({
      allowRead: ["~/Documents/**/*.pdf"],
      allowWrite: ["~/Documents/**/*.pdf"],
    }).errors).toEqual([]);
  });

  test("allows /tmp and /private/tmp spellings of the same canonical glob tie", () => {
    expect(validatePathsFrontmatter({
      allowRead: ["/tmp/itsybitsy/*.md"],
      allowWrite: ["/private/tmp/itsybitsy/*.md"],
    }).errors).toEqual([]);
  });

  test("allows home and absolute spellings of the same canonical glob tie", () => {
    expect(validatePathsFrontmatter({
      allowRead: ["~/Documents/*.md"],
      allowWrite: ["/Users/tester/Documents/*.md"],
    }, "/Users/tester").errors).toEqual([]);
  });

  test("rejects relative entries without the allowRelative option", () => {
    for (const entry of ["./x", "../fumble", "../../fumble/**/*.md"]) {
      expect(validatePathsFrontmatter({ allowRead: [entry] }).errors.length)
        .toBeGreaterThan(0);
    }
  });

  test("accepts relative entries only with allowRelative", () => {
    for (const entry of ["./x", "../fumble", "../../fumble/**/*.md"]) {
      expect(
        validatePathsFrontmatter({ allowRead: [entry] }, "/Users/tester", {
          allowRelative: true,
        }).errors,
      ).toEqual([]);
    }
  });

  test("still rejects bare names even with allowRelative", () => {
    expect(
      validatePathsFrontmatter({ allowRead: ["bare-name"] }, "/Users/tester", {
        allowRelative: true,
      }).errors.length,
    ).toBeGreaterThan(0);
  });

  test("rejects cross-list RELATIVE globs sharing a literal prefix under allowRelative", () => {
    const result = validatePathsFrontmatter(
      { allowRead: ["../shared/**/*.pdf"], allowWrite: ["../shared/**/*.txt"] },
      "/Users/tester",
      { allowRelative: true },
    );
    expect(result.errors.some((e) => e.includes("same literal prefix"))).toBe(true);
  });

  test("accepts cross-list RELATIVE globs with different prefixes under allowRelative", () => {
    const result = validatePathsFrontmatter(
      { allowRead: ["../read-only/**/*.pdf"], allowWrite: ["../writable/**/*.txt"] },
      "/Users/tester",
      { allowRelative: true },
    );
    expect(result.errors).toEqual([]);
  });
});

describe("findRelativeEscapes", () => {
  const HOME = "/Users/tester";
  const ANCHOR = "/Users/tester/a/b/c"; // three segments below HOME
  const UP_TO_ROOT = "../".repeat(50); // over-climbs; path.resolve clamps at "/"

  test("flags a plain ../ climb to the filesystem root", () => {
    const result = findRelativeEscapes(paths({ allowRead: [UP_TO_ROOT] }), ANCHOR, HOME);
    expect(result.map((e) => e.entry)).toEqual([UP_TO_ROOT]);
    expect(result[0]!.resolved).toBe("/");
  });

  test("flags a glob ../ climb to the filesystem root", () => {
    const entry = `${UP_TO_ROOT}**`;
    const result = findRelativeEscapes(paths({ allowWrite: [entry] }), ANCHOR, HOME);
    expect(result.map((e) => e.entry)).toEqual([entry]);
    expect(result[0]!.resolved).toBe("/");
  });

  test("flags a plain ../ climb to the home directory", () => {
    const result = findRelativeEscapes(paths({ allowRead: ["../../.."] }), ANCHOR, HOME);
    expect(result.map((e) => e.entry)).toEqual(["../../.."]);
    expect(result[0]!.resolved).toBe(canonicalizeSandboxPath(HOME));
  });

  test("flags a glob ../ climb to the home directory (deny list is inspected too)", () => {
    const result = findRelativeEscapes(paths({ deny: ["../../../**"] }), ANCHOR, HOME);
    expect(result.map((e) => e.entry)).toEqual(["../../../**"]);
    expect(result[0]!.resolved).toBe(canonicalizeSandboxPath(HOME));
  });

  test("does not flag explicit / or ~, nor a bounded relative entry", () => {
    expect(findRelativeEscapes(paths({ allowRead: ["/", "~", "~/x"] }), ANCHOR, HOME)).toEqual([]);
    expect(
      findRelativeEscapes(paths({ allowRead: ["../sibling"], allowWrite: ["./vendor"] }), ANCHOR, HOME),
    ).toEqual([]);
  });
});

describe("anchorRelativePaths", () => {
  const ANCHOR = "/Users/tester/Developer/repo";

  test("anchors ../ at the sibling of the repo root", () => {
    expect(anchorRelativePaths(paths({ allowRead: ["../fumble"] }), ANCHOR)).toEqual(
      paths({ allowRead: ["/Users/tester/Developer/fumble"] }),
    );
  });

  test("anchors ./ inside the repo root", () => {
    expect(anchorRelativePaths(paths({ allowWrite: ["./build"] }), ANCHOR)).toEqual(
      paths({ allowWrite: ["/Users/tester/Developer/repo/build"] }),
    );
  });

  test("anchors the literal prefix of a relative glob and re-appends the suffix", () => {
    expect(
      anchorRelativePaths(paths({ deny: ["../../fumble/**/*.md"] }), ANCHOR),
    ).toEqual(paths({ deny: ["/Users/tester/fumble/**/*.md"] }));
  });

  test("anchors a glob fused onto a relative name without inventing a separator", () => {
    expect(anchorRelativePaths(paths({ allowRead: ["../fumble*.md"] }), ANCHOR)).toEqual(
      paths({ allowRead: ["/Users/tester/Developer/fumble*.md"] }),
    );
  });

  test("leaves absolute, home, and non-relative glob entries untouched", () => {
    const input = paths({
      allowRead: ["/usr", "~/.claude", "**/.env"],
      allowWrite: ["/private/tmp"],
      deny: ["~/secrets/*"],
    });
    expect(anchorRelativePaths(input, ANCHOR)).toEqual(input);
  });
});

test("an old broad type and raw grants cannot reopen the peer handoff for writes", () => {
  const broad = "(allow file-write*)";
  const profile = generateProfile(config({ rawAllow: [broad] }), paths({ allowWrite: ["/"] }), PARAMS);
  for (const dir of [peerOutboxDir(PARAMS.HOME), peerDir(PARAMS.HOME)]) {
    const deny = tagged(`(deny file-write* (subpath "${canonicalizeSandboxPath(dir)}"))`);
    expect(profile.indexOf(deny)).toBeGreaterThan(profile.indexOf(broad));
  }
});

test("a broad unix-socket grant cannot reopen the ib peer attach socket", () => {
  const broad = "(allow network-outbound (remote unix-socket))";
  const profile = generateProfile(config({ rawAllow: [broad] }), paths({}), PARAMS);
  const deny = tagged(`(deny network-outbound (remote unix-socket (subpath "${canonicalizeSandboxPath(peerDir(PARAMS.HOME))}")))`);
  expect(profile.indexOf(deny)).toBeGreaterThan(profile.indexOf(broad));
});
