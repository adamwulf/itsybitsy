/**
 * The environment for git that `ib watch` runs in the background, where
 * nobody can answer a prompt: a password prompt, an unknown host key or a
 * missing key fails at once instead of waiting on the terminal the
 * dashboard owns. `ib watch` is unsandboxed, so the user's SSH agent and
 * credential helpers still work.
 *
 * It keeps the user's own SSH setup, following git's precedence:
 * `GIT_SSH_COMMAND` gets `-o BatchMode=yes` appended; else a
 * `core.sshCommand` (from `readSshCommand`) becomes `GIT_SSH_COMMAND` with
 * the option appended; else a `GIT_SSH` is left alone (it may be plink,
 * which takes no `-o`); else ssh runs as `ssh -o BatchMode=yes`.
 * `GIT_TERMINAL_PROMPT=0` is always set.
 *
 * Clone here adds a transport limit on top (`cloneEnv` in clone-repo.ts).
 * The automatic pulls (`pullRepo`'s `background` in ib-commands.ts) do not,
 * since a registered repo's remotes are the user's own and may be local
 * paths; they read `core.sshCommand` in the checkout and also turn off
 * askpass programs.
 */
export async function batchGitEnv(
  base: Record<string, string | undefined>,
  readSshCommand: () => Promise<string | null>,
): Promise<Record<string, string | undefined>> {
  const env = { ...base, GIT_TERMINAL_PROMPT: "0" };
  const batch = (ssh: string) => ({ ...env, GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes` });
  const own = base.GIT_SSH_COMMAND?.trim();
  if (own) return batch(own);
  const configured = (await readSshCommand())?.trim();
  if (configured) return batch(configured);
  if (base.GIT_SSH?.trim()) return env;
  return batch("ssh");
}
