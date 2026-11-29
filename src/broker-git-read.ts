import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, opendir, realpath, rm, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sealDir } from "./agent-seal";
import type { Agent } from "./agents";
import { flock, LOCK_EX, LOCK_NB } from "./file-lock";
import { diffAgent, diffStatusSpawnCtx, mergeCheckAgent, statusAgent, type DiffStatusRunner, type IbCommandResult } from "./ib-commands";
import { runBoundedGitRead, type BoundedGit } from "./peers/agent-reads";
import { pinnedPath, readBoundedRegularFile, withPinnedDirectory, withPinnedRegularFile } from "./pinned-directory";
import { brokerAgentDirectory } from "./read-broker-context";
import { matchAgentPrefix } from "./runtime-names";
import { brokerFail } from "./spawn-broker";
import type { SpawnFn } from "./types";
import { isValidPeerSenderIdSegment } from "./validation";

type GitInspection = { op: "diff"; stat: boolean } | { op: "status" | "merge-check" };

const MAX_GIT_BYTES = 4 * 1024 * 1024;
const MAX_OBJECT_FILES = 25_000;
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const MAX_GENERATED_BYTES = 64 * 1024 * 1024;
const MAX_MERGE_INPUT_ENTRIES = 4_096;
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

async function resolveGitDirectories(repo: string, worktree: string, gitPointer: string, registered: readonly string[]) {
  const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(gitPointer)?.[1];
  let common = join(repo, ".git");
  if ((await lstat(common)).isFile()) {
    // A linked registered parent can only borrow Git storage from another
    // physical registered checkout, and the admin record must point back.
    const parentPointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readGitFile(common, 4096))?.[1];
    const parentAdmin = parentPointer && resolve(repo, parentPointer);
    const parentCommon = parentAdmin && registered.map(path => join(path, ".git"))
      .find(path => dirname(parentAdmin) === join(path, "worktrees"));
    if (!parentAdmin || !parentCommon ||
        resolve(parentAdmin, (await readGitFile(join(parentAdmin, "gitdir"), 4096)).trim()) !== common ||
        resolve(parentAdmin, (await readGitFile(join(parentAdmin, "commondir"), 4096)).trim()) !== parentCommon) {
      throw new Error("Registered parent Gitfile does not have a verified common directory in a registered checkout");
    }
    common = parentCommon;
  }
  const gitDir = pointer && resolve(worktree, pointer);
  if (!gitDir || dirname(gitDir) !== join(common, "worktrees")) throw new Error("Checkout has no verified Git worktree pointer");
  const backlink = (await readGitFile(join(gitDir, "gitdir"), 4096)).trim();
  const commonLink = (await readGitFile(join(gitDir, "commondir"), 4096)).trim();
  if (resolve(gitDir, backlink) !== join(worktree, ".git") || resolve(gitDir, commonLink) !== common) {
    throw new Error("Checkout Git worktree backlink or common directory does not match");
  }
  return { gitDir, common };
}

async function withGitReadScratch<T>(use: (scratch: string, lease: number) => Promise<T>): Promise<T> {
  const root = sealDir();
  await withPinnedDirectory(root, true, async () => {});
  const physical = await realpath(root);
  return withPinnedRegularFile(join(physical, "git-inspection.lock"), async lease => {
    if (flock(lease.fd, LOCK_EX | LOCK_NB) !== 0) throw new Error("Watchdog Git inspection is busy; retry after the current inspection finishes");
    const scratch = join(physical, "git-inspection");
    // Every Git child also holds this open file description. An abandoned
    // directory can be removed only after its watchdog and children are gone.
    await rm(scratch, { recursive: true, force: true });
    await mkdir(scratch, { mode: 0o700 });
    try { return await use(scratch, lease.fd); }
    finally { await rm(scratch, { recursive: true, force: true }); }
  }, true);
}

async function snapshotFile(path: string, target: string, signal: AbortSignal, reserve: (size: number) => void, limit = MAX_SNAPSHOT_BYTES) {
  await withPinnedRegularFile(path, async (file, info) => {
    signal.throwIfAborted();
    const size = Number(info.size);
    if (size > limit) throw new Error("Git snapshot file exceeds the input limit");
    reserve(size);
    try {
      await copyFile(await pinnedPath(file), target, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL);
      if ((await stat(target)).size !== size) throw new Error("Git snapshot source changed during cloning");
      return;
    } catch (err) {
      if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
    const output = await open(target, "wx", 0o600);
    try {
      const bytes = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
      let copied = 0;
      while (copied < size) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, size - copied), copied);
        if (!bytesRead) throw new Error("Git snapshot source changed during copying");
        await output.writeFile(bytes.subarray(0, bytesRead));
        copied += bytesRead;
      }
    } finally { await output.close(); }
  }).catch(err => {
    if (err instanceof Error && err.message === "Expected the same single-link regular file") {
      throw new Error("Git snapshot cannot use hard-linked or changed input files");
    }
    throw err;
  });
}

/** Isolate object reads from alternates, arbitrary Git configuration and
 * live repository writes. Logical bytes count even for copy-on-write files. */
async function snapshotObjects(source: string, target: string, signal: AbortSignal, reserve: (size: number) => void) {
  let files = 0;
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
          await snapshotFile(join(dir, object.name), join(dest, object.name), signal, reserve);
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

async function operatorGit(registered: readonly string[]) {
  const insideCheckout = (path: string) => registered.some(root => {
    const suffix = relative(root, path);
    return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
  });
  for (const entry of (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
    if (!isAbsolute(entry) || matchAgentPrefix(entry) || insideCheckout(entry)) continue;
    const command = Bun.which("git", { PATH: entry });
    const physical = command && await realpath(command).catch(() => null);
    if (physical && !matchAgentPrefix(physical) && !insideCheckout(physical)) return physical;
  }
  throw new Error("No Git executable found outside the registered worktrees");
}

function privateGitEnv(scratch: string, git: string): NodeJS.ProcessEnv {
  return {
    PATH: [dirname(git), "/usr/bin", "/bin"].join(delimiter),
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

async function safeGitRunner(runner: BoundedGit, git: string, args: string[], env: NodeJS.ProcessEnv) {
  // The fixed merge-tree launcher adds a per-file OS limit while the parent
  // watches total generated storage. Arguments are the internal Git argv.
  const command = args[0] === "merge-tree"
    ? ["/bin/sh", "-c", 'ulimit -f 512 || exit 1; exec "$@"', "git", git, "--no-pager", ...args]
    : [git, "--no-pager", ...args];
  const result = await runner.runBounded(command, env);
  if (result.cut || result.halted) throw new Error("Git inspection output exceeds its read limit");
  return result;
}

async function inspectObjectSizes(runner: BoundedGit, git: string, env: NodeJS.ProcessEnv) {
  const result = await safeGitRunner(runner, git, ["cat-file", "--batch-check=%(objectsize)", "--batch-all-objects", "--unordered"], env);
  if (result.exitCode !== 0) throw new Error(result.stderr || "Git object sizes could not be verified");
  let bytes = 0, count = 0;
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    if (!/^\d+$/.test(line)) throw new Error("Invalid object size in the Git snapshot");
    bytes += Number(line);
    if (++count > MAX_OBJECT_FILES || bytes > MAX_SNAPSHOT_BYTES) throw new Error("Expanded Git objects exceed the input limit");
  }
}

async function checkGeneratedObjects(root: string, signal: AbortSignal) {
  let bytes = 0, entries = 0;
  for await (const group of await opendir(root)) {
    signal.throwIfAborted();
    if (!group.isDirectory()) continue;
    const directory = join(root, group.name);
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      const info = await lstat(join(directory, entry.name)).catch(err => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      bytes += info?.size ?? 0;
      if (++entries > MAX_OBJECT_FILES || bytes > MAX_GENERATED_BYTES) throw new Error("Git merge preflight exceeds the scratch object limit");
    }
  }
}

async function boundMergePaths(runner: BoundedGit, git: string, args: string[], env: NodeJS.ProcessEnv) {
  const base = args[3]?.replace(/^--merge-base=/, "");
  const sides = args.slice(4);
  if (!base?.endsWith("^") || !OID.test(base.slice(0, -1)) || sides.length !== 2 || !sides.every(side => OID.test(side))) {
    throw new Error("Unsupported merge preflight input");
  }
  let entries = 0;
  for (const tree of [base, ...sides]) {
    const result = await safeGitRunner(runner, git, ["ls-tree", "-r", "-t", "-z", "--full-tree", tree], env);
    if (result.exitCode !== 0) throw new Error(result.stderr || "Could not inspect merge preflight trees");
    for (const char of result.stdout) {
      if (char === "\0" && ++entries > MAX_MERGE_INPUT_ENTRIES) {
        throw new Error(`Git merge preflight exceeds ${MAX_MERGE_INPUT_ENTRIES} input tree entries per replay`);
      }
    }
  }
}

async function configureScratch(scratch: string, common: string, gitDir: string, git: string, env: NodeJS.ProcessEnv,
  runner: BoundedGit, mode: GitInspection["op"]) {
  const configs = [await optionalGitFile(join(common, "config"), 256 * 1024), await optionalGitFile(join(gitDir, "config.worktree"), 256 * 1024)];
  let sha256 = false;
  const core = new Map<string, string>();
  for (const config of configs) {
    if (config === undefined) continue;
    const input = join(scratch, "config-to-check");
    await Bun.write(input, config);
    const parsed = await safeGitRunner(runner, git, ["config", "--no-includes", "--file", input, "--null", "--list"], env);
    if (parsed.exitCode !== 0) throw new Error(`Could not validate Git configuration: ${parsed.stderr || `git exit ${parsed.exitCode}`}`);
    for (const record of parsed.stdout.split("\0")) {
      const [key = "", value] = record.split("\n", 2);
      if (/^(?:include[.A-Z]|extensions\.refstorage|core\.sparsecheckout)/i.test(key) ||
          key === "core.attributesfile" || (mode !== "diff" && key === "core.excludesfile") ||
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
export async function brokerGitInspection(agent: Agent, request: GitInspection, signal?: AbortSignal,
  registered: readonly string[] = [agent.repoPath]): Promise<IbCommandResult> {
  const agentDir = brokerAgentDirectory(agent);
  if (!agentDir || !agent.meta.worktree) return brokerFail(`Agent '${agent.id}' has no worktree`);
  const worktree = join(agentDir, "repo");
  const deadline = AbortSignal.timeout(GIT_DEADLINE_MS);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(deadline.aborted ? new Error("Git inspection timed out") : lifetime.reason);
  try {
    lifetime.throwIfAborted();
    lifetime.addEventListener("abort", stop, { once: true });
    const operation = withGitReadScratch((scratch, lease) => withPinnedDirectory(worktree, false, async (pinned, handle) => {
      lifetime.throwIfAborted();
      const { text } = await readBoundedRegularFile(join(pinned, ".git"), 4096);
      const { common, gitDir } = await resolveGitDirectories(agent.repoPath, worktree, text, registered);
      if (await optionalGitFile(join(common, "objects", "info", "alternates"), 4096)) throw new Error("Alternate Git object storage is unavailable to the watchdog");
      const stableWorktree = process.platform === "darwin" ? pinned : `/proc/${process.pid}/fd/${handle.fd}`;
      const git = await operatorGit(registered);
      const env = privateGitEnv(scratch, git);
      const spawn: SpawnFn = (cmd, opts) => diffStatusSpawnCtx.runner(cmd, { ...opts, stdout: "pipe", stderr: "pipe", cwd: stableWorktree,
        stdio: ["ignore", "pipe", "pipe", lease] });
      const generated = join(scratch, "generated");
      const exceeded = new AbortController();
      const stopGit = AbortSignal.any([lifetime, exceeded.signal]);
      let preparation: Promise<void> | undefined;
      let inspection: Promise<IbCommandResult> | undefined;
      try {
        return await runBoundedGitRead({ maxBytes: MAX_GIT_BYTES, deadlineMs: GIT_DEADLINE_MS }, spawn, stopGit,
          () => new Error("Git inspection timed out"), async runner => {
            const prepare = async () => {
              let snapshotBytes = 0;
              const reserve = (size: number) => {
                snapshotBytes += size;
                if (snapshotBytes > MAX_SNAPSHOT_BYTES) throw new Error("Git snapshot exceeds the total input limit");
              };
              await configureScratch(scratch, common, gitDir, git, env, runner, request.op);
              for (const name of ["attributes", "exclude"]) {
                stopGit.throwIfAborted();
                const file = await optionalGitFile(join(common, "info", name), 256 * 1024);
                if (file === undefined) continue;
                reserve(Buffer.byteLength(file));
                await Bun.write(join(scratch, "info", name), file);
              }
              await snapshotObjects(join(common, "objects"), join(scratch, "objects"), stopGit, reserve);
              await mkdir(join(scratch, "refs", "heads"), { recursive: true });
              await snapshotReferences(agent, common, gitDir, scratch);
              await inspectObjectSizes(runner, git, env);
              if (request.op !== "diff") {
                await withPinnedDirectory(gitDir, false, dir => snapshotFile(join(dir, "index"), join(scratch, "index"), stopGit, reserve, 64 * 1024 * 1024));
                const indexed = await safeGitRunner(runner, git, ["ls-files", "--stage"], env);
                if (indexed.exitCode !== 0) {
                  if (/sharedindex\.[a-f0-9]+/.test(indexed.stderr)) throw new Error("Split Git indexes are unavailable to the watchdog");
                  throw new Error(indexed.stderr || "Git index could not be read");
                }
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
              stopGit.throwIfAborted();
              const args = cmd.slice(3);
              if (args[0] === "status") args.splice(1, 0, "--ignore-submodules=all");
              if (args[0] === "diff") args.splice(1, 0, "--submodule=short");
              if (args[0] === "merge-tree") {
                await mkdir(generated, { recursive: true });
                const mergeEnv = { ...env, GIT_OBJECT_DIRECTORY: generated,
                  GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(scratch, "objects")) };
                // Per-replay path fan-out and the kernel file-size limit
                // bound writes between samples of the aggregate object store.
                await boundMergePaths(runner, git, args, mergeEnv);
                await checkGeneratedObjects(generated, stopGit);
                let running = true;
                const monitor = (async () => {
                  while (running) {
                    await checkGeneratedObjects(generated, stopGit);
                    if (running) await Bun.sleep(100);
                  }
                })().catch(err => { if (running) exceeded.abort(err); });
                try {
                  const result = await safeGitRunner(runner, git, args, mergeEnv);
                  await checkGeneratedObjects(generated, stopGit);
                  return result;
                } finally { running = false; await monitor; }
              }
              const result = await safeGitRunner(runner, git, args, env);
              if (args[0] === "status" && result.exitCode !== 0) throw new Error(result.stderr || "Git status could not read the checkout");
              return result;
            };
            inspection = request.op === "diff" ? diffAgent(agent, { run, builtinDiff: true, stat: request.stat })
              : request.op === "status" ? statusAgent(agent, { run, builtinDiff: true })
              : withPinnedDirectory(dirname(agentDir), false, parent =>
                withPinnedDirectory(agentDir, false, directory => mergeCheckAgent(agent, {
                  run, operationFiles: { directory, lockBase: join(parent, basename(agentDir)) },
                })));
            return inspection;
          });
      } finally {
        // The reply can time out independently. Keep the exclusive lease
        // through one last in-progress copy and cleanup of its destination.
        await preparation?.catch(() => {});
        await inspection?.catch(() => {});
      }
    }));
    return await Promise.race([operation, stopped.promise]);
  } catch (err) {
    return brokerFail(`Error: could not safely run 'ib ${request.op}' for '${agent.id}': ${err instanceof Error ? err.message : String(err)}. Retry from an operator terminal if necessary.`);
  } finally {
    lifetime.removeEventListener("abort", stop);
  }
}
