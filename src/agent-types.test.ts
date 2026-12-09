import { test, expect, describe, beforeEach, afterEach, spyOn } from "bun:test";
import { parseAgentTypeFile, loadAgentType, listAgentTypes, ensureAgentTypesDir, initAgentTypes, checkAgentTypeFloors, agentTypeExists, validateAllAgentTypes, listSpawnableTypeNamesSync, metaCanSpawnChildren } from "./agent-types";
import { mkdtemp, rm, mkdir } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { interpolateTemplate } from "./hooks/session-start";
import { setUserHome, resetUserHome } from "./home";
import { canonicalizeSandboxPath } from "./sandbox";
import { runInertEntryPoint } from "./test-cli-runner";

test("parseAgentTypeFile: parses frontmatter and body", () => {
  const content = `---
name: test-type
description: "A test agent type"
canSpawnChildren: true
model: sonnet
---

# Test Instructions

This is the markdown body.
`;

  const { frontmatter, body } = parseAgentTypeFile(content);

  expect(frontmatter.name).toBe("test-type");
  expect(frontmatter.description).toBe("A test agent type");
  expect(frontmatter.canSpawnChildren).toBe(true);
  expect(frontmatter.model).toBe("sonnet");
  expect(body).toContain("# Test Instructions");
  expect(body).toContain("This is the markdown body.");
});

test("parseAgentTypeFile: handles missing frontmatter", () => {
  const content = "Just some content without frontmatter";
  const { frontmatter, body } = parseAgentTypeFile(content);

  expect(frontmatter).toEqual({});
  expect(body).toBe("Just some content without frontmatter");
});

test("parseAgentTypeFile: handles unclosed frontmatter", () => {
  const content = `---
name: incomplete
no closing delimiter`;

  const { frontmatter, body } = parseAgentTypeFile(content);

  expect(frontmatter).toEqual({});
  expect(body).toBe(content);
});

test("parseAgentTypeFile: parses boolean values", () => {
  const content = `---
name: test
canSpawnChildren: true
enabled: false
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  expect(frontmatter.canSpawnChildren).toBe(true);
  expect(frontmatter.enabled).toBe(false);
});

test("parseAgentTypeFile: parses nested permissions object", () => {
  const content = `---
name: researcher
permissions:
  allow: [Read, Grep, Glob]
  deny: [Write, Edit]
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  const perms = frontmatter.permissions as Record<string, unknown>;
  expect(perms).toBeDefined();
  expect(typeof perms).toBe("object");
  expect(Array.isArray(perms.allow)).toBe(true);
  expect(perms.allow).toEqual(["Read", "Grep", "Glob"]);
  expect(Array.isArray(perms.deny)).toBe(true);
  expect(perms.deny).toEqual(["Write", "Edit"]);
});

test("parseAgentTypeFile: parses multi-line YAML lists under nested objects", () => {
  const content = `---
name: researcher
permissions:
  allow:
    - Read
    - Grep
    - Glob
  deny:
    - Write
    - Edit
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  const perms = frontmatter.permissions as Record<string, unknown>;
  expect(perms).toBeDefined();
  expect(Array.isArray(perms.allow)).toBe(true);
  expect(perms.allow).toEqual(["Read", "Grep", "Glob"]);
  expect(Array.isArray(perms.deny)).toBe(true);
  expect(perms.deny).toEqual(["Write", "Edit"]);
});

test("parseAgentTypeFile: parses top-level multi-line YAML lists", () => {
  const content = `---
name: researcher
tools:
  - Read
  - Grep
  - Glob
model: sonnet
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  expect(frontmatter.name).toBe("researcher");
  expect(Array.isArray(frontmatter.tools)).toBe(true);
  expect(frontmatter.tools).toEqual(["Read", "Grep", "Glob"]);
  expect(frontmatter.model).toBe("sonnet");
});

test("parseAgentTypeFile: parses simple array format", () => {
  const content = `---
tools: [Tool1, Tool2, Tool3]
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  expect(Array.isArray(frontmatter.tools)).toBe(true);
  expect((frontmatter.tools as string[]).length).toBe(3);
  expect((frontmatter.tools as string[]).includes("Tool1")).toBe(true);
});

test("parseAgentTypeFile: handles empty string values correctly", () => {
  const content = `---
name: test
description:
model:
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  // Empty values should parse as empty strings, not become 0 or objects
  expect(frontmatter.name).toBe("test");
  expect(frontmatter.description).toBe("");
  expect(frontmatter.model).toBe("");
});

test("parseAgentTypeFile: handles empty inline array", () => {
  const content = `---
tools: []
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  expect(Array.isArray(frontmatter.tools)).toBe(true);
  expect((frontmatter.tools as string[]).length).toBe(0);
});

test("parseAgentTypeFile: handles quoted string values", () => {
  const content = `---
name: "quoted name"
description: 'single quoted'
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  expect(frontmatter.name).toBe("quoted name");
  expect(frontmatter.description).toBe("single quoted");
});

test("parseAgentTypeFile: handles numeric values", () => {
  const content = `---
maxTurns: 50
priority: 1.5
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  expect(frontmatter.maxTurns).toBe(50);
  expect(frontmatter.priority).toBe(1.5);
});

test("parseAgentTypeFile: skips comments", () => {
  const content = `---
name: test
# This is a comment
canSpawnChildren: true
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);

  expect(frontmatter.name).toBe("test");
  expect(frontmatter.canSpawnChildren).toBe(true);
  expect(Object.keys(frontmatter).length).toBe(2);
});

// These tests exercise the EMBEDDED default type files, so they run against a
// fresh temp home: the test preload does not redirect HOME, and without
// setUserHome() they read (and ensureAgentTypesDir() would populate) the
// developer's real ~/.itsybitsy/agent-types/.
describe("embedded default types (isolated home)", () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-embedded-types-"));
    setUserHome(tempHome);
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("loadAgentType: loads manager type from embedded file", async () => {
    await ensureAgentTypesDir();

    const type = await loadAgentType("manager");

    expect(type.name).toBe("manager");
    expect(type.description).toBe("Manages sub-agents and coordinates work");
    expect(type.canSpawnChildren).toBe(true);
  });

  test("loadAgentType: loads worker type from embedded file", async () => {
    await ensureAgentTypesDir();

    const type = await loadAgentType("worker");

    expect(type.name).toBe("worker");
    expect(type.description).toBe("Executes tasks assigned by a manager");
    expect(type.canSpawnChildren).toBe(false);
  });

  test("loadAgentType: loads repo-coordinator type from embedded file", async () => {
    await ensureAgentTypesDir();

    const type = await loadAgentType("repo-coordinator");

    expect(type.name).toBe("repo-coordinator");
    expect(type.canSpawnChildren).toBe(true);
    expect(type.permissions?.deny).toContain("Write");
  });

  test("loadAgentType: throws for unknown type", async () => {
    await ensureAgentTypesDir();

    let threw = false;
    let errorMsg = "";
    try {
      await loadAgentType("nonexistent-type-xyz");
    } catch (err) {
      threw = true;
      errorMsg = err instanceof Error ? err.message : String(err);
    }

    expect(threw).toBe(true);
    expect(errorMsg).toContain("Unknown agent type");
  });

  test("listAgentTypes: includes all built-in types", async () => {
    await ensureAgentTypesDir();
    const types = await listAgentTypes();

    const names = types.map((t) => t.name);

    expect(names).toContain("manager");
    expect(names).toContain("worker");
    expect(names).toContain("repo-coordinator");
    expect(names).toContain("system-coordinator");
  });

  test("listAgentTypes: returns array of AgentTypes", async () => {
    await ensureAgentTypesDir();
    const types = await listAgentTypes();

    expect(Array.isArray(types)).toBe(true);
    expect(types.length).toBeGreaterThanOrEqual(3);

    // Each type should have required fields
    for (const type of types) {
      expect(type.name).toBeDefined();
      expect(typeof type.name).toBe("string");
      expect(typeof type.canSpawnChildren).toBe("boolean");
    }
  });

  test("ensureAgentTypesDir: creates directory and populates files", async () => {
    // First call should create and populate
    await ensureAgentTypesDir();

    // All three built-in types should now exist
    const managerExists = await agentTypeExists("manager");
    const workerExists = await agentTypeExists("worker");
    const coordinatorExists = await agentTypeExists("repo-coordinator");

    expect(managerExists).toBe(true);
    expect(workerExists).toBe(true);
    expect(coordinatorExists).toBe(true);
  });

  test("ensureAgentTypesDir: does nothing when directory already exists", async () => {
    // First call populates the directory
    await ensureAgentTypesDir();

    // Second call should be idempotent and not fail
    await ensureAgentTypesDir();

    // Files should still exist
    const managerExists = await agentTypeExists("manager");
    expect(managerExists).toBe(true);
  });

  test("agentTypeExists: returns true for existing type files", async () => {
    // Ensure directory is populated
    await ensureAgentTypesDir();

    const managerExists = await agentTypeExists("manager");
    const workerExists = await agentTypeExists("worker");
    const coordinatorExists = await agentTypeExists("repo-coordinator");

    expect(managerExists).toBe(true);
    expect(workerExists).toBe(true);
    expect(coordinatorExists).toBe(true);
  });

  test("agentTypeExists: returns false for nonexistent types", async () => {
    // Ensure directory is populated
    await ensureAgentTypesDir();

    const nonexistentExists = await agentTypeExists("nonexistent-type-xyz");
    expect(nonexistentExists).toBe(false);
  });
});

describe("initAgentTypes", () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-init-types-"));
    setUserHome(tempHome);
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("creates directory and writes all embedded files when missing", async () => {
    const created = await initAgentTypes();

    expect(created.sort()).toEqual(["_all.md", "_non_coordinator.md", "manager.md", "repo-coordinator.md", "system-coordinator.md", "worker.md"]);
    expect(await agentTypeExists("manager")).toBe(true);
    expect(await agentTypeExists("worker")).toBe(true);
    expect(await agentTypeExists("repo-coordinator")).toBe(true);
    expect(await agentTypeExists("system-coordinator")).toBe(true);
    // The old type names are gone: no file is written under them.
    expect(await agentTypeExists("coordinator")).toBe(false);
    expect(await agentTypeExists("system")).toBe(false);
    expect(await agentTypeExists("_all")).toBe(true);
    expect(await agentTypeExists("_non_coordinator")).toBe(true);
  });

  test("restores a missing file without touching existing customizations", async () => {
    // First populate
    await initAgentTypes();

    // User customizes manager and deletes worker
    const typesDir = join(tempHome, ".itsybitsy", "agent-types");
    const customManager = "---\nname: manager\n---\nCustomized!";
    await Bun.write(join(typesDir, "manager.md"), customManager);
    await Bun.file(join(typesDir, "worker.md")).delete();

    // Re-run init
    const created = await initAgentTypes();

    expect(created).toEqual(["worker.md"]);
    // Customized manager remains untouched
    const managerContents = await Bun.file(join(typesDir, "manager.md")).text();
    expect(managerContents).toBe(customManager);
    // Worker was restored
    expect(await agentTypeExists("worker")).toBe(true);
  });

  test("returns empty array when nothing needs to be created", async () => {
    await initAgentTypes();
    const created = await initAgentTypes();
    expect(created).toEqual([]);
  });

  test("system-coordinator.md is populated with spawnable: false", async () => {
    await initAgentTypes();

    expect(await agentTypeExists("system-coordinator")).toBe(true);

    const systemType = await loadAgentType("system-coordinator");
    expect(systemType.name).toBe("system-coordinator");
    expect(systemType.spawnable).toBe(false);
  });
});

describe("checkAgentTypeFloors (init-types --check)", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-check-floor-"));
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("reports no differences when the local files match the embedded defaults", async () => {
    await initAgentTypes();
    const { diffs, hasDifferences } = await checkAgentTypeFloors();
    expect(hasDifferences).toBe(false);
    expect(diffs).toEqual([]);
  });

  test("reports paths floor entries present in the embedded file but missing locally", async () => {
    await initAgentTypes();
    // Overwrite _all.md with a bare frontmatter that drops the whole floor.
    await Bun.write(join(typesDir, "_all.md"), "---\nname: _all\nspawnable: false\n---\nbody");
    const { diffs, hasDifferences } = await checkAgentTypeFloors();
    expect(hasDifferences).toBe(true);
    const allDiff = diffs.find((d) => d.file === "_all.md");
    expect(allDiff).toBeDefined();
    expect(allDiff!.lines.some((line) => line.includes("missing"))).toBe(true);
    // The other embedded files were written verbatim, so they must not appear.
    expect(diffs.map((d) => d.file)).toEqual(["_all.md"]);
  });

  test.each(["true", "false"])("allows sandbox.enabled: %s in built-in and custom types", async (value) => {
    await initAgentTypes();
    for (const name of ["worker", "researcher"]) {
      await Bun.write(join(typesDir, `${name}.md`),
        `---\nname: ${name}\nsandbox:\n  enabled: ${value}\n---\nbody`);
    }
    const { diffs } = await checkAgentTypeFloors();
    expect(diffs.flatMap((diff) => diff.lines).some((line) => line.includes("sandbox.enabled"))).toBe(false);
    expect(diffs.some((diff) => diff.file === "researcher.md")).toBe(false);
  });

  test("a floor that matches the embedded defaults stays green", async () => {
    await initAgentTypes();
    const { diffs, hasDifferences } = await checkAgentTypeFloors();
    expect(hasDifferences).toBe(false);
    expect(diffs).toEqual([]);
  });

  test("skips an embedded file that has no local copy", async () => {
    await initAgentTypes();
    await Bun.file(join(typesDir, "worker.md")).delete();
    const { diffs, hasDifferences } = await checkAgentTypeFloors();
    expect(hasDifferences).toBe(false);
    expect(diffs.map((d) => d.file)).not.toContain("worker.md");
  });
});

describe("ib init-types --check (subprocess exit code)", () => {
  let tempHome: string;
  // Run the real CLI entry point (the shipped binary's dispatch path) so the
  // documented gate precondition — exit 0 when floors match, exit 1 otherwise —
  // is exercised end to end. The subprocess reads HOME from the environment
  // (userHome() step 2), so populate the SAME dir in-process first.
  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-check-cli-"));
  });

  afterEach(async () => {
    await rm(tempHome, { recursive: true, force: true });
  });

  async function populateFloor(): Promise<void> {
    setUserHome(tempHome);
    try {
      await initAgentTypes();
    } finally {
      resetUserHome();
    }
  }

  async function runCheckExitCode(): Promise<number> {
    return (await runInertEntryPoint("index.ts", ["init-types", "--check"], { home: tempHome })).exitCode;
  }

  // Real CLI subprocesses transpile the full index.ts graph and need load headroom.
  test("exits 0 when the local floor matches the embedded default", async () => {
    await populateFloor();
    expect(await runCheckExitCode()).toBe(0);
  }, 30_000);

  test("exits 1 when a floor entry is missing locally", async () => {
    await populateFloor();
    // Strip the whole floor from the live _all.md (ib init-types never rewrites
    // an existing file, which is exactly the drift this gate catches).
    const allPath = join(tempHome, ".itsybitsy", "agent-types", "_all.md");
    await Bun.write(allPath, "---\nname: _all\nspawnable: false\n---\nbody");
    expect(await runCheckExitCode()).toBe(1);
  }, 30_000);
});

describe("ensureAgentTypesDir: system layer", () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-system-layer-"));
    setUserHome(tempHome);
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("auto-populates system-coordinator.md alongside other layer files", async () => {
    await ensureAgentTypesDir();

    expect(await agentTypeExists("system-coordinator")).toBe(true);
    expect(await agentTypeExists("_all")).toBe(true);
    expect(await agentTypeExists("_non_coordinator")).toBe(true);

    const systemType = await loadAgentType("system-coordinator");
    expect(systemType.spawnable).toBe(false);
  });
});

test("parseAgentTypeFile: parses separate paths and sandbox blocks", () => {
  // parseAgentTypeFile is a faithful YAML reader, not a policy layer: it still
  // surfaces a sandbox.enabled key verbatim so the downstream
  // validator and inheritance resolver can process the authored value.
  const content = `---
name: sandboxed
paths:
  # Full-line comments are ignored.
  allowRead: ["/usr", "~/.claude"]
  allowWrite:
    - "/private/tmp"
  deny: ["**/.env"]
sandbox:
  enabled: true
  rawAllow:
    - "(allow process*)"
    - "(deny network*)"
  domains: ["api.anthropic.com"]
---
body`;

  const { frontmatter } = parseAgentTypeFile(content);
  expect(frontmatter.paths).toEqual({
    allowRead: ["/usr", "~/.claude"],
    allowWrite: ["/private/tmp"],
    deny: ["**/.env"],
  });
  expect(frontmatter.sandbox).toEqual({
    enabled: true,
    rawAllow: ["(allow process*)", "(deny network*)"],
    domains: ["api.anthropic.com"],
  });
});

test("loadAgentType: paths absent stays undefined and a present empty block has three lists", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-empty-paths-"));
  setUserHome(tempHome);
  try {
    const typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
    await Bun.write(join(typesDir, "absent.md"), "---\nname: absent\n---\n");
    await Bun.write(join(typesDir, "present.md"), "---\nname: present\npaths:\n---\n");
    expect((await loadAgentType("absent")).paths).toBeUndefined();
    expect((await loadAgentType("present")).paths).toEqual({
      allowRead: [],
      allowWrite: [],
      deny: [],
    });
  } finally {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  }
});

// ── inherits: / repos: inheritance tests (see PLAN-INHERITS.md) ──────────────

describe("loadAgentType: inherits", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-inherits-"));
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  async function writeType(name: string, content: string): Promise<void> {
    await Bun.write(join(typesDir, `${name}.md`), content);
  }

  test("scalar field overrides when present in child", async () => {
    await writeType("parent", `---
name: parent
description: parent description
model: sonnet
---
body`);
    await writeType("child", `---
name: child
inherits: parent
description: new description
---
body`);

    const type = await loadAgentType("child");
    expect(type.description).toBe("new description");
    expect(type.model).toBe("sonnet"); // inherited
  });

  test("scalar field inherits when child omits it", async () => {
    await writeType("parent", `---
name: parent
description: parent description
model: haiku
---
body`);
    await writeType("child", `---
name: child
inherits: parent
---
body`);

    const type = await loadAgentType("child");
    expect(type.model).toBe("haiku");
    expect(type.description).toBe("parent description");
  });

  test("model: empty string in child inherits parent's model (not wipes to undefined)", async () => {
    // PLAN-INHERITS.md rules table: `model` — Child replaces if key is
    // **present** and non-empty string (empty string → inherit, matches
    // existing `""` → undefined coercion).
    await writeType("parent", `---
name: parent
model: opus
---
body`);
    await writeType("child", `---
inherits: parent
model: ""
---
body`);

    const type = await loadAgentType("child");
    expect(type.model).toBe("opus");
  });

  test("effort: parsed from frontmatter and inheritable like model", async () => {
    await writeType("parent", `---
name: parent
effort: high
---
body`);
    await writeType("child", `---
inherits: parent
---
body`);

    const parent = await loadAgentType("parent");
    expect(parent.effort).toBe("high");
    // Child omits effort → inherits parent's value.
    const child = await loadAgentType("child");
    expect(child.effort).toBe("high");
  });

  test("effort: child overrides parent's effort when present and non-empty", async () => {
    await writeType("parent", `---
name: parent
effort: low
---
body`);
    await writeType("child", `---
inherits: parent
effort: max
---
body`);

    const type = await loadAgentType("child");
    expect(type.effort).toBe("max");
  });

  test("effort: empty string in child inherits parent's effort (not wipes to undefined)", async () => {
    // Mirrors the model empty-string-inherits convention.
    await writeType("parent", `---
name: parent
effort: high
---
body`);
    await writeType("child", `---
inherits: parent
effort: ""
---
body`);

    const type = await loadAgentType("child");
    expect(type.effort).toBe("high");
  });

  test("icon: empty string in child inherits parent's icon (not wipes to undefined)", async () => {
    // PLAN-INHERITS.md rules table: `icon` — Child replaces if key is
    // **present** and non-empty. An empty child icon means "inherit".
    // (Use a BMP character — the legacy iconChar extractor returns the first
    // UTF-16 code unit, which splits astral-plane emoji; that pre-existing
    // quirk is orthogonal to the inheritance rule exercised here.)
    await writeType("parent", `---
name: parent
icon: "M"
---
body`);
    await writeType("child", `---
inherits: parent
icon: ""
---
body`);

    const type = await loadAgentType("child");
    expect(type.icon).toBe("M");
  });

  test("canSpawnChildren: false on child overrides true on parent (raw-frontmatter-merge regression)", async () => {
    await writeType("parent", `---
name: parent
canSpawnChildren: true
---
body`);
    await writeType("child", `---
name: child
inherits: parent
canSpawnChildren: false
---
body`);

    const type = await loadAgentType("child");
    expect(type.canSpawnChildren).toBe(false);
  });

  test("name is never inherited", async () => {
    // Even if parent's frontmatter declares name: other, the resolved type name
    // is always the filename basename.
    await writeType("parent", `---
name: other
description: parent
---
body`);
    await writeType("child", `---
inherits: parent
---
body`);

    const type = await loadAgentType("child");
    expect(type.name).toBe("child");
  });

  test("spawnable is never inherited", async () => {
    // Parent with spawnable: false should NOT propagate to a child that omits it.
    // Keeps the sync scanner (listSpawnableTypeNamesSync) and async loader in sync.
    await writeType("parent", `---
name: parent
spawnable: false
---
body`);
    await writeType("child", `---
inherits: parent
---
body`);

    const type = await loadAgentType("child");
    expect(type.spawnable).toBe(true);
  });

  test("permissions.allow merges and dedupes across chain", async () => {
    await writeType("parent", `---
name: parent
permissions:
  allow: [Read, Grep]
---
body`);
    await writeType("child", `---
inherits: parent
permissions:
  allow: [Grep, Edit]
---
body`);

    const type = await loadAgentType("child");
    expect(type.permissions?.allow?.sort()).toEqual(["Edit", "Grep", "Read"]);
  });

  test("permissions.deny merges and dedupes across chain", async () => {
    await writeType("parent", `---
name: parent
permissions:
  deny: [Write, Bash]
---
body`);
    await writeType("child", `---
inherits: parent
permissions:
  deny: [Bash, NotebookEdit]
---
body`);

    const type = await loadAgentType("child");
    expect(type.permissions?.deny?.sort()).toEqual(["Bash", "NotebookEdit", "Write"]);
  });

  test("paths and sandbox lists union across a multi-level chain independently of disabled sandboxing", async () => {
    await writeType("floor", `---
name: floor
paths:
  allowRead: ["/usr", "/shared"]
  allowWrite: ["/tmp/floor"]
  deny: ["**/.env"]
sandbox:
  enabled: false
  rawAllow: ["(allow process*)"]
  domains: ["api.anthropic.com"]
---
floor`);
    await writeType("middle", `---
inherits: floor
paths:
  allowRead: ["/shared", "/middle"]
  allowWrite: ["/tmp/middle"]
  deny: ["~/.ssh"]
sandbox:
  enabled: false
  rawAllow: ["(allow process*)", "(deny network*)"]
  domains: ["api.anthropic.com", "github.com"]
---
middle`);
    await writeType("leaf", `---
inherits: middle
paths:
  allowRead: ["/leaf"]
  allowWrite: ["/tmp/floor", "/tmp/leaf"]
  deny: ["**/.env", "~/.aws"]
sandbox:
  enabled: false
  rawAllow: ["(allow mach-lookup)"]
  domains: ["*.githubusercontent.com"]
---
leaf`);

    const type = await loadAgentType("leaf");
    expect(type.paths).toEqual({
      allowRead: ["/usr", "/shared", "/middle", "/leaf"],
      allowWrite: ["/tmp/floor", "/tmp/middle", "/tmp/leaf"],
      deny: ["**/.env", "~/.ssh", "~/.aws"],
    });
    expect(type.sandbox).toEqual({
      enabled: false,
      rawAllow: ["(allow process*)", "(deny network*)", "(allow mach-lookup)"],
      domains: ["api.anthropic.com", "github.com", "*.githubusercontent.com"],
    });
  });

  test.each([
    ["sandbox: true", "sandbox: false", "", false],
    ["sandbox: false", "", "sandbox: true", true],
    ["sandbox: false", "sandbox:\n  domains: [example.com]", "", false],
    ["sandbox:\n  enabled: true", "sandbox: false", "sandbox:\n  enabled: true", true],
    ["", "sandbox:\n  rawAllow: []", "", undefined],
  ])("sandbox inheritance preserves the most specific explicit value (%s / %s / %s)", async (root, middle, leaf, enabled) => {
    await writeType("root", `---\n${root}\n---\nroot`);
    await writeType("middle", `---\ninherits: root\n${middle}\n---\nmiddle`);
    await writeType("leaf", `---\ninherits: middle\n${leaf}\n---\nleaf`);
    expect((await loadAgentType("leaf")).sandbox?.enabled).toBe(enabled);
  });

  test("boolean overrides retain ancestor sandbox lists", async () => {
    await writeType("root", `---\nsandbox:\n  enabled: true\n  domains: [example.com]\n---\nroot`);
    await writeType("leaf", `---\ninherits: root\nsandbox: false\n---\nleaf`);
    expect((await loadAgentType("leaf")).sandbox).toEqual({ enabled: false, rawAllow: [], domains: ["example.com"] });
  });

  test("multi-level chain (A -> B -> C) merges and overrides correctly in order", async () => {
    await writeType("a", `---
name: a
description: A-desc
model: opus
permissions:
  allow: [Read]
---
body A`);
    await writeType("b", `---
inherits: a
description: B-desc
model: sonnet
permissions:
  allow: [Grep]
---
`);
    await writeType("c", `---
inherits: b
permissions:
  allow: [Edit]
---
`);

    const type = await loadAgentType("c");
    // B overrides A's description; C inherits B's (no override)
    expect(type.description).toBe("B-desc");
    // B overrides A's model; C inherits B's
    expect(type.model).toBe("sonnet");
    // All three allow lists merged
    expect(type.permissions?.allow?.sort()).toEqual(["Edit", "Grep", "Read"]);
    // Body inherits from A (B and C have empty bodies)
    expect(type.markdownBody).toBe("body A");
  });

  test("markdownBody inherits when child body is empty", async () => {
    await writeType("parent", `---
name: parent
---
Parent body content.`);
    await writeType("child", `---
inherits: parent
---
`);

    const type = await loadAgentType("child");
    expect(type.markdownBody).toBe("Parent body content.");
  });

  test("markdownBody appends child body after parent body when both non-empty", async () => {
    // PLAN-BODY-APPEND.md: bodies concatenate root-first with blank-line
    // separators so a child extending a manager/base type gets the parent's
    // boilerplate first, then the child's own additions.
    await writeType("parent", `---
name: parent
---
Parent body.`);
    await writeType("child", `---
inherits: parent
---
Child body.`);

    const type = await loadAgentType("child");
    expect(type.markdownBody).toBe("Parent body.\n\nChild body.");
  });

  test("markdownBody concatenates three-level chain root-first", async () => {
    await writeType("a", `---
name: a
---
A content`);
    await writeType("b", `---
inherits: a
---
B content`);
    await writeType("c", `---
inherits: b
---
C content`);

    const type = await loadAgentType("c");
    expect(type.markdownBody).toBe("A content\n\nB content\n\nC content");
  });

  test("markdownBody skips empty ancestors without adding blank separators", async () => {
    // Middle ancestor has no body — the join should not leave an extra
    // blank-line artifact between the root and the leaf.
    await writeType("a", `---
name: a
---
A content`);
    await writeType("b", `---
inherits: a
---
`);
    await writeType("c", `---
inherits: b
---
C content`);

    const type = await loadAgentType("c");
    expect(type.markdownBody).toBe("A content\n\nC content");
  });

  test("repos replaces when child defines it", async () => {
    await writeType("parent", `---
name: parent
repos: [repo-a, repo-b]
---
body`);
    await writeType("child", `---
inherits: parent
repos: [repo-c]
---
body`);

    const type = await loadAgentType("child");
    expect(type.repos).toEqual(["repo-c"]);
  });

  test("empty-string inherits treated as absent", async () => {
    // `inherits: ""` and `inherits:` with no value both mean "no parent".
    await writeType("standalone", `---
name: standalone
inherits: ""
description: self
---
body`);

    const type = await loadAgentType("standalone");
    expect(type.description).toBe("self");
  });

  test("missing parent throws with a helpful message", async () => {
    await writeType("child", `---
inherits: nonexistent-parent
---
body`);

    let thrown: unknown;
    try {
      await loadAgentType("child");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Type 'child' inherits from unknown type 'nonexistent-parent'");
  });

  test("self-cycle (A inherits A) throws Circular inheritance", async () => {
    await writeType("self", `---
inherits: self
---
body`);

    let thrown: unknown;
    try {
      await loadAgentType("self");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Circular inheritance");
    expect((thrown as Error).message).toContain("self");
  });

  test("two-node cycle (A -> B -> A) throws", async () => {
    await writeType("a", `---
inherits: b
---
`);
    await writeType("b", `---
inherits: a
---
`);

    let thrown: unknown;
    try {
      await loadAgentType("a");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Circular inheritance");
  });

  test("three-node cycle (A -> B -> C -> A) throws", async () => {
    await writeType("a", `---
inherits: b
---
`);
    await writeType("b", `---
inherits: c
---
`);
    await writeType("c", `---
inherits: a
---
`);

    let thrown: unknown;
    try {
      await loadAgentType("a");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Circular inheritance");
  });

  test("inherited body interpolates with child's context (not parent's)", async () => {
    // Parent body uses {{agentId}} — when loaded through the child, the
    // child's agent id should render. This verifies that inheritance doesn't
    // break interpolateTemplate (the body is owned by the child type load).
    await writeType("parent", `---
name: parent
---
Hello from agent {{agentId}}.`);
    await writeType("child", `---
inherits: parent
---
`);

    const type = await loadAgentType("child");
    expect(type.markdownBody).toBe("Hello from agent {{agentId}}.");

    const rendered = interpolateTemplate(type.markdownBody!, {
      role: "manager",
      agentId: "agent-child-abc",
      agentManager: "",
      parentBranch: "main",
      branchName: "agent/agent-child-abc",
      worktreePath: "/tmp/wt",
      rootRepoPath: "/tmp/repo",
    });
    expect(rendered).toBe("Hello from agent agent-child-abc.");
  });

  test("listAgentTypes: chain-valid types appear; chain-broken types are excluded", async () => {
    await writeType("good", `---
name: good
description: ok
---
`);
    await writeType("broken", `---
inherits: does-not-exist
---
`);

    const types = await listAgentTypes();
    const names = types.map((t) => t.name).sort();
    expect(names).toContain("good");
    // broken has a missing parent → loadAgentType throws → skipped
    expect(names).not.toContain("broken");
  });
});

describe("validateAllAgentTypes: inherits + repos", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-validate-"));
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  async function writeType(name: string, content: string): Promise<void> {
    await Bun.write(join(typesDir, `${name}.md`), content);
  }

  test("rejects layer file (spawnable: false) with inherits:", async () => {
    await writeType("manager", `---
name: manager
description: a manager
---
`);
    await writeType("_all", `---
name: _all
spawnable: false
inherits: manager
---
`);

    const errors = await validateAllAgentTypes();
    const layerErr = errors.find(
      (e) => e.startsWith("_all.md") && e.includes("layer files") && e.includes("inherits"),
    );
    expect(layerErr).toBeDefined();
  });

  test("flags circular chains at startup", async () => {
    await writeType("a", `---
inherits: b
---
`);
    await writeType("b", `---
inherits: a
---
`);

    const errors = await validateAllAgentTypes();
    // At least one of a.md / b.md should surface a Circular error
    const hasCycle = errors.some((e) => e.includes("Circular inheritance"));
    expect(hasCycle).toBe(true);
  });

  test("flags missing parent at startup", async () => {
    await writeType("orphan", `---
inherits: gone
---
`);

    const errors = await validateAllAgentTypes();
    const missing = errors.find((e) => e.includes("unknown type 'gone'"));
    expect(missing).toBeDefined();
  });

  test("rejects non-string inherits (array)", async () => {
    await writeType("bad", `---
inherits: [a, b]
---
`);

    const errors = await validateAllAgentTypes();
    const err = errors.find((e) => e.startsWith("bad.md") && e.includes("inherits must be a string"));
    expect(err).toBeDefined();
  });

  test("rejects non-string inherits (boolean)", async () => {
    await writeType("bad", `---
inherits: true
---
`);

    const errors = await validateAllAgentTypes();
    const err = errors.find((e) => e.startsWith("bad.md") && e.includes("inherits must be a string"));
    expect(err).toBeDefined();
  });

  test("rejects non-string inherits (object)", async () => {
    await writeType("bad", `---
inherits:
  name: manager
---
`);

    const errors = await validateAllAgentTypes();
    const err = errors.find((e) => e.startsWith("bad.md") && e.includes("inherits must be a string"));
    expect(err).toBeDefined();
  });

  test("rejects bare-string repos with a suggestion to use list form", async () => {
    await writeType("bad", `---
repos: muse-ios
---
`);

    const errors = await validateAllAgentTypes();
    const err = errors.find(
      (e) =>
        e.startsWith("bad.md") &&
        e.includes("repos must be a YAML list of strings") &&
        e.includes('"muse-ios"'),
    );
    expect(err).toBeDefined();
  });

  test("rejects empty repos list (unspawnable trap)", async () => {
    await writeType("bad", `---
repos: []
---
`);

    const errors = await validateAllAgentTypes();
    const err = errors.find(
      (e) => e.startsWith("bad.md") && e.includes("empty list makes the type unspawnable"),
    );
    expect(err).toBeDefined();
  });

  test("numeric repos entries are coerced to strings by the parser (no false positives)", async () => {
    // The simple YAML parser converts block-list and inline-array numeric
    // tokens to strings (`- 1` → "1"). This test documents that behavior
    // so the validator's "repos entries must be strings" check is reserved
    // for shapes the parser can't flatten — e.g. direct object entries
    // (covered by the next test).
    await writeType("coerced", `---
repos:
  - 1
  - 2
---
`);

    const errors = await validateAllAgentTypes();
    // No errors should be reported for this file — numeric tokens become
    // string "1"/"2" after parsing, and the validator accepts strings.
    const hasFileErrors = errors.some((e) => e.startsWith("coerced.md"));
    expect(hasFileErrors).toBe(false);

    const type = await loadAgentType("coerced");
    expect(type.repos).toEqual(["1", "2"]);
  });

  test("rejects object repos (not a list)", async () => {
    await writeType("bad", `---
repos:
  foo: bar
---
`);

    const errors = await validateAllAgentTypes();
    // Depending on how the parser treats nested object, either shape error or
    // list-of-strings error should fire.
    const err = errors.find(
      (e) => e.startsWith("bad.md") && (e.includes("repos must be a list of strings") || e.includes("repos must be a YAML list of strings") || e.includes("repos entries must be strings")),
    );
    expect(err).toBeDefined();
  });

  test("flags an invalid effort level", async () => {
    await writeType("badeffort", `---
name: badeffort
description: bad effort
effort: extreme
---
`);

    const errors = await validateAllAgentTypes();
    const err = errors.find(
      (e) => e.startsWith("badeffort.md") && e.includes("invalid effort"),
    );
    expect(err).toBeDefined();
  });

  test("accepts every valid effort level", async () => {
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      await writeType(`eff-${level}`, `---
name: eff-${level}
description: good effort
effort: ${level}
---
`);
    }

    const errors = await validateAllAgentTypes();
    const effortErr = errors.find((e) => e.includes("effort"));
    expect(effortErr).toBeUndefined();
  });
});

describe("loadAgentType: repos field", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-repos-load-"));
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  async function writeType(name: string, content: string): Promise<void> {
    await Bun.write(join(typesDir, `${name}.md`), content);
  }

  test("repos absent -> AgentType.repos === undefined", async () => {
    await writeType("unrestricted", `---
name: unrestricted
description: no repo restriction
---
body`);

    const type = await loadAgentType("unrestricted");
    expect(type.repos).toBeUndefined();
  });

  test("repos list populates AgentType.repos", async () => {
    await writeType("restricted", `---
name: restricted
repos: [muse-ios, muse-mac]
---
body`);

    const type = await loadAgentType("restricted");
    expect(type.repos).toEqual(["muse-ios", "muse-mac"]);
  });

  test("repos inherits from parent when child omits it", async () => {
    await writeType("parent", `---
name: parent
repos: [parent-repo]
---
body`);
    await writeType("child", `---
inherits: parent
---
body`);

    const type = await loadAgentType("child");
    expect(type.repos).toEqual(["parent-repo"]);
  });

  test("repos on child overrides parent's list entirely", async () => {
    await writeType("parent", `---
name: parent
repos: [parent-repo, shared-repo]
---
body`);
    await writeType("child", `---
inherits: parent
repos: [child-repo]
---
body`);

    const type = await loadAgentType("child");
    expect(type.repos).toEqual(["child-repo"]);
  });
});

describe("listSpawnableTypeNamesSync", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-available-types-"));
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  async function writeType(name: string, content: string): Promise<void> {
    await Bun.write(join(typesDir, `${name}.md`), content);
  }

  test("an empty published directory offers no types in the picker", () => {
    expect(listSpawnableTypeNamesSync()).toEqual([]);
  });

  test("excludes layer types (spawnable: false)", async () => {
    await writeType("manager", `---
name: manager
description: Manages sub-agents
---
body`);
    await writeType("_all", `---
name: _all
spawnable: false
description: Layer file
---
body`);
    await writeType("_non_coordinator", `---
name: _non_coordinator
spawnable: false
description: Another layer file
---
body`);

    expect(listSpawnableTypeNamesSync()).toEqual(["manager"]);
  });

  test("ignores a nested spawnable: key", async () => {
    // A nested key would be incorrectly picked up by a flat scan. Only the
    // top-level key decides.
    await writeType("nested", `---
name: nested
permissions:
  spawnable: false
---
body`);

    expect(listSpawnableTypeNamesSync()).toEqual(["nested"]);
  });

  test("returns the names of the spawnable types in alphabetical order", async () => {
    await writeType("manager", `---
name: manager
description: Manages sub-agents
---
body`);
    await writeType("worker", `---
name: worker
description: Worker
---
body`);
    await writeType("_all", `---
name: _all
spawnable: false
---
body`);

    expect(listSpawnableTypeNamesSync()).toEqual(["manager", "worker"]);
  });
});

describe("metaCanSpawnChildren", () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-canspawn-"));
    setUserHome(tempHome);
    await mkdir(join(tempHome, ".itsybitsy"), { recursive: true });
    // Populate the embedded default types (worker, manager, coordinator, …) so
    // the agentType-driven cases resolve via loadAgentType.
    await ensureAgentTypesDir();
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("per-agent canSpawnChildren:true override wins even over a worker", async () => {
    expect(await metaCanSpawnChildren({ agentType: "worker", worker: true, canSpawnChildren: true })).toBe(true);
  });

  test("per-agent canSpawnChildren:false override wins even over a manager", async () => {
    expect(await metaCanSpawnChildren({ agentType: "manager", worker: false, canSpawnChildren: false })).toBe(false);
  });

  test("system-coordinator layer type is treated as able to spawn (top-level)", async () => {
    expect(await metaCanSpawnChildren({ agentType: "system-coordinator" })).toBe(true);
  });

  test("worker agentType (no override) cannot spawn", async () => {
    expect(await metaCanSpawnChildren({ agentType: "worker", worker: true })).toBe(false);
  });

  test("manager agentType (no override) can spawn", async () => {
    expect(await metaCanSpawnChildren({ agentType: "manager", worker: false })).toBe(true);
  });

  test("agentType wins over a disagreeing worker boolean: manager type + worker:true → can spawn", async () => {
    // No override present; the resolved agentType must take precedence over the
    // stale/legacy worker boolean.
    expect(await metaCanSpawnChildren({ agentType: "manager", worker: true })).toBe(true);
  });

  test("agentType wins over a disagreeing worker boolean: worker type + worker:false → cannot spawn", async () => {
    expect(await metaCanSpawnChildren({ agentType: "worker", worker: false })).toBe(false);
  });

  test("unknown agentType defaults to cannot-spawn (safer default)", async () => {
    expect(await metaCanSpawnChildren({ agentType: "nonesuch-type" })).toBe(false);
  });

  test("legacy meta with worker:true (no agentType) cannot spawn", async () => {
    expect(await metaCanSpawnChildren({ worker: true })).toBe(false);
  });

  test("legacy meta with worker:false (no agentType) can spawn", async () => {
    expect(await metaCanSpawnChildren({ worker: false })).toBe(true);
  });

  test("empty meta defaults to manager-like (can spawn)", async () => {
    expect(await metaCanSpawnChildren({})).toBe(true);
  });
});

describe("validateAllAgentTypes: sandbox", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-sandbox-validation-"));
    // Use the production home seam (setUserHome), not process.env.HOME — the
    // env mutation leaks across tests and once killed the live ib-coordinator.
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  async function writeType(name: string, sandboxBody: string): Promise<void> {
    await Bun.write(join(typesDir, `${name}.md`), `---
name: ${name}
sandbox:
${sandboxBody}
---
body`);
  }

  test.each([true, false])("accepts boolean sandbox enablement %s", async (enabled) => {
    await writeType("object", `  enabled: ${enabled}`);
    await Bun.write(join(typesDir, "shorthand.md"), `---\nsandbox: ${enabled}\n---\nbody`);
    expect(await validateAllAgentTypes()).toEqual([]);
  });

  test("rejects a non-boolean enabled value", async () => {
    await writeType("bad-enabled", "  enabled: true  # note");
    expect(await validateAllAgentTypes()).toContain("bad-enabled.md: sandbox.enabled must be a boolean");
  });

  test("rejects a non-list value for every sandbox list field", async () => {
    for (const key of ["rawAllow", "domains"]) {
      await writeType(`bad-${key}`, `  ${key}: not-a-list`);
    }
    const errors = await validateAllAgentTypes();
    for (const key of ["rawAllow", "domains"]) {
      expect(errors).toContain(`bad-${key}.md: sandbox.${key} must be a list`);
    }
  });

  test("rejects sandbox path lists with migration guidance", async () => {
    await writeType("bad-legacy-path", '  allowRead: ["/tmp"]');
    const errors = await validateAllAgentTypes();
    expect(errors).toContain(
      "bad-legacy-path.md: sandbox.allowRead has moved; move it to paths.allowRead",
    );
  });

  test("rejects unknown nested sandbox keys", async () => {
    await writeType("bad-key", "  filesystem: []");
    const errors = await validateAllAgentTypes();
    expect(errors).toContain('bad-key.md: sandbox contains unknown key "filesystem"');
  });

  test("rejects a rawAllow entry that is not a balanced s-expression", async () => {
    await writeType("bad-raw", '  rawAllow: ["(allow process*"]');
    const errors = await validateAllAgentTypes();
    expect(errors).toContain(
      "bad-raw.md: sandbox.rawAllow[0] must be a balanced parenthesized s-expression",
    );
  });

  test("warns without rejecting a catch-all rawAllow rule", async () => {
    await writeType("wide-raw", '  rawAllow: ["(allow default)"]');
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const errors = await validateAllAgentTypes();
      expect(errors).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("wide-raw.md: warning: sandbox.rawAllow[0] is a catch-all rule"),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("retired instructionStyle key", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-retired-style-"));
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  // Installed type files in ~/.itsybitsy/agent-types/ written by an older `ib`
  // still carry `instructionStyle:`. The key was removed; it must be ignored
  // like any other unknown frontmatter key — no error, no warning.
  test("a type file that still declares instructionStyle loads and validates silently", async () => {
    await Bun.write(join(typesDir, "legacy-style.md"), `---
name: legacy-style
description: Old type file
canSpawnChildren: true
instructionStyle: manager
---
Legacy body`);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const type = await loadAgentType("legacy-style");
      expect(type.name).toBe("legacy-style");
      expect(type.canSpawnChildren).toBe(true);
      expect(type.markdownBody).toBe("Legacy body");
      expect("instructionStyle" in type).toBe(false);

      expect(await validateAllAgentTypes()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

describe("remoteControl frontmatter (system-coordinator.md only)", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-remote-control-"));
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  async function writeType(name: string, extra: string, opts: { spawnable?: boolean } = {}): Promise<void> {
    const spawnableLine = opts.spawnable === false ? "spawnable: false\n" : "";
    await Bun.write(join(typesDir, `${name}.md`), `---\nname: ${name}\n${spawnableLine}${extra}---\nbody\n`);
  }

  test("parseAgentTypeFile reads remoteControl as a boolean", () => {
    const { frontmatter } = parseAgentTypeFile("---\nname: system-coordinator\nremoteControl: true\n---\n");
    expect(frontmatter.remoteControl).toBe(true);
  });

  test("loadAgentType: true, false and absent", async () => {
    await writeType("system-coordinator", "remoteControl: true\n", { spawnable: false });
    expect((await loadAgentType("system-coordinator")).remoteControl).toBe(true);

    await writeType("system-coordinator", "remoteControl: false\n", { spawnable: false });
    expect((await loadAgentType("system-coordinator")).remoteControl).toBe(false);

    await writeType("system-coordinator", "", { spawnable: false });
    expect((await loadAgentType("system-coordinator")).remoteControl).toBe(false);
  });

  test("loadAgentType: a non-boolean value is off", async () => {
    await writeType("system-coordinator", "remoteControl: yes\n", { spawnable: false });
    expect((await loadAgentType("system-coordinator")).remoteControl).toBe(false);
  });

  test("loadAgentType: remoteControl is never inherited", async () => {
    await writeType("parent", "remoteControl: true\n");
    await writeType("child", "inherits: parent\n");
    expect((await loadAgentType("child")).remoteControl).toBe(false);
  });

  test("validation accepts a boolean in system-coordinator.md", async () => {
    await writeType("system-coordinator", "remoteControl: true\n", { spawnable: false });
    expect(await validateAllAgentTypes()).toEqual([]);

    await writeType("system-coordinator", "remoteControl: false\n", { spawnable: false });
    expect(await validateAllAgentTypes()).toEqual([]);
  });

  test("validation rejects a non-boolean in system-coordinator.md", async () => {
    await writeType("system-coordinator", "remoteControl: yes\n", { spawnable: false });
    expect(await validateAllAgentTypes()).toEqual([
      'system-coordinator.md: remoteControl must be true or false, got "yes"',
    ]);
  });

  for (const [name, spawnable] of [
    ["worker", true],
    ["manager", true],
    ["repo-coordinator", true],
    ["_all", false],
    ["_non_coordinator", false],
  ] as const) {
    test(`validation rejects remoteControl in ${name}.md, even when false`, async () => {
      for (const value of ["true", "false"]) {
        await writeType(name, `remoteControl: ${value}\n`, { spawnable });
        expect(await validateAllAgentTypes()).toEqual([
          `${name}.md: remoteControl is only allowed in system-coordinator.md — Remote Control is a system coordinator setting, and every other agent always runs with it disabled. Remove the key from this file.`,
        ]);
      }
    });
  }

  test("the embedded system-coordinator.md declares remoteControl: false and validates clean", async () => {
    await rm(typesDir, { recursive: true, force: true });
    await ensureAgentTypesDir();
    expect((await loadAgentType("system-coordinator")).remoteControl).toBe(false);
    expect(parseAgentTypeFile(await Bun.file(join(typesDir, "system-coordinator.md")).text()).frontmatter.remoteControl).toBe(false);
    expect(await validateAllAgentTypes()).toEqual([]);
  });
});

describe("validateAllAgentTypes: paths", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-paths-validation-"));
    // Use the production home seam (setUserHome), not process.env.HOME — the
    // env mutation leaks across tests and once killed the live ib-coordinator.
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("rejects cross-list different globs sharing a literal prefix", async () => {
    await Bun.write(join(typesDir, "bad-globs.md"), `---
name: bad-globs
paths:
  allowRead: ["~/Documents/**/*.pdf"]
  allowWrite: ["~/Documents/**/*.txt"]
---
body`);
    const errors = await validateAllAgentTypes();
    expect(errors).toContain(
      `bad-globs.md: paths.allowRead entry "~/Documents/**/*.pdf" and paths.allowWrite entry "~/Documents/**/*.txt" are different globs with the same literal prefix "${canonicalizeSandboxPath(tempHome)}/Documents/"`,
    );
  });

  test("rejects malformed paths entries through the existing grammar", async () => {
    await Bun.write(join(typesDir, "bad-entry.md"), `---
name: bad-entry
paths:
  deny: ["bare-name"]
---
body`);
    const errors = await validateAllAgentTypes();
    expect(errors.some((error) => error.includes("bare names are not allowed"))).toBe(true);
  });

  test("accepts relative (./ ../) paths entries anchored at the repo root", async () => {
    await Bun.write(join(typesDir, "relative.md"), `---
name: relative
paths:
  allowRead: ["../sibling", "./vendor"]
  deny: ["../../fumble/**/*.md"]
---
body`);
    const errors = await validateAllAgentTypes();
    expect(errors.filter((error) => error.startsWith("relative.md:"))).toEqual([]);
  });

  test("errors when a type file still declares the retired allowedPaths key", async () => {
    await Bun.write(join(typesDir, "legacy.md"), `---
name: legacy
allowedPaths:
  - /home/user/project
---
body`);
    const errors = await validateAllAgentTypes();
    expect(errors).toContain(
      "legacy.md: allowedPaths was replaced by paths: (allowRead / allowWrite / deny); see SPEC-PATH-ALLOWLIST.md section 6.11",
    );
  });
});

describe("toolsIgnoringPaths frontmatter", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-tools-ignoring-paths-"));
    // Production home seam, never process.env.HOME (see the paths block above).
    setUserHome(tempHome);
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  async function writeType(name: string, content: string): Promise<void> {
    await Bun.write(join(typesDir, `${name}.md`), content);
  }

  /** A type file whose only interesting key is a toolsIgnoringPaths list. */
  function typeWithEntries(name: string, entries: string[], extra = ""): string {
    const list = entries.map((entry) => `  - "${entry}"`).join("\n");
    return `---\nname: ${name}\n${extra}toolsIgnoringPaths:\n${list}\n---\nbody`;
  }

  test("accepts exact MCP tool names and server prefix globs", async () => {
    await writeType("good", typeWithEntries("good", [
      "mcp__sosumi__*",
      "mcp__sosumi__fetchAppleDocumentation",
      "mcp__claude-in-chrome__tabs_context_mcp",
    ]));
    const errors = await validateAllAgentTypes();
    expect(errors.filter((error) => error.startsWith("good.md:"))).toEqual([]);
  });

  test("rejects every built-in tool name", async () => {
    await writeType("builtins", typeWithEntries("builtins", ["Read", "Bash", "Write", "Glob"]));
    const errors = (await validateAllAgentTypes()).filter((error) => error.startsWith("builtins.md:"));
    for (const tool of ["Read", "Bash", "Write", "Glob"]) {
      expect(errors).toContain(
        `builtins.md: toolsIgnoringPaths: "${tool}" is not an MCP tool; built-in tools always get path checks, so only mcp__<server>__<tool> or mcp__<server>__* is allowed`,
      );
    }
  });

  test("rejects a bare *", async () => {
    await writeType("star", typeWithEntries("star", ["*"]));
    const errors = await validateAllAgentTypes();
    expect(errors).toContain(
      `star.md: toolsIgnoringPaths: "*" would skip path checks for every tool; list MCP tools only (mcp__<server>__<tool> or mcp__<server>__*)`,
    );
  });

  test("rejects mcp__* and an empty server name", async () => {
    await writeType("noserver", typeWithEntries("noserver", ["mcp__*", "mcp____fetch", "mcp____*"]));
    const errors = await validateAllAgentTypes();
    for (const entry of ["mcp__*", "mcp____fetch", "mcp____*"]) {
      expect(errors).toContain(
        `noserver.md: toolsIgnoringPaths: "${entry}" has no server name; use mcp__<server>__<tool> or mcp__<server>__*`,
      );
    }
  });

  test("rejects a * anywhere but the end after mcp__<server>__", async () => {
    await writeType("midstar", typeWithEntries("midstar", ["mcp__sosumi__fetch*", "mcp__so*__*", "mcp__*__fetch"]));
    const errors = await validateAllAgentTypes();
    expect(errors).toContain(
      `midstar.md: toolsIgnoringPaths: "mcp__sosumi__fetch*" has a * in the wrong place; * is allowed only as the whole tool name, mcp__<server>__*`,
    );
    expect(errors).toContain(
      `midstar.md: toolsIgnoringPaths: "mcp__so*__*" has a * in the wrong place; * is allowed only as the whole tool name, mcp__<server>__*`,
    );
    // `mcp__*__fetch` has no server name before its *.
    expect(errors).toContain(
      `midstar.md: toolsIgnoringPaths: "mcp__*__fetch" has no server name; use mcp__<server>__<tool> or mcp__<server>__*`,
    );
  });

  test("rejects a value that is not a list", async () => {
    await writeType("scalar", `---\nname: scalar\ntoolsIgnoringPaths: mcp__sosumi__*\n---\nbody`);
    const errors = await validateAllAgentTypes();
    expect(errors).toContain(
      "scalar.md: toolsIgnoringPaths must be a YAML list of MCP tool names (mcp__<server>__<tool> or mcp__<server>__*)",
    );
  });

  test("the loader drops invalid entries rather than honoring them", async () => {
    await writeType("mixed", typeWithEntries("mixed", ["Read", "mcp__sosumi__*", "*", "mcp__*", "mcp__docs__read"]));
    const type = await loadAgentType("mixed");
    expect(type.toolsIgnoringPaths).toEqual(["mcp__sosumi__*", "mcp__docs__read"]);
  });

  test("the loader reports each dropped entry against the file in the chain that declared it", async () => {
    await writeType("parent", typeWithEntries("parent", ["mcp__sosumi"]));
    await writeType("child", typeWithEntries("child", ["mcp__docs__read", "*"], "inherits: parent\n"));
    const type = await loadAgentType("child");
    expect(type.toolsIgnoringPaths).toEqual(["mcp__docs__read"]);
    expect(type.toolsIgnoringPathsErrors).toEqual([
      `parent.md: toolsIgnoringPaths: "mcp__sosumi" is not mcp__<server>__<tool> or mcp__<server>__*`,
      `child.md: toolsIgnoringPaths: "*" would skip path checks for every tool; list MCP tools only (mcp__<server>__<tool> or mcp__<server>__*)`,
    ]);
  });

  test("a valid list reports nothing dropped", async () => {
    await writeType("good", typeWithEntries("good", ["mcp__sosumi__*"]));
    expect((await loadAgentType("good")).toolsIgnoringPathsErrors).toBeUndefined();
  });

  test("a non-list value loads as no entries", async () => {
    await writeType("scalar", `---\nname: scalar\ntoolsIgnoringPaths: mcp__sosumi__*\n---\nbody`);
    const type = await loadAgentType("scalar");
    expect(type.toolsIgnoringPaths ?? []).toEqual([]);
  });

  test("inherits: unions the list across the chain, deduplicated", async () => {
    await writeType("grandparent", typeWithEntries("grandparent", ["mcp__a__*", "mcp__b__read"]));
    await writeType("parent", typeWithEntries("parent", ["mcp__b__read", "mcp__c__*"], "inherits: grandparent\n"));
    await writeType("child", typeWithEntries("child", ["mcp__a__*", "mcp__d__get"], "inherits: parent\n"));
    const type = await loadAgentType("child");
    expect(type.toolsIgnoringPaths).toEqual(["mcp__a__*", "mcp__b__read", "mcp__c__*", "mcp__d__get"]);
  });

  test("inherits: a child that declares nothing keeps the parent's list", async () => {
    await writeType("parent", typeWithEntries("parent", ["mcp__sosumi__*"]));
    await writeType("child", `---\nname: child\ninherits: parent\n---\nbody`);
    const type = await loadAgentType("child");
    expect(type.toolsIgnoringPaths).toEqual(["mcp__sosumi__*"]);
  });
});

describe("autoprompt and autothreshold frontmatter", () => {
  let tempHome: string;
  let typesDir: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "ib-types-autoprompt-"));
    typesDir = join(tempHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
    setUserHome(tempHome);
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("parses autoprompt and comma-separated, single-number, and YAML-list autothreshold", async () => {
    await Bun.write(
      join(typesDir, "comma.md"),
      [
        "---",
        "name: comma",
        "autoprompt: This is the text of the autoprompt, you have {CONTEXT} percent context left.",
        "autothreshold: 50,30,20,10",
        "---",
        "body",
      ].join("\n"),
    );
    const comma = await loadAgentType("comma");
    expect(comma.autoprompt).toBe(
      "This is the text of the autoprompt, you have {CONTEXT} percent context left.",
    );
    expect(comma.autothreshold).toEqual([50, 30, 20, 10]);

    await Bun.write(
      join(typesDir, "single.md"),
      "---\nname: single\nautoprompt: Wrap up at {CONTEXT}%\nautothreshold: 25\n---\nbody",
    );
    const single = await loadAgentType("single");
    expect(single.autothreshold).toEqual([25]);

    await Bun.write(
      join(typesDir, "list.md"),
      "---\nname: list\nautoprompt: Wrap up\nautothreshold:\n  - 10 # final warning\n  - 40 # first warning\n  - 20\n---\nbody",
    );
    const list = await loadAgentType("list");
    expect(list.autothreshold).toEqual([40, 20, 10]);
    const listErrors = await validateAllAgentTypes();
    expect(listErrors.some((e) => e.startsWith("list.md:"))).toBe(false);
  });

  test("inherits autoprompt and autothreshold across inherits: chain and honors empty-string inherit", async () => {
    await Bun.write(
      join(typesDir, "parent.md"),
      "---\nname: parent\nautoprompt: Parent {CONTEXT}%\nautothreshold: 50,25\n---\nparent body",
    );
    await Bun.write(
      join(typesDir, "child-override.md"),
      "---\nname: child-override\ninherits: parent\nautothreshold: 30,10\n---\nchild body",
    );
    await Bun.write(
      join(typesDir, "child-blank.md"),
      "---\nname: child-blank\ninherits: parent\nautoprompt:\nautothreshold:\n---\nchild body",
    );

    const childOverride = await loadAgentType("child-override");
    expect(childOverride.autoprompt).toBe("Parent {CONTEXT}%");
    expect(childOverride.autothreshold).toEqual([30, 10]);

    const childBlank = await loadAgentType("child-blank");
    expect(childBlank.autoprompt).toBe("Parent {CONTEXT}%");
    expect(childBlank.autothreshold).toEqual([50, 25]);
  });

  test("validateAllAgentTypes accepts valid autoprompt/autothreshold and rejects invalid values", async () => {
    await Bun.write(
      join(typesDir, "good.md"),
      "---\nname: good\nautoprompt: You have {CONTEXT}% left\nautothreshold: 50,30,20,10\n---\n",
    );
    await Bun.write(
      join(typesDir, "bad-prompt.md"),
      "---\nname: bad-prompt\nautoprompt: 42\n---\n",
    );
    await Bun.write(
      join(typesDir, "bad-block-prompt.md"),
      "---\nname: bad-block-prompt\nautoprompt: |\n  Wrap up at {CONTEXT}%\nautothreshold: 50\n---\n",
    );
    await Bun.write(
      join(typesDir, "bad-block-indent.md"),
      "---\nname: bad-block-indent\nautoprompt: |2-\n  Wrap up at {CONTEXT}%\nautothreshold: 50\n---\n",
    );
    await Bun.write(
      join(typesDir, "bad-block-comment.md"),
      "---\nname: bad-block-comment\nautoprompt: >- # fold\n  Wrap up at {CONTEXT}%\nautothreshold: 50\n---\n",
    );
    await Bun.write(
      join(typesDir, "bad-threshold-range.md"),
      "---\nname: bad-threshold-range\nautothreshold: 50,150\n---\n",
    );
    await Bun.write(
      join(typesDir, "bad-threshold-text.md"),
      "---\nname: bad-threshold-text\nautothreshold: 50,soon\n---\n",
    );

    const errors = await validateAllAgentTypes();
    expect(errors.some((e) => e.startsWith("good.md:"))).toBe(false);
    expect(errors.some((e) => e.includes("bad-prompt.md: autoprompt must be a string"))).toBe(true);
    expect(errors.some((e) => e.includes("bad-block-prompt.md: autoprompt must be a single-line string"))).toBe(true);
    expect((await loadAgentType("bad-block-prompt")).autoprompt).toBeUndefined();
    expect(errors.some((e) => e.includes("bad-block-indent.md: autoprompt must be a single-line string"))).toBe(true);
    expect((await loadAgentType("bad-block-indent")).autoprompt).toBeUndefined();
    expect(errors.some((e) => e.includes("bad-block-comment.md: autoprompt must be a single-line string"))).toBe(true);
    expect((await loadAgentType("bad-block-comment")).autoprompt).toBeUndefined();
    expect(errors.some((e) => e.includes("bad-threshold-range.md:") && e.includes("between 0 and 100"))).toBe(true);
    expect(errors.some((e) => e.includes("bad-threshold-text.md:") && e.includes("between 0 and 100"))).toBe(true);
  });

  test("ib show-type displays AUTOPROMPT and AUTOTHRESHOLD", async () => {
    await Bun.write(
      join(typesDir, "custom.md"),
      "---\nname: custom\nautoprompt: Notice: {CONTEXT}% left\nautothreshold: 50,30,10\n---\nhello",
    );
    const { stdout, exitCode } = await runInertEntryPoint("index.ts", ["show-type", "custom"], { home: tempHome });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("AUTOPROMPT: Notice: {CONTEXT}% left");
    expect(stdout).toContain("AUTOTHRESHOLD: 50, 30, 10");
  });
});
