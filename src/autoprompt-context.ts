import type { Agent } from "./agents";
import { parseAgyContextRemaining } from "./agy-context";
import { isCodexBackedCli, metadataCliOrClaude } from "./agent-cli";
import type { ContextReading } from "./autoprompt-core";
import { parseCodexContextRemaining } from "./autoprompt-pane";
import { readClaudeContextRecord } from "./claude-context";
import { agentOutboxDir } from "./outbox";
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
  if (!output) return null;
  const remainingPct = isCodexBackedCli(cli) ? parseCodexContextRemaining(output) : parseAgyContextRemaining(output);
  return remainingPct === null ? null : { remainingPct };
}
