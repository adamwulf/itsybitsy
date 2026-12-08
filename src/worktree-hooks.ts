import { statSync } from "node:fs";
import { join } from "node:path";
import { userHome } from "./home";
import { runtimeDir } from "./runtime-names";
import { canonicalizeSandboxPath } from "./sandbox";
import { logAgent } from "./agent-lifecycle";
import { sandboxDefinitionArgs } from "./sandbox-launch";
import { startSandboxProxyServer } from "./sandbox-proxy";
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
  const env = { ...process.env, IB_AGENT_DIR: agentDir };
  const prefix = sandbox
    ? [sandbox.sandboxExecPath, "-f", sandbox.profilePath, ...sandboxDefinitionArgs(sandbox.parameterValues)]
    : [];
  // Setup completes before tmux or its CLI proxy starts. Own a short-lived
  // proxy here so hooks use the frozen domain policy, even on a failed launch.
  const proxy = sandbox && startSandboxProxyServer(0, sandbox.config.domains, "localhost", Bun.connect, {
    agentLog: log, proxyLog: join(agentDir, "sandbox-proxy.log"),
  });
  try {
    if (proxy) {
      const url = `http://localhost:${proxy.port}`;
      Object.assign(env, { http_proxy: url, https_proxy: url, HTTP_PROXY: url, HTTPS_PROXY: url,
        no_proxy: "localhost,127.0.0.1,::1", NO_PROXY: "localhost,127.0.0.1,::1" });
    }
    for (const hook of hooks) {
      await logAgent(agentDir, `Running worktree hook: ${hook}`);
      // Open the log under the same policy as the hook. Pass every path as an
      // argument so spaces and shell metacharacters retain their literal value.
      const result = await runner.run([...prefix, "/bin/bash", "-c",
        'cd -- "$1" && exec /bin/bash "$2" </dev/null >> "$3" 2>&1',
        "worktree-hook", workPath, hook, log], env);
      if (result.exitCode !== 0) {
        throw new Error(`Worktree hook failed (exit=${result.exitCode}): ${hook}. See ${log}` +
          (result.stderr ? `\n${result.stderr}` : ""));
      }
    }
  } finally {
    proxy?.stop();
  }
}
