import type { Agent } from "./agents";
import { parseAgyContextRemaining } from "./agy-context";
import { isCodexBackedCli, metadataCliOrClaude } from "./agent-cli";
import type { ContextReading } from "./autoprompt-core";
import { parseCodexContextRemaining } from "./autoprompt-pane";
import { readClaudeContextRecord } from "./claude-context";
import { readCodexContextRemaining } from "./codex-context";
import { agentOutboxDir } from "./outbox";
import { agentDir } from "./runtime-names";
import { captureTmuxOutput } from "./tmux-poller";

/** Both threshold detection and queued delivery must observe the same session and gauge. */
export async function getAgentContextRemaining(
  agent: Agent,
  pane?: string | null,
  queueDir?: string,
): Promise<ContextReading | null> {
  const cli = metadataCliOrClaude(agent.meta.model);
  if (cli === "claude") {
    const record = await readClaudeContextRecord(queueDir ?? agentOutboxDir(agent));
    if (!record) return null;
    const { remainingPct, sessionId } = record;
    return sessionId ? { remainingPct, sessionId } : { remainingPct };
  }
  const output = pane ?? (agent.meta.tmux_session && await captureTmuxOutput(agent.meta.tmux_session, 30));
  if (isCodexBackedCli(cli)) {
    const displayed = output ? parseCodexContextRemaining(output) : null;
    const reading = await readCodexContextRemaining(agentDir(agent.repoPath, agent.id), displayed);
    return reading ?? (displayed === null ? null : { remainingPct: displayed });
  }
  const remainingPct = output ? parseAgyContextRemaining(output) : null;
  return remainingPct === null ? null : { remainingPct };
}
