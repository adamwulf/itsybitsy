import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, opendir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { sealDir } from "./agent-seal";
import type { Agent } from "./agents";
import { diffAgent, diffStatusSpawnCtx, mergeCheckAgent, statusAgent, type DiffStatusRunner, type IbCommandResult } from "./ib-commands";
import { runBoundedGitRead, type BoundedGit } from "./peers/agent-reads";
import { pinnedPath, readBoundedRegularFile, withPinnedDirectory, withPinnedRegularFile } from "./pinned-directory";
import { brokerAgentDirectory } from "./read-broker-context";
import { brokerFail } from "./spawn-broker";
import type { SpawnFn } from "./types";
import { isValidPeerSenderIdSegment } from "./validation";

type GitInspection = { op: "diff"; stat: boolean } | { op: "status" | "merge-check" };

const MAX_GIT_BYTES = 4 * 1024 * 1024;
const MAX_OBJECT_FILES = 25_000;
const MAX_COPIED_BYTES = 512 * 1024 * 1024;
const GIT_DEADLINE_MS = 15_000;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const REF_COMPONENT = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;

function usableHeadRef(ref: string): boolean {
  return ref.startsWith("refs/heads/") && ref.slice(11).split("/").every(part =>
    REF_COMPONENT.test(part) && !part.includes("..") && !part.endsWith(".lock") && !part.endsWith("."));
}

async function readGitFile(path: string, limit: number): Promise<string> {
  return withPinnedDirectory(dirname(path), false, async dir =>
    (await readBoundedRegularFile(join(dir, basename(path)), limit)).text);
}

function optionalGitFile(path: string, limit: number): Promise<string | undefined> {
  return readGitFile(path, limit).catch(err => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  });
}

async function resolveGitDirectories(repo: string, worktree: string, gitPointer: string) {
  const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(gitPointer)?.[1];
  const common = join(repo, ".git");
  const gitDir = pointer && resolve(worktree, pointer);
  if (!gitDir || dirname(gitDir) !== join(common, "worktrees")) throw new Error("Checkout has no verified Git worktree pointer");
  const backlink = (await readGitFile(join(gitDir, "gitdir"), 4096)).trim();
  const commonLink = (await readGitFile(join(gitDir, "commondir"), 4096)).trim();
  if (resolve(gitDir, backlink) !== join(worktree, ".git") || resolve(gitDir, commonLink) !== common) {
    throw new Error("Checkout Git worktree backlink or common directory does not match");
  }
  return { gitDir, common };
}

/** Isolate object reads from alternates, arbitrary Git configuration and
 * live repository writes. Use CoW snapshots where the platform supports
 * them, otherwise charge the copy to the operation's byte budget. */
async function snapshotObjects(source: string, target: string, signal: AbortSignal) {
  let files = 0;
  let copied = 0;
  await mkdir(target);
  await withPinnedDirectory(source, false, async root => {
    for await (const group of await opendir(root)) {
      signal.throwIfAborted();
      const pack = group.name === "pack";
      if (!pack && !/^[a-f0-9]{2}$/.test(group.name)) continue;
      if (!group.isDirectory()) throw new Error("Git object directory is not a physical directory");
      const dest = join(target, group.name);
      await mkdir(dest);
      await withPinnedDirectory(join(source, group.name), false, async dir => {
        for await (const object of await opendir(dir)) {
          signal.throwIfAborted();
          if (++files > MAX_OBJECT_FILES) throw new Error("Git object snapshot exceeds the entry limit");
          if (!(pack ? /^pack-[a-f0-9]{40,64}\.(?:pack|idx|rev)$/.test(object.name) : /^[a-f0-9]{38,62}$/.test(object.name))) continue;
          const path = join(dir, object.name);
          const destFile = join(dest, object.name);
          await withPinnedRegularFile(path, async (file, info) => {
            const fdPath = await pinnedPath(file);
            try { await copyFile(fdPath, destFile, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL); }
            catch (err) {
              if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
              copied += Number(info.size);
              if (copied > MAX_COPIED_BYTES) throw new Error("Git object snapshot exceeds the copy budget");
              await copyFile(fdPath, destFile, constants.COPYFILE_EXCL);
            }
          });
        }
      });
    }
  });
}

async function snapshotReferences(agent: Agent, common: string, gitDir: string, scratch: string) {
  const head = (await readGitFile(join(gitDir, "HEAD"), 4096)).trim();
  const headRef = head.startsWith("ref: ") ? head.slice(5) : null;
  if (headRef ? !usableHeadRef(headRef) : !OID.test(head)) throw new Error("Invalid worktree HEAD");
  const names = new Set(["refs/heads/main", `refs/heads/agent/${agent.id}`]);
  if (agent.meta.manager) {
    if (!isValidPeerSenderIdSegment(agent.meta.manager)) throw new Error("Invalid parent agent branch");
    names.add(`refs/heads/agent/${agent.meta.manager}`);
  }
  if (headRef) names.add(headRef);
  const packed = (await optionalGitFile(join(common, "packed-refs"), 8 * 1024 * 1024) ?? "").split("\n");
  for (const name of names) {
    const loose = (await optionalGitFile(join(common, name), 128))?.trim();
    const oid = loose ?? packed.find(row => row.endsWith(` ${name}`))?.split(" ")[0];
    if (oid === undefined) continue;
    if (!OID.test(oid)) throw new Error(`Invalid Git branch reference '${name}'`);
    await Bun.write(join(scratch, name), `${oid}\n`);
  }
  await Bun.write(join(scratch, "HEAD"), `${head}\n`);
  const shallow = await optionalGitFile(join(common, "shallow"), 8 * 1024 * 1024);
  if (shallow !== undefined) await Bun.write(join(scratch, "shallow"), shallow);
}

function privateGitEnv(scratch: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    GIT_DIR: scratch,
    GIT_WORK_TREE: ".",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

async function safeGitRunner(runner: BoundedGit, args: string[], env: NodeJS.ProcessEnv) {
  const result = await runner.runBounded(["git", "--no-pager", ...args], env);
  if (result.cut || result.halted) throw new Error("Git inspection output exceeds its read limit");
  return result;
}

async function configureScratch(scratch: string, common: string, gitDir: string, env: NodeJS.ProcessEnv,
  runner: BoundedGit, mode: GitInspection["op"]) {
  const configs = [await optionalGitFile(join(common, "config"), 256 * 1024), await optionalGitFile(join(gitDir, "config.worktree"), 256 * 1024)];
  let sha256 = false;
  const core = new Map<string, string>();
  for (const config of configs) {
    if (config === undefined) continue;
    const input = join(scratch, "config-to-check");
    await Bun.write(input, config);
    const parsed = await safeGitRunner(runner, ["config", "--no-includes", "--file", input, "--null", "--list"], env);
    if (parsed.exitCode !== 0) throw new Error(`Could not validate Git configuration: ${parsed.stderr || `git exit ${parsed.exitCode}`}`);
    for (const record of parsed.stdout.split("\0")) {
      const [key = "", value] = record.split("\n", 2);
      if (/^(?:include[.A-Z]|extensions\.refstorage|core\.sparsecheckout)/i.test(key) ||
          (mode !== "diff" && /^filter\..+\.(?:clean|smudge|process)$/.test(key)) ||
          (mode === "merge-check" && /^merge\./.test(key))) {
        throw new Error(`Git configuration '${key.slice(0, 128)}' cannot be reproduced safely by the watchdog`);
      }
      if (key === "extensions.objectformat" && value === "sha256") sha256 = true;
      if (["core.filemode", "core.ignorecase", "core.symlinks", "core.precomposeunicode", "core.autocrlf", "core.eol"].includes(key)) {
        const safeValue = value?.toLowerCase() ?? "true";
        const accepted = key === "core.autocrlf" ? ["true", "false", "input"]
          : key === "core.eol" ? ["lf", "crlf", "native"] : ["true", "false"];
        if (!accepted.includes(safeValue)) throw new Error(`Git configuration '${key}' cannot be reproduced safely by the watchdog`);
        core.set(key.slice("core.".length), safeValue);
      }
    }
  }
  const config = `[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n\tfsmonitor = false\n\thooksPath = /dev/null\n` +
    [...core].map(([key, value]) => `\t${key} = ${value}\n`).join("") +
    (sha256 ? "[extensions]\n\tobjectFormat = sha256\n" : "");
  await Bun.write(join(scratch, "config"), config);
}

/** Reuse the normal formatters, while only a private Git repository ever
 * loads configuration, discovers refs or writes objects and index files. */
export async function brokerGitInspection(agent: Agent, request: GitInspection, signal?: AbortSignal): Promise<IbCommandResult> {
  const agentDir = brokerAgentDirectory(agent);
  if (!agentDir || !agent.meta.worktree) return brokerFail(`Agent '${agent.id}' has no worktree`);
  const worktree = join(agentDir, "repo");
  const deadline = AbortSignal.timeout(GIT_DEADLINE_MS);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    return await withPinnedDirectory(worktree, false, async (pinned, handle) => {
      const { text } = await readBoundedRegularFile(join(pinned, ".git"), 4096);
      const { common, gitDir } = await resolveGitDirectories(agent.repoPath, worktree, text);
      if (await optionalGitFile(join(common, "objects", "info", "alternates"), 4096)) throw new Error("Alternate Git object storage is unavailable to the watchdog");
      await withPinnedDirectory(sealDir(), true, async () => {});
      const scratch = await mkdtemp(join(await realpath(sealDir()), "git-read-"));
      const stableWorktree = process.platform === "darwin" ? pinned : `/proc/${process.pid}/fd/${handle.fd}`;
      const env = privateGitEnv(scratch);
      const spawn: SpawnFn = (cmd, opts) => diffStatusSpawnCtx.runner(cmd, { ...opts, stdout: "pipe", stderr: "pipe", cwd: stableWorktree });
      let preparation: Promise<void> | undefined;
      try {
        return await runBoundedGitRead({ maxBytes: MAX_GIT_BYTES, deadlineMs: GIT_DEADLINE_MS }, spawn, lifetime,
          () => new Error("Git inspection timed out"), async runner => {
            const prepare = async () => {
              await configureScratch(scratch, common, gitDir, env, runner, request.op);
              await snapshotObjects(join(common, "objects"), join(scratch, "objects"), lifetime);
              await mkdir(join(scratch, "refs", "heads"), { recursive: true });
              await snapshotReferences(agent, common, gitDir, scratch);
              if (request.op !== "diff") {
                await withPinnedDirectory(gitDir, false, dir => withPinnedRegularFile(join(dir, "index"), async (file, info) => {
                  if (info.size > 128n * 1024n * 1024n) throw new Error("Git index exceeds the read limit");
                  await copyFile(await pinnedPath(file), join(scratch, "index"), constants.COPYFILE_EXCL);
                }));
                const indexed = await safeGitRunner(runner, ["ls-files", "--stage"], env);
                if (indexed.exitCode !== 0) throw new Error(indexed.stderr || "Git index could not be read");
                if (/^160000 /m.test(indexed.stdout)) throw new Error("Submodule status cannot be inspected safely by the watchdog");
              }
            };
            const verbs = request.op === "merge-check"
              ? ["status", "show-ref", "rev-parse", "rev-list", "merge-tree", "log"]
              : ["merge-base", "diff", "log", "status"];
            const run: DiffStatusRunner = async cmd => {
              const permittedPath = cmd[2] === worktree || (request.op === "merge-check" && cmd[2] === agent.repoPath);
              if (cmd[0] !== "git" || cmd[1] !== "-C" || !permittedPath || !verbs.includes(cmd[3]!)) {
                throw new Error("Unsupported Git inspection operation");
              }
              await (preparation ??= prepare());
              lifetime.throwIfAborted();
              const args = cmd.slice(3);
              if (args[0] === "status") args.splice(1, 0, "--ignore-submodules=all");
              if (args[0] === "diff") args.splice(1, 0, "--submodule=short");
              const result = await safeGitRunner(runner, args, env);
              if (args[0] === "status" && result.exitCode !== 0) throw new Error(result.stderr || "Git status could not read the checkout");
              return result;
            };
            if (request.op === "diff") return diffAgent(agent, { run, builtinDiff: true, stat: request.stat });
            if (request.op === "status") return statusAgent(agent, { run, builtinDiff: true });
            return withPinnedDirectory(dirname(agentDir), false, parent =>
              withPinnedDirectory(agentDir, false, directory => mergeCheckAgent(agent, {
                run, operationFiles: { directory, lockBase: join(parent, basename(agentDir)) },
              })));
          });
      } finally {
        // A timed-out Git runner may still be waiting on one in-progress
        // filesystem copy. Let it settle before removing its private sink.
        await preparation?.catch(() => {});
        await rm(scratch, { recursive: true, force: true });
      }
    });
  } catch (err) {
    return brokerFail(`Error: could not safely run 'ib ${request.op}' for '${agent.id}': ${err instanceof Error ? err.message : String(err)}. Retry from an operator terminal if necessary.`);
  }
}
