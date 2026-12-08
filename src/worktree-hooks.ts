import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userHome } from "./home";
import { runtimeDir } from "./runtime-names";
import { canonicalizeSandboxPath } from "./sandbox";
import { logAgent } from "./agent-lifecycle";
import { sandboxDefinitionArgs } from "./sandbox-launch";
import { startSandboxProxyServer } from "./sandbox-proxy";
import { withPinnedRegularFile } from "./pinned-directory";
import type { SpawnContext } from "./types";

export function worktreeHookPaths(repoPath: string): string[] {
  // Resolve aliases in the checkout/home path, but never follow a hook symlink
  // when computing the exact file that Seatbelt may read.
  const roots = new Set([userHome(), repoPath].map(canonicalizeSandboxPath));
  return Array.from(roots, root => join(runtimeDir(root), "hooks", "worktree.sh"))
    .filter(path => statSync(path, { throwIfNoEntry: false })?.isFile());
}

interface HookSandbox {
  sandboxExecPath: string;
  profilePath: string;
  parameterValues: Record<string, string>;
  config: { domains: string[] };
}

export async function runWorktreeHooks(
  hooks: string[], workPath: string, agentDir: string,
  sandbox: HookSandbox | null, runner: SpawnContext,
): Promise<void> {
  if (!hooks.length) return;
  const log = join(agentDir, "agent.log");
  const env: NodeJS.ProcessEnv = { ...process.env, IB_AGENT_DIR: agentDir };
  const prefix: string[] = [];
  // Setup completes before tmux or its CLI proxy starts. Own a short-lived
  // proxy here so hooks use the frozen domain policy, even on a failed launch.
  const scratch = sandbox && await mkdtemp(join(tmpdir(), "ib-worktree-hook-"));
  let proxy: ReturnType<typeof startSandboxProxyServer> | undefined;
  try {
    if (sandbox && scratch) {
      env.TMPDIR = canonicalizeSandboxPath(scratch);
      prefix.push(sandbox.sandboxExecPath, "-f", sandbox.profilePath, ...sandboxDefinitionArgs({
        ...sandbox.parameterValues, HOOK_WRITE_ROOT: canonicalizeSandboxPath(workPath), HOOK_TMP_ROOT: env.TMPDIR,
      }));
      proxy = startSandboxProxyServer(0, sandbox.config.domains, "localhost", Bun.connect, {
        agentLog: log, proxyLog: join(agentDir, "sandbox-proxy.log"),
      });
      const url = `http://localhost:${proxy.port}`;
      Object.assign(env, { http_proxy: url, https_proxy: url, HTTP_PROXY: url, HTTPS_PROXY: url,
        no_proxy: "localhost,127.0.0.1,::1", NO_PROXY: "localhost,127.0.0.1,::1" });
    }
    await withPinnedRegularFile(log, async file => {
      for (const hook of hooks) {
        await logAgent(agentDir, `Running worktree hook: ${hook}`);
        // Redirect to the pinned append-only log before entering Seatbelt.
        const proc = runner.runner(
          ["/bin/sh", "-c", 'exec "$@" >&3 2>&1 3>&-', "worktree-hook", ...prefix, "/bin/bash", hook],
          { cwd: workPath, env, stdout: "pipe", stderr: "pipe", stdio: ["ignore", "pipe", "pipe", file.fd] },
        );
        const status = await proc.exited;
        if (status !== 0) throw new Error(`Worktree hook failed (exit=${status}): ${hook}. See ${log}`);
      }
    }, true);
  } finally {
    proxy?.stop();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
