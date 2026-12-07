import { InjectionContext } from "./types";
import { isValidContextWindow } from "./validation";

const LM_STUDIO_HOST = "127.0.0.1";
const LM_STUDIO_ORIGIN = `http://${LM_STUDIO_HOST}:1234`;
export const LM_STUDIO_BASE_URL = `${LM_STUDIO_ORIGIN}/v1`;
export const LM_STUDIO_POLL_MS = 60_000;

function spawnProbe(command: string[], signal?: AbortSignal) {
  return Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore", signal });
}

export const lmStudioSpawnCtx = new InjectionContext<(
  command: string[], signal?: AbortSignal,
) => Pick<ReturnType<typeof spawnProbe>, "stdout" | "exited">>(spawnProbe);

type LoadedInstance = { id?: unknown; config?: { context_length?: unknown } };
let lastPoll: { contextWindows: ReadonlyMap<string, number>; checkedAt: number } | undefined;

async function readLoadedContextWindows(signal?: AbortSignal): Promise<Map<string, number> | null> {
  try {
    // Bun 1.3's fetch inherits HTTP_PROXY even for loopback. curl can connect
    // directly without changing proxy settings for the rest of the dashboard.
    const proc = lmStudioSpawnCtx.fn([
      "curl", "--disable", "--noproxy", LM_STUDIO_HOST, "--max-time", "2", "--silent",
      "--fail", "--location", "--max-redirs", "0", `${LM_STUDIO_ORIGIN}/api/v1/models`,
    ], signal);
    const text = await new Response(proc.stdout).text();
    if (await proc.exited !== 0) return null;
    const body = JSON.parse(text) as { models?: Array<{ loaded_instances?: LoadedInstance[] }> } | null;
    if (!Array.isArray(body?.models)) return null;

    const contextWindows = new Map<string, number>();
    for (const model of body.models) {
      if (!Array.isArray(model?.loaded_instances)) continue;
      for (const instance of model.loaded_instances) {
        const contextLength = instance?.config?.context_length;
        if (typeof instance?.id === "string" && isValidContextWindow(contextLength)) {
          contextWindows.set(instance.id, contextLength);
        }
      }
    }
    return contextWindows;
  } catch {
    return null;
  }
}

/** Check reachability and refresh the context windows of loaded models. */
export async function pollLmStudioModels(signal: AbortSignal): Promise<boolean> {
  const contextWindows = await readLoadedContextWindows(signal);
  if (!signal.aborted) {
    lastPoll = contextWindows ? { contextWindows, checkedAt: performance.now() } : undefined;
  }
  return contextWindows !== null;
}

/** A standalone CLI has no watch cache, so query the same endpoint on demand. */
export async function detectLmStudioContextWindow(model: string): Promise<number | undefined> {
  if (lastPoll && performance.now() - lastPoll.checkedAt < LM_STUDIO_POLL_MS) {
    const cached = lastPoll.contextWindows.get(model);
    if (cached !== undefined) return cached;
  }
  return (await readLoadedContextWindows())?.get(model);
}
