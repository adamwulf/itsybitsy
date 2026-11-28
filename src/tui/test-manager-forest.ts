/**
 * Test fixture: the local agents the tree pipeline used to drop (plan Phase 11,
 * SPEC §20.5), with the flat list the production pipeline makes of them
 * (buildAgentTree → flattenAgentTree), as the watcher feeds the dashboard.
 *
 * Repo "forest":
 *  - agent-cyc-a → agent-cyc-b → agent-cyc-c → agent-cyc-a, each naming the
 *    next as its manager. In input order the cycle is entered at agent-cyc-a
 *    and drawn agent-cyc-a, agent-cyc-c, agent-cyc-b.
 *  - agent-self, which manages itself: a root.
 *  - agent-hub, a repo coordinator: hidden. Its child agent-spoke sits at the
 *    root, with agent-spoke's child agent-rim (a worker) beneath it.
 * Repo "other": one plain agent, so the list has repo headers.
 *
 * Every agent is running, so no V filter hides one.
 */

import { join } from "path";
import { buildAgentTree, flattenAgentTree, type Agent, type FlatEntry } from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { agentDir } from "../runtime-names";
import { makeAgent } from "../test-utils";

export const FOREST_REPO = "forest";
export const OTHER_REPO = "other";

/** The forest repo's agent rows in the order the pipeline draws them. */
export const FOREST_ROWS = ["agent-cyc-a", "agent-cyc-c", "agent-cyc-b", "agent-self", "agent-spoke", "agent-rim"];

export interface ManagerForest {
  agents: Agent[];
  flatList: FlatEntry[];
  /** The fixture agent with this id. */
  agent(id: string): Agent;
}

/** `[id, manager, created_epoch]` per forest agent; the hub and the rim are set apart below. */
const FOREST: [string, string | null, number][] = [
  ["agent-cyc-a", "agent-cyc-b", 100],
  ["agent-cyc-b", "agent-cyc-c", 200],
  ["agent-cyc-c", "agent-cyc-a", 300],
  ["agent-self", "agent-self", 400],
  ["agent-hub", null, 500],
  ["agent-spoke", "agent-hub", 600],
  ["agent-rim", "agent-spoke", 700],
];

/** The fixture with the forest repo at `forestPath` (the other repo at `otherPath`). */
export function managerForest(forestPath = "/repos/forest", otherPath = "/repos/other"): ManagerForest {
  const make = (id: string, repoPath: string, repoName: string, manager: string | null, createdEpoch: number): Agent => {
    const agent = makeAgent({ id, repoPath, repoName, state: "running" });
    agent.meta.tmux_session = `itsybitsy-abcdef01-${id}`;
    agent.meta.manager = manager;
    agent.meta.created_epoch = createdEpoch;
    return agent;
  };
  const agents = FOREST.map(([id, manager, epoch]) => make(id, forestPath, FOREST_REPO, manager, epoch));
  agents.push(make("agent-other", otherPath, OTHER_REPO, null, 800));
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  byId.get("agent-hub")!.meta.agentType = REPO_COORDINATOR_TYPE;
  byId.get("agent-rim")!.meta.worker = true;

  const flatList = flattenAgentTree(buildAgentTree(agents), [
    { name: FOREST_REPO, path: forestPath },
    { name: OTHER_REPO, path: otherPath },
  ]);
  return {
    agents,
    flatList,
    agent: (id) => {
      const agent = byId.get(id);
      if (!agent) throw new Error(`no fixture agent ${id}`);
      return agent;
    },
  };
}

/** Write each forest agent's meta.json under `forestPath`, as reassign and nuke read them from disk. */
export async function writeForestMeta(forest: ManagerForest, forestPath: string): Promise<void> {
  for (const agent of forest.agents) {
    if (agent.repoPath !== forestPath) continue;
    await Bun.write(join(agentDir(forestPath, agent.id), "meta.json"), JSON.stringify(agent.meta));
  }
}
