import { test, expect, beforeEach, afterEach, describe, spyOn } from "bun:test";
import { runConfigCommand } from "./config-command";
import { setUserConfigPath, resetUserConfigPath, writeConfig, CONFIG_KEYS } from "./config";
import { join } from "path";
import { mkdtemp, rm, mkdir } from "fs/promises";
import { tmpdir } from "os";

let tmpDir: string;
let cfgDir: string;
let cfgPath: string;

let exitSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "config-cmd-test-"));
  cfgDir = join(tmpDir, ".itsybitsy");
  cfgPath = join(cfgDir, "config.json");
  await mkdir(cfgDir, { recursive: true });
  setUserConfigPath(cfgPath);

  exitSpy = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("EXIT");
  });
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  resetUserConfigPath();
  exitSpy.mockRestore();
  logSpy.mockRestore();
  errorSpy.mockRestore();
  await rm(tmpDir, { recursive: true, force: true });
});

function logged(): string {
  return logSpy.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
}

function errored(): string {
  return errorSpy.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
}

// ── help ──

describe("config help", () => {
  test("no subcommand shows help", async () => {
    await runConfigCommand([]);
    expect(logged()).toContain("ib config");
    expect(logged()).toContain("Subcommands:");
  });

  test("help subcommand shows help", async () => {
    await runConfigCommand(["help"]);
    expect(logged()).toContain("ib config");
  });

  test("-h shows help", async () => {
    await runConfigCommand(["-h"]);
    expect(logged()).toContain("ib config");
  });

  test("--help shows help", async () => {
    await runConfigCommand(["--help"]);
    expect(logged()).toContain("ib config");
  });
});

// ── unknown subcommand ──

describe("unknown subcommand", () => {
  test("exits with error", async () => {
    await expect(runConfigCommand(["bogus"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown subcommand 'bogus'");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

// ── list ──

describe("config list", () => {
  test("lists all keys with defaults", async () => {
    await runConfigCommand(["list"]);
    const output = logged();
    expect(output).toContain("maxAgents = 10 (default)");
    expect(output).toContain("model = claude:opus (default)");
    expect(output).toContain("autoCompactThreshold = (unset)");
    // Permission list keys have all been removed from CONFIG_KEYS and now live in
    // ~/.itsybitsy/agent-types/*.md frontmatter.
    expect(output).not.toContain("permissions.repo.allow");
    expect(output).not.toContain("permissions.all.allow");
    expect(output).not.toContain("permissions.coordinator.allow");
    // Legend line
    expect(output).toContain("Sources:");
  });

  test("ls alias works", async () => {
    await runConfigCommand(["ls"]);
    expect(logged()).toContain("maxAgents");
  });

  test("shows user values", async () => {
    await Bun.write(cfgPath, JSON.stringify({ model: "sonnet", maxAgents: 5 }));
    await runConfigCommand(["list"]);
    const output = logged();
    expect(output).toContain("model = sonnet (user)");
    expect(output).toContain("maxAgents = 5 (user)");
    expect(output).toContain("createPullRequests = false (default)");
  });

  test("masks configured Fugu API keys", async () => {
    await Bun.write(cfgPath, JSON.stringify({ providers: { fugu: { api_key: "fish_secret" } } }));
    await runConfigCommand(["list"]);
    expect(logged()).toContain("providers.fugu.api_key = (configured) (user)");
    expect(logged()).not.toContain("fish_secret");
  });

  test("masks a configured Telegram bot token", async () => {
    await Bun.write(cfgPath, JSON.stringify({ channels: { telegram: { bot_token: "123:telegram_secret" } } }));
    await runConfigCommand(["list"]);
    expect(logged()).toContain("channels.telegram.bot_token = (configured) (user)");
    expect(logged()).not.toContain("telegram_secret");
  });

  // A new string key fails here until it is marked `sensitive` in CONFIG_KEYS or
  // added below as safe to print, so a new credential cannot leak unnoticed.
  test("prints the value of a string key only if it is known to be safe", async () => {
    const safeToPrint = ["user.name", "model", "effort", "externalDiffTool", "coordinator.remoteControlName", "repos.cloneRoot"];
    const stringKeys = CONFIG_KEYS.filter((def) => def.type === "string" || def.type === "string[]");
    for (const def of stringKeys) {
      const value = `canary-${def.key}`;
      await writeConfig(cfgPath, def.key, def.type === "string[]" ? [value] : value);
    }
    await runConfigCommand(["list"]);
    const output = logged();
    const printed = stringKeys.map((def) => def.key).filter((key) => output.includes(`canary-${key}`));
    expect(printed.sort()).toEqual(safeToPrint.sort());
  });

  test("lists all CONFIG_KEYS entries", async () => {
    await runConfigCommand(["list"]);
    const output = logged();
    for (const def of CONFIG_KEYS) {
      expect(output).toContain(def.key);
    }
  });
});

// ── get ──

describe("config get", () => {
  test("gets default value", async () => {
    await runConfigCommand(["get", "maxAgents"]);
    expect(logged()).toBe("10");
  });

  test("gets user value", async () => {
    await Bun.write(cfgPath, JSON.stringify({ maxAgents: 42 }));
    await runConfigCommand(["get", "maxAgents"]);
    expect(logged()).toBe("42");
  });

  test("gets string value", async () => {
    await Bun.write(cfgPath, JSON.stringify({ model: "sonnet" }));
    await runConfigCommand(["get", "model"]);
    expect(logged()).toBe("sonnet");
  });

  test("gets boolean value", async () => {
    await runConfigCommand(["get", "createPullRequests"]);
    expect(logged()).toBe("false");
  });

  test("rejects array-style permission keys as unknown (moved to _all.md / _non_coordinator.md)", async () => {
    await expect(runConfigCommand(["get", "permissions.repo.allow"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'permissions.repo.allow'");
    errorSpy.mockClear();
    await expect(runConfigCommand(["get", "permissions.all.allow"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'permissions.all.allow'");
  });

  test("unset key prints empty string", async () => {
    await runConfigCommand(["get", "autoCompactThreshold"]);
    expect(logged()).toBe("");
  });

  test("missing key argument exits with error", async () => {
    await expect(runConfigCommand(["get"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("key required");
    expect(errored()).toContain("Available keys:");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  test("unknown key exits with error", async () => {
    await expect(runConfigCommand(["get", "nonexistent"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'nonexistent'");
    expect(errored()).toContain("Available keys:");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

// ── set ──

describe("config set", () => {
  test("sets number value", async () => {
    await runConfigCommand(["set", "maxAgents", "5"]);
    expect(logged()).toBe("Set maxAgents = 5");
    const data = await Bun.file(cfgPath).json();
    expect(data.maxAgents).toBe(5);
  });

  test("sets boolean true", async () => {
    await runConfigCommand(["set", "createPullRequests", "true"]);
    expect(logged()).toBe("Set createPullRequests = true");
    const data = await Bun.file(cfgPath).json();
    expect(data.createPullRequests).toBe(true);
  });

  test("sets boolean false", async () => {
    await runConfigCommand(["set", "createPullRequests", "false"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.createPullRequests).toBe(false);
  });

  test("sets string value", async () => {
    await runConfigCommand(["set", "model", "claude:sonnet"]);
    expect(logged()).toBe("Set model = claude:sonnet");
    const data = await Bun.file(cfgPath).json();
    expect(data.model).toBe("claude:sonnet");
  });

  test("sets nested key", async () => {
    await runConfigCommand(["set", "hooks.injectStatus", "false"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.hooks.injectStatus).toBe(false);
  });

  test("creates config file and directory", async () => {
    const newDir = join(tmpDir, "new", ".itsybitsy");
    const newPath = join(newDir, "config.json");
    setUserConfigPath(newPath);
    await runConfigCommand(["set", "maxAgents", "3"]);
    const data = await Bun.file(newPath).json();
    expect(data.maxAgents).toBe(3);
  });

  test("preserves existing config values", async () => {
    await Bun.write(cfgPath, JSON.stringify({ model: "opus" }));
    await runConfigCommand(["set", "maxAgents", "7"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.model).toBe("opus");
    expect(data.maxAgents).toBe(7);
  });

  test("rejects invalid number", async () => {
    await expect(runConfigCommand(["set", "maxAgents", "abc"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'maxAgents' must be a number, got 'abc'");
  });

  test("rejects negative number", async () => {
    await expect(runConfigCommand(["set", "maxAgents", "-1"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'maxAgents' must be a number, got '-1'");
  });

  test("rejects float number", async () => {
    await expect(runConfigCommand(["set", "maxAgents", "3.5"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'maxAgents' must be a number, got '3.5'");
  });

  test("rejects invalid boolean", async () => {
    await expect(runConfigCommand(["set", "createPullRequests", "yes"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'createPullRequests' must be true or false, got 'yes'");
  });

  test("rejects bare model name (D1/D5: must be qualified <cli>:<model>)", async () => {
    await expect(runConfigCommand(["set", "model", "opus"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'model' must be a qualified '<cli>:<model>' string");
  });

  test("rejects unknown CLI (D6: hard-reject)", async () => {
    await expect(runConfigCommand(["set", "model", "gemini:foo"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown CLI 'gemini'");
  });

  test("rejects deprecated permissions.repo.allow as unknown key (moved to _non_coordinator.md)", async () => {
    await expect(runConfigCommand(["set", "permissions.repo.allow", "foo"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'permissions.repo.allow'");
  });

  test("rejects deprecated permissions.all.allow as unknown key (moved to _all.md)", async () => {
    await expect(runConfigCommand(["set", "permissions.all.allow", "foo"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'permissions.all.allow'");
  });

  test("rejects deprecated permissions.coordinator.allow as unknown key", async () => {
    await expect(runConfigCommand(["set", "permissions.coordinator.allow", "foo"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'permissions.coordinator.allow'");
  });

  test("rejects unknown key", async () => {
    await expect(runConfigCommand(["set", "unknown", "val"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'unknown'");
  });

  test("missing key and value exits with error", async () => {
    await expect(runConfigCommand(["set"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("key and value required");
  });

  test("missing value exits with error", async () => {
    await expect(runConfigCommand(["set", "maxAgents"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("key and value required");
  });
});

// ── add ──

// NOTE: With the move of all permission lists to ~/.itsybitsy/agent-types/*.md
// files, CONFIG_KEYS no longer has any string[] (array) entries. The `add`/`remove`
// subcommands remain in the CLI but exercise an empty ARRAY_KEYS list, so every
// key request is rejected as non-array.
describe("config add", () => {
  test("rejects non-array scalar key", async () => {
    await expect(runConfigCommand(["add", "model", "opus"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("not an array key");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  test("missing key and value exits with error", async () => {
    await expect(runConfigCommand(["add"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("key and value required");
  });

  test("rejects deprecated permissions.repo.allow as non-array key (moved to _non_coordinator.md)", async () => {
    await expect(runConfigCommand(["add", "permissions.repo.allow", "Bash(*)"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'permissions.repo.allow' is not an array key.");
  });

  test("rejects deprecated permissions.all.deny as non-array key (moved to _all.md)", async () => {
    await expect(runConfigCommand(["add", "permissions.all.deny", "Write"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'permissions.all.deny' is not an array key.");
  });

  test("rejects deprecated permissions.coordinator.allow as non-array key", async () => {
    await expect(runConfigCommand(["add", "permissions.coordinator.allow", "Bash(*)"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'permissions.coordinator.allow' is not an array key.");
  });
});

// ── remove ──

// NOTE: CONFIG_KEYS has no array entries after permissions moved to .md files,
// so `remove` rejects every key as non-array.
describe("config remove", () => {
  test("rejects non-array scalar key", async () => {
    await expect(runConfigCommand(["remove", "model", "opus"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("not an array key");
  });

  test("missing arguments exits with error", async () => {
    await expect(runConfigCommand(["remove"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("key and value required");
  });

  test("rejects deprecated permissions.repo.allow as non-array key", async () => {
    await expect(runConfigCommand(["remove", "permissions.repo.allow", "X"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'permissions.repo.allow' is not an array key.");
  });
});

// ── unset ──

describe("config unset", () => {
  test("unsets an existing key", async () => {
    await Bun.write(cfgPath, JSON.stringify({ model: "sonnet", maxAgents: 5 }));
    await runConfigCommand(["unset", "model"]);
    expect(logged()).toBe("Unset model (reverted to default)");
    const data = await Bun.file(cfgPath).json();
    expect(data.model).toBeUndefined();
    expect(data.maxAgents).toBe(5);
  });

  test("unsets nested key", async () => {
    await Bun.write(cfgPath, JSON.stringify({ hooks: { injectStatus: false, statusVisible: true } }));
    await runConfigCommand(["unset", "hooks.injectStatus"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.hooks.injectStatus).toBeUndefined();
    expect(data.hooks.statusVisible).toBe(true);
  });

  test("rejects unset of deprecated permissions.repo.allow as unknown key", async () => {
    // permissions.repo.* now lives in ~/.itsybitsy/agent-types/_non_coordinator.md,
    // so `ib config unset` rejects it as an unknown key. Users with the key set
    // in config.json see a deprecation warning at `ib watch` startup instead.
    await Bun.write(cfgPath, JSON.stringify({ permissions: { repo: { allow: ["Bash(*)"] } } }));
    await expect(runConfigCommand(["unset", "permissions.repo.allow"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'permissions.repo.allow'");
  });

  test("key not set prints message", async () => {
    await Bun.write(cfgPath, JSON.stringify({}));
    await runConfigCommand(["unset", "model"]);
    expect(logged()).toBe("Key 'model' is not set");
  });

  test("config file not found exits with error", async () => {
    const missingPath = join(tmpDir, "missing", "config.json");
    setUserConfigPath(missingPath);
    await expect(runConfigCommand(["unset", "model"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Config file not found");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  test("unknown key exits with error", async () => {
    await Bun.write(cfgPath, JSON.stringify({}));
    await expect(runConfigCommand(["unset", "bogus"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("Unknown config key: 'bogus'");
  });

  test("missing key exits with error", async () => {
    await expect(runConfigCommand(["unset"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("key required");
  });
});

// ── edge cases ──

describe("edge cases", () => {
  test("set number zero", async () => {
    await runConfigCommand(["set", "maxAgents", "0"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.maxAgents).toBe(0);
  });

  test("set externalDiffTool (string with no model validation)", async () => {
    await runConfigCommand(["set", "externalDiffTool", "delta"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.externalDiffTool).toBe("delta");
  });

  test("add of deprecated permissions key is rejected (moved to .md files)", async () => {
    // After the permission-list migration, no array keys remain in CONFIG_KEYS,
    // so `ib config add` no longer supports any permission-list key.
    await expect(runConfigCommand(["add", "permissions.repo.allow", "Bash(*)"])).rejects.toThrow("EXIT");
    expect(errored()).toContain("'permissions.repo.allow' is not an array key.");
  });

  test("set overwrites previous value", async () => {
    await runConfigCommand(["set", "maxAgents", "5"]);
    logSpy.mockClear();
    await runConfigCommand(["set", "maxAgents", "10"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.maxAgents).toBe(10);
  });

  test("set all valid qualified models (claude + codex)", async () => {
    const models = [
      "claude:sonnet",
      "claude:opus",
      "claude:haiku",
      "claude:claude-opus-4-7",
      "codex:gpt-5.1-codex",
      "codex:o3-mini",
    ];
    for (const model of models) {
      logSpy.mockClear();
      await runConfigCommand(["set", "model", model]);
      expect(logged()).toBe(`Set model = ${model}`);
    }
  });

  test("set autoCompactThreshold", async () => {
    await runConfigCommand(["set", "autoCompactThreshold", "80"]);
    const data = await Bun.file(cfgPath).json();
    expect(data.autoCompactThreshold).toBe(80);
  });
});


test("unset refuses the default message budget when the stored file budget is larger", async () => {
  const { createCliFixture } = await import("./test-cli-runner");
  const fixture = await createCliFixture();
  try {
    const file = join(fixture.home, ".itsybitsy/config.json");
    const original = JSON.stringify({ peering: { attachments: { maxFileMB: 4096, maxMessageMB: 8192 } } });
    await Bun.write(file, original);
    const run = await fixture.run(["config", "unset", "peering.attachments.maxMessageMB"]);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("maxFileMB (4096)");
    expect(run.stderr).toContain("default 2048");
    expect(await Bun.file(file).text()).toBe(original);
  } finally {
    await fixture.cleanup();
  }
});
