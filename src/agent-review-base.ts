import { readAgentMeta, type Agent, type AgentMeta } from "./agents";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import type { GitStatusRunner } from "./git-status";
import { repoMergeBase } from "./merge-base";
import { agentDir } from "./runtime-names";
import { isValidPeerSenderIdSegment } from "./validation";

export const SHARED_CHECKOUT_HEAD_LABEL = "shared checkout HEAD";

export function isSharedCheckoutCoordinator(meta: Pick<AgentMeta, "worktree" | "agentType">): boolean {
  return meta.worktree === false && meta.agentType === REPO_COORDINATOR_TYPE;
}

export async function hasSharedCheckoutManager(agent: Agent): Promise<boolean> {
  const manager = agent.meta.manager;
  if (!manager || !isValidPeerSenderIdSegment(manager)) return false;
  if (agent.meta.shared_checkout_manager === manager) return true;
  const { meta } = await readAgentMeta(agentDir(agent.repoPath, manager));
  return meta?.id === manager && isSharedCheckoutCoordinator(meta);
}

type ReviewBase = { ref: string; label: string } | { error: string };

/** Read HEAD in the repository checkout. HEAD in the worker's worktree names the worker's own commit. */
export async function sharedCheckoutHead(repoPath: string, run: GitStatusRunner): Promise<ReviewBase> {
  const { stdout, stderr, exitCode } = await run(["git", "-C", repoPath, "rev-parse", "--verify", "HEAD^{commit}"]);
  const ref = stdout.trim();
  if (exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)) {
    return { error: `Could not resolve ${SHARED_CHECKOUT_HEAD_LABEL}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ref, label: SHARED_CHECKOUT_HEAD_LABEL };
}

/** The reference to use for reviews of the agent's branch or worktree. */
export async function agentReviewBase(agent: Agent, run: GitStatusRunner, fullBranchRef = false): Promise<ReviewBase> {
  if (await hasSharedCheckoutManager(agent)) return sharedCheckoutHead(agent.repoPath, run);
  if (!agent.meta.manager) {
    const mergeBase = await repoMergeBase(agent.repoPath);
    // The full name, so a tag named like the branch is not taken for it.
    return { ref: `refs/heads/${mergeBase}`, label: mergeBase };
  }
  const branch = `agent/${agent.meta.manager}`;
  const ref = fullBranchRef ? `refs/heads/${branch}` : branch;
  return { ref, label: ref };
}
