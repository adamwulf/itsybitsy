import { statSync } from "node:fs";
import { join } from "node:path";
import { userHome } from "./home";
import { runtimeDir } from "./runtime-names";
import { canonicalizeSandboxPath } from "./sandbox";
import { shellQuote } from "./validation";

export function worktreeHookPaths(repoPath: string): string[] {
  // Resolve aliases in the checkout/home path, but never follow a hook symlink
  // when computing the exact file that Seatbelt may read.
  const roots = new Set([userHome(), repoPath].map(canonicalizeSandboxPath));
  return Array.from(roots, root => join(runtimeDir(root), "hooks", "worktree.sh"))
    .filter(path => statSync(path, { throwIfNoEntry: false })?.isFile());
}

export function worktreeHookPreamble(hooks: string[], workPath: string, launchPrefix: string): string {
  if (!hooks.length) return "";
  return `
for hook in ${hooks.map(shellQuote).join(" ")}; do
    cd -- ${shellQuote(workPath)} || { log "Cannot enter agent worktree for $hook"; exit 1; }
    log "Running worktree hook: $hook"
    ${launchPrefix}/bin/bash "$hook" </dev/null >> "$AGENT_LOG" 2>&1 || {
        hook_status=$?
        log "Worktree hook failed (exit=$hook_status): $hook"
        exit "$hook_status"
    }
done
`;
}
