import { fixtureProcessAncestry } from "./test-utils";
import type { ProcessRecord } from "./process-table";
/**
 * Test-only CLI entry point. Launched by src/test-cli-runner.ts; nothing in
 * production imports it, and it is not part of the `ib` binary.
 *
 * A CLI test runs in its own process, so the `bun test` preload and in-process
 * mocks do not reach it, and neither a temporary cwd nor a temporary HOME is
 * enough: the caller check reads the OS account's registry (`userInfo()`, not
 * HOME) and the real process ancestry, and sandbox routing asks the kernel. Left
 * alone, a parsing test run by a sandboxed agent identified that real agent and
 * asked its real watchdog to spawn. So before main() runs this driver:
 *
 *   - blocks every external effect a CLI route can reach (processes, signals,
 *     network). A blocked attempt is logged for the runner and then thrown:
 *     production code that swallows the error cannot turn it into a pass;
 *   - answers isSandboxedProcess() from the test's config;
 *   - runs the real caller algorithm against the fixture registry and the
 *     test's ancestry, so routing is real and its evidence is not;
 *   - reports no tmux sessions, so looking up an agent does not read real tmux;
 *   - makes each `cliActions` handler refuse unless the test named it: "record"
 *     to assert what the parser produced, "real" to run the handler itself.
 *
 * Production modules load through dynamic import after the guards go in, because
 * SpawnContext captures `Bun.spawn` when its module loads. Static imports here
 * are limited to node builtins and types.
 */

import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import type { cliActions } from "./index";

/** Read only by this file. Production code never looks at it (test-isolation test). */
export const CLI_DRIVER_CONFIG_ENV = "IB_TEST_CLI_DRIVER_CONFIG";

/** Process-table evidence shared by an isolated CLI and its fixture watchdog. */
export const fixtureProcessStart = (pid: number) => 1_700_000_000 + pid;

export type CliActionName = keyof typeof cliActions;
export type CliActionMode = "record" | "real";

export interface CliAncestry {
  systemPanePid?: number;
  localSystemPanePid?: number;
  systemClaudePid?: number;
  tmuxSession?: string;
  paneStartCommand?: string;
  denyProcessProbe?: boolean;
  terminal?: "human" | "tmux" | "agent";
  sendTTY?: "stdout" | "stderr" | "controlling";
  /** The pid the caller check starts from. */
  pid: number;
  /** [pid, parent pid] pairs, from the process snapshot. */
  parents: [number, number][];
  /** The answer to "is this recorded CLI process still the same process?". */
  identityCurrent: boolean;
}

export interface CliDriverConfig {
  /** The cwd and HOME this process must have been started with. */
  cwd: string;
  home: string;
  accountHome?: string;
  /** Receives context.json, actions.jsonl and violations.jsonl. */
  logDir: string;
  /** What isSandboxedProcess() answers. */
  sandboxed: boolean;
  deniedRepoRoot?: string;
  /** Handlers the test expects to be reached. Any other handler refuses. */
  actions: Partial<Record<CliActionName, CliActionMode>>;
  /** Argv prefixes that may really run. Empty unless a test owns the command. */
  allowedProcesses: string[][];
  /** Observations for the caller check. Without them, reading ancestry is a violation. */
  ancestry?: CliAncestry;
  /** Production waits to shorten (see IsolatedCliOptions). */
  waits?: { telegramResultMs?: number; peerClaimMs?: number; lookFollowMs?: number };
}

/** What the driver saw of its own launch. */
export interface CliDriverContext {
  cwd: string;
  home: string;
  entry: string;
  execPath: string;
  envKeys: string[];
}

export interface RecordedCliAction {
  name: CliActionName;
  args: unknown[];
}

export interface CliViolation {
  kind: "process" | "signal" | "network" | "action" | "process-ancestry";
  detail: unknown;
}

function installExternalGuards(config: CliDriverConfig, block: (violation: CliViolation) => never): void {
  const argvOf = (first: unknown): string[] => {
    const cmd = Array.isArray(first) ? first : (first as { cmd?: unknown[] } | undefined)?.cmd ?? [];
    return (cmd as unknown[]).map(String);
  };
  const allowed = (argv: string[]) =>
    config.allowedProcesses.some((prefix) => prefix.every((token, index) => argv[index] === token));
  const realSpawn = Bun.spawn as (...spawnArgs: unknown[]) => unknown;
  const realSpawnSync = Bun.spawnSync as (...spawnArgs: unknown[]) => unknown;
  const realKill = process.kill.bind(process);

  // A fixture has no tmux server. Session probes and the coordinator pane
  // capture used by ib list return the same failure as a missing server.
  const probesTmux = (argv: string[]) => argv[0] === "tmux" && (
    argv[1] === "list-sessions" || argv[1] === "has-session" ||
    (argv[1] === "capture-pane" && argv[2] === "-t" && argv[3] === "=ib-coordinator:")
  );

  Object.assign(Bun, {
    spawn: (...spawnArgs: unknown[]) => {
      const argv = argvOf(spawnArgs[0]);
      if (probesTmux(argv)) {
        return { stdout: new Blob([]).stream(), stderr: new Blob([]).stream(), exited: Promise.resolve(1), exitCode: 1, kill: () => {} };
      }
      if (argv.length === 6 && argv[0] === "tmux" && argv[1] === "display-message" && argv[2] === "-p" &&
          argv[3] === "-t" && argv[4] === process.env.TMUX_PANE && argv[5] === "#{session_name}\t#{pane_start_command}") {
        const name = config.ancestry?.tmuxSession;
        const exitCode = name ? 0 : 1;
        const stdout = name ? name + "\t" + (config.ancestry?.paneStartCommand ?? "") + "\n" : "";
        return { stdout: new Blob([stdout]).stream(), stderr: null, exited: Promise.resolve(exitCode), exitCode, kill: () => {} };
      }
      if (!allowed(argv)) block({ kind: "process", detail: { argv } });
      return realSpawn(...spawnArgs);
    },
    spawnSync: (...spawnArgs: unknown[]) => {
      const argv = argvOf(spawnArgs[0]);
      if (!allowed(argv)) block({ kind: "process", detail: { argv } });
      return realSpawnSync(...spawnArgs);
    },
    connect: (options: unknown) => block({ kind: "network", detail: { api: "Bun.connect", options } }),
    listen: (options: unknown) => block({ kind: "network", detail: { api: "Bun.listen", options } }),
  });
  Object.assign(globalThis, {
    fetch: (input: unknown) => block({ kind: "network", detail: { api: "fetch", url: String(input) } }),
  });
  // Signal 0 only asks whether a process exists; hasLiveWatchdog depends on it.
  process.kill = ((pid: number, signal?: string | number) => {
    if (signal !== 0) block({ kind: "signal", detail: { pid, signal: signal ?? "SIGTERM" } });
    return realKill(pid, 0);
  }) as typeof process.kill;
}

async function installFixtureCallerEvidence(config: CliDriverConfig, block: (violation: CliViolation) => never): Promise<void> {
  const { resolveDashboardCaller, resolveNoWorktreeCaller } = await import("./no-worktree-caller");
  const { setNewAgentNoWorktreeCallerResolver } = await import("./ib-commands");
  const { setBoundNoWorktreeCallerResolver, setNoWorktreeRepoRootsLoader } = await import("./hooks/agent-context");

  if (!config.sandboxed || config.ancestry?.denyProcessProbe) {
    const { processStartEpochSecondsCtx } = await import("./agents");
    processStartEpochSecondsCtx.set(pid => pid === process.pid ? fixtureProcessStart(pid) : null);
  }
  const { stateChildPidsCtx, stateProcessCommandCtx, stateProcessListCtx } = await import("./state-command");
  stateChildPidsCtx.set(async () => []);
  stateProcessCommandCtx.set(async () => null);
  stateProcessListCtx.set(async () => []);
  const ancestry = (): CliAncestry => config.ancestry ?? block({ kind: "process-ancestry", detail: {} });
  const resolver: Parameters<typeof setNewAgentNoWorktreeCallerResolver>[0] = (cwd, options) => resolveNoWorktreeCaller(cwd, {
    ...options,
    registryHome: config.accountHome ?? config.home,
    pid: config.ancestry?.pid,
    readParents: () => {
      if (ancestry().denyProcessProbe) throw new Error("fixture denied process ancestry");
      return new Map(ancestry().parents);
    },
    identityCurrent: () => ancestry().identityCurrent,
  });
  const { remoteCliCaller } = await import("./peers/peer-outbox");
  const { localCliCaller } = await import("./peers/send-caller");
  const { humanSendTerminalDenial, remoteStartDenialAtStartup, isLocalSystemPaneCaller, isSystemPaneCaller, localPeerOperatorDenial } = await import("./peers/remote-start-caller");
  const terminalInput = (): NonNullable<Parameters<typeof humanSendTerminalDenial>[0]> => {
    const terminal = config.ancestry?.terminal;
    return {
      pid: 300, cwd: config.cwd, stdinTTY: terminal !== undefined,
      stdoutTTY: terminal !== undefined && (config.ancestry?.sendTTY ?? "stdout") === "stdout",
      stderrTTY: terminal !== undefined && config.ancestry?.sendTTY === "stderr",
      hasControllingTerminal: async () => terminal !== undefined && config.ancestry?.sendTTY === "controlling",
      env: terminal === "tmux" || config.ancestry?.tmuxSession ? { TMUX: "/tmp/test" } : {},
      processes: fixtureProcessAncestry(async () => config.ancestry?.denyProcessProbe ? null : new Map([
        [300, { pid: 300, ppid: 1, started: 1_795_262_460, name: "fixture", argv0: terminal === "agent" ? "codex" : "bash" }],
        [1, { pid: 1, ppid: 0, started: 1_795_262_460, name: "launchd", argv0: "/sbin/launchd" }],
      ])),
      resolveCaller: (cwd, ancestors, options) => resolveDashboardCaller(cwd, ancestors, { ...options, registryHome: config.accountHome ?? config.home }),
    };
  };
  remoteCliCaller.humanDenial = (_input, mode) => humanSendTerminalDenial(terminalInput(), mode);
  const { lifecycleCliCaller } = await import("./peers/cli-lifecycle");
  lifecycleCliCaller.denial = () => remoteStartDenialAtStartup(terminalInput());
  const systemAncestry = fixtureProcessAncestry(async () => new Map<number, ProcessRecord>([
    ...ancestry().parents.map(([pid, ppid]) => {
      const name = pid === ancestry().systemClaudePid ? "claude" : "bash";
      return [pid, { pid, ppid, started: 1_795_262_460, name, argv0: name }] as const;
    }),
    [1, { pid: 1, ppid: 0, started: 1_795_262_460, name: "launchd", argv0: "/sbin/launchd" }],
  ]));
  const registeredSystemPane = async () => config.ancestry?.systemPanePid ?? null;
  remoteCliCaller.isSystem = async () => !!config.ancestry?.systemPanePid &&
    isSystemPaneCaller(ancestry().pid, registeredSystemPane, systemAncestry);
  localCliCaller.isSystem = () => isLocalSystemPaneCaller(config.ancestry?.pid ?? 300, registeredSystemPane,
    async () => config.ancestry?.localSystemPanePid ?? null, systemAncestry);
  localCliCaller.peerOperatorDenial = () => localPeerOperatorDenial(terminalInput());
  setNewAgentNoWorktreeCallerResolver(resolver);
  setBoundNoWorktreeCallerResolver(resolver);
  setNoWorktreeRepoRootsLoader(async () => {
    const registry = join(config.home, ".itsybitsy", "repos.json");
    if (!existsSync(registry)) return [];
    return (JSON.parse(readFileSync(registry, "utf-8")).repos as { path: string }[]).map((repo) => repo.path);
  });
}

async function runDriver(): Promise<void> {
  const encoded = process.env[CLI_DRIVER_CONFIG_ENV];
  if (!encoded) {
    console.error(`test-cli-driver: ${CLI_DRIVER_CONFIG_ENV} is not set; start this through test-cli-runner.ts`);
    process.exit(2);
  }
  const config = JSON.parse(encoded) as CliDriverConfig;
  const cwd = realpathSync(process.cwd());
  if (cwd !== config.cwd || process.env.HOME !== config.home) {
    console.error(`test-cli-driver: started outside its fixture (cwd ${cwd}, HOME ${process.env.HOME})`);
    process.exit(2);
  }

  const context: CliDriverContext = {
    cwd,
    home: config.home,
    entry: import.meta.path,
    execPath: process.execPath,
    envKeys: Object.keys(process.env).sort(),
  };
  writeFileSync(join(config.logDir, "context.json"), JSON.stringify(context));

  const block = (violation: CliViolation): never => {
    appendFileSync(join(config.logDir, "violations.jsonl"), `${JSON.stringify(violation)}\n`);
    throw new Error(`test-cli-driver blocked ${violation.kind}: ${JSON.stringify(violation.detail)}`);
  };
  installExternalGuards(config, block);
  (await import("./peers/local-attachments")).localAttachmentVolume.set(config.home);
  const { setUserHome } = await import("./home");
  setUserHome(config.home, config.accountHome);

  const { setSandboxedProcessOverride } = await import("./sandbox-detect");
  setSandboxedProcessOverride(() => config.sandboxed);
  if (config.deniedRepoRoot) {
    const fs = await import("fs/promises");
    const { spyOn } = await import("bun:test");
    const realpath = fs.realpath;
    spyOn(fs, "realpath").mockImplementation((async (path: string) => {
      if (path === config.deniedRepoRoot) throw Object.assign(new Error("fixture denied repo root"), { code: "EPERM" });
      return realpath(path);
    }) as typeof realpath);
  }
  await installFixtureCallerEvidence(config, block);
  if (config.waits?.telegramResultMs !== undefined) (await import("./ib-commands")).telegramResultWaitCtx.set(config.waits.telegramResultMs);
  if (config.waits?.peerClaimMs !== undefined) (await import("./peers/peer-outbox")).peerClaimWindowCtx.set(config.waits.peerClaimMs);
  if (config.waits?.lookFollowMs !== undefined) (await import("./look-broker")).lookFollowIntervalCtx.set(config.waits.lookFollowMs);

  const { cliActions: actions, main } = await import("./index");
  for (const name of Object.keys(actions) as CliActionName[]) {
    const mode = config.actions[name];
    if (mode === "real") continue;
    const replacement = async (...args: unknown[]) => {
      if (mode !== "record") block({ kind: "action", detail: { name, args } });
      appendFileSync(join(config.logDir, "actions.jsonl"), `${JSON.stringify({ name, args })}\n`);
      return { ok: true, exitCode: 0, stdout: `recorded ${name}`, stderr: "" };
    };
    Object.assign(actions, { [name]: replacement });
  }

  await main();
}

if (import.meta.main) {
  runDriver().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
