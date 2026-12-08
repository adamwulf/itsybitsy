import { statSync } from "node:fs";
import { join, relative } from "node:path";
import { userHome } from "./home";
import { runtimeDir } from "./runtime-names";
import { canonicalizeSandboxPath } from "./sandbox";
import { shellQuote } from "./validation";
import { sandboxExecShellPrefix, type SandboxCommandRunner } from "./sandbox-launch";
import { sandboxDenialExecPrefix } from "./sandbox-log-launch";
import { withPinnedRegularFile } from "./pinned-directory";

export function worktreeHookPaths(repoPath: string): string[] {
  // Resolve aliases in the checkout/home path, but never follow a hook symlink
  // when computing the exact file that Seatbelt may read.
  const roots = new Set([userHome(), repoPath].map(canonicalizeSandboxPath));
  return Array.from(roots, root => join(runtimeDir(root), "hooks", "worktree.sh"))
    .filter(path => statSync(path, { throwIfNoEntry: false })?.isFile());
}

export function worktreeHookPreamble(hooks: string[], repoPath: string, workPath: string, sandbox: {
  profilePath: string; parameterValues: Record<string, string>; sandboxExecPath: string;
} | null, attempt: string): string {
  if (!hooks.length) return "";
  const root = join(canonicalizeSandboxPath(repoPath), relative(repoPath, workPath));
  let prefix = "";
  if (sandbox) {
    const { HOOK_TMP_ROOT, ...values } = sandbox.parameterValues;
    const wrapper = sandboxExecShellPrefix(sandbox.profilePath, { ...values, HOOK_WRITE_ROOT: root }, sandbox.sandboxExecPath);
    prefix = `TMPDIR="$hook_tmp" ${sandboxDenialExecPrefix(wrapper)} -D "HOOK_TMP_ROOT=$hook_tmp" `;
  }
  return `
# Retain setup failures until the caller has read their status from this pane.
tmux set-option -w -t "$TMUX_PANE" remain-on-exit on 2>> "$AGENT_LOG" || exit 1
hook_index=0
trap - HUP
set -m
(
    trap - HUP
    cd -P -- ${shellQuote(workPath)} || exit 1
    expected_worktree=${shellQuote(root)}
    if [[ "$PWD" != "$expected_worktree" ]]; then
        log "Worktree setup resolved to an unexpected directory: $PWD (expected $expected_worktree)"
        exit 1
    fi
    ${sandbox ? `hook_tmp=$(mktemp -d "\${TMPDIR:-/tmp}/ib-worktree-hook.XXXXXXXX") || exit 1
    trap 'rm -rf -- "$hook_tmp"' EXIT
    hook_tmp=$(cd -P -- "$hook_tmp" && pwd -P) || exit 1` : ""}
    for hook in ${hooks.map(shellQuote).join(" ")}; do
        log "Running worktree hook: $hook"
        ${prefix}/bin/bash "$hook" </dev/null >> "$AGENT_LOG" 2>&1 || {
            hook_status=$?
            log "Worktree hook failed (exit=$hook_status): $hook [${attempt} $hook_index $hook_status]"
            tmux set-option -p -t "$TMUX_PANE" @ib-worktree-setup "failed $hook_index $hook_status"
            exit "$hook_status"
        }
        hook_index=$((hook_index + 1))
    done
) 2>> "$AGENT_LOG" || exit $?
set +m
tmux set-option -p -t "$TMUX_PANE" @ib-worktree-setup ready 2>> "$AGENT_LOG" || exit 1
`;
}

/** The immutable pane ID prevents an interrupted launch from observing (or
 * closing) a replacement session that reused the agent's tmux name. */
export async function waitForWorktreeHooks(
  hooks: string[], pane: string, runner: SandboxCommandRunner, agentDir: string, attempt: string, logStart: number,
): Promise<string | null> {
  if (!hooks.length) return null;
  const log = join(agentDir, "agent.log");
  if (!/^%[0-9]+$/.test(pane)) return `Missing tmux pane ID for worktree setup. See ${log}`;
  for (;;) {
    const result = await runner.run(["tmux", "display-message", "-p", "-t", pane, "#{pane_id} #{pane_dead} #{@ib-worktree-setup}"]);
    const [foundPane, dead, state, index, status] = result.stdout.trim().split(" ");
    if (result.exitCode !== 0 || foundPane !== pane) {
      // The dashboard may have reaped the dead pane between polls. Its last
      // failure is already in the log; distinguish this attempt from a resume.
      const failure = await withPinnedRegularFile(log, async (file, info) => {
        const end = Number(info.size) - 1;
        if (end < logStart) return null;
        const pattern = new RegExp(`\\[${attempt} (\\d+) (\\d+)\\]\\r?\\n`);
        let overlap = "";
        for await (const chunk of file.createReadStream({ start: logStart, end, autoClose: false })) {
          const text = overlap + chunk.toString();
          const match = pattern.exec(text);
          if (match) return match;
          // A UUID, hook index and shell exit status fit within 64 ASCII bytes.
          overlap = text.slice(-64);
        }
        return null;
      }).catch(() => null);
      if (failure && hooks[Number(failure[1])]) {
        return `Worktree hook failed (exit=${failure[2]}): ${hooks[Number(failure[1])]}. See ${log}`;
      }
      return `Worktree setup interrupted before the CLI started. See ${log}`;
    }
    if (state === "ready") return null;
    if (dead === "1") {
      await runner.run(["tmux", "kill-pane", "-t", pane]);
      return state === "failed" ? `Worktree hook failed (exit=${status}): ${hooks[Number(index)]}. See ${log}`
        : `Worktree setup stopped before the CLI started. See ${log}`;
    }
    await Bun.sleep(250);
  }
}
