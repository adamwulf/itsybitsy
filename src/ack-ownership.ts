import { getCoordinatorAgentId } from "./coordinator";
import { listRepos } from "./registry";
import { sameRepoPath } from "./repo-identity";

export interface AckCaller {
  id: string;
  repoPath: string | null;
  repoCoordinator?: boolean;
  sharedCheckout?: boolean;
}

interface OwnershipMeta {
  manager?: unknown;
  spawned_by?: unknown;
}

/** The repository distinguishes ordinary spawners with the same id. */
export interface AckOwner {
  by: string;
  spawner_repo?: string;
  /** A targeted ack made as coordinator: repository path, or null for @system. */
  coordinator_repo?: string | null;
}

function recordedSpawner(meta: OwnershipMeta) {
  const spawner = meta.spawned_by;
  if (!spawner || typeof spawner !== "object" || !("agent_id" in spawner) || !("repo_path" in spawner)) return null;
  return spawner;
}

/** Shared by the access hook and the locked ack write. */
export function ackOwner(meta: OwnershipMeta, targetRepo: string, caller: AckCaller): AckOwner | null {
  const spawner = recordedSpawner(meta);
  if (caller.repoPath === null) {
    if (caller.id === "@system" && spawner?.agent_id === "@system" && spawner.repo_path === null) return { by: caller.id };
    if (caller.id === "@primary" && meta.manager == null && meta.spawned_by == null) return { by: caller.id };
    return null;
  }
  if (spawner && typeof spawner.repo_path === "string" && sameRepoPath(spawner.repo_path, caller.repoPath, caller.id)) {
    const coordinator = caller.repoCoordinator && spawner.agent_id === `@${getCoordinatorAgentId(spawner.repo_path)}`;
    if (spawner.agent_id === caller.id || coordinator) {
      return { by: String(spawner.agent_id), spawner_repo: spawner.repo_path };
    }
  }
  if (meta.manager === caller.id && sameRepoPath(targetRepo, caller.repoPath, caller.id)) return { by: caller.id };
  return null;
}

/** Extra authority for an explicit target, independent of the target's lineage. */
export async function coordinatorAckOwner(targetRepo: string, caller: AckCaller): Promise<AckOwner | null> {
  if (caller.repoPath === null) {
    if (caller.id === "@system" && (await listRepos()).some(repo => sameRepoPath(repo.path, targetRepo))) {
      return { by: caller.id, coordinator_repo: null };
    }
  } else if (caller.repoCoordinator && caller.sharedCheckout && sameRepoPath(targetRepo, caller.repoPath, caller.id)) {
    return { by: `@${getCoordinatorAgentId(caller.repoPath)}`, coordinator_repo: caller.repoPath };
  }
  return null;
}

/** Validate the recorded relationship again each time a hook or watchdog reads an ack. */
export function isCurrentAckOwner(meta: OwnershipMeta, by: string, spawnerRepo: unknown, coordinatorRepo: unknown, targetRepo?: string): boolean {
  if (coordinatorRepo !== undefined) {
    if (spawnerRepo !== undefined) return false;
    if (coordinatorRepo === null) return by === "@system";
    return typeof coordinatorRepo === "string" && sameRepoPath(coordinatorRepo, targetRepo) &&
      by === `@${getCoordinatorAgentId(coordinatorRepo)}`;
  }
  const spawner = recordedSpawner(meta);
  if (spawnerRepo !== undefined) {
    return typeof spawnerRepo === "string" && spawner?.agent_id === by && spawner.repo_path === spawnerRepo;
  }
  if (by === "@system" || by === "@primary") return ackOwner(meta, "", { id: by, repoPath: null }) !== null;
  return by === meta.manager;
}
