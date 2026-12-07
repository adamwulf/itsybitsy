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
let watchModelList: { signal: AbortSignal; result: Promise<ReadonlyMap<string, number> | null> } | undefined;

async function readModelList(url: string, signal?: AbortSignal): Promise<unknown> {
  try {
    // Bun 1.3's fetch inherits HTTP_PROXY even for loopback. curl can connect
    // directly without changing proxy settings for the rest of the dashboard.
    const proc = lmStudioSpawnCtx.fn([
      "curl", "--disable", "--noproxy", LM_STUDIO_HOST, "--max-time", "2", "--silent",
      "--fail", "--location", "--max-redirs", "0", url,
    ], signal);
    const text = await new Response(proc.stdout).text();
    if (await proc.exited !== 0) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readLoadedContextWindows(signal?: AbortSignal): Promise<Map<string, number> | null> {
  const body = await readModelList(`${LM_STUDIO_ORIGIN}/api/v1/models`, signal) as {
    models?: Array<{ loaded_instances?: LoadedInstance[] }>;
  } | null;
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
}

/** Check the inference server's current model list, which respects Just-in-Time loading. */
export async function checkLmStudioModel(model: string): Promise<string | null> {
  const url = `${LM_STUDIO_BASE_URL}/models`;
  const body = await readModelList(url) as { data?: Array<{ id?: unknown } | null> } | null;
  if (!Array.isArray(body?.data) || body.data.some(entry => typeof entry?.id !== "string")) {
    return "Could not read the LM Studio model list. Start its local server on port 1234 with authentication disabled.";
  }
  if (!body.data.some(entry => entry?.id === model)) {
    return `LM Studio model ${JSON.stringify(model)} is unavailable. Check its ID in ${url}, or download and load it in LM Studio.`;
  }
  return null;
}

/** Check reachability and refresh the context windows of loaded models. */
export async function pollLmStudioModels(signal: AbortSignal): Promise<boolean> {
  const result = readLoadedContextWindows(signal);
  watchModelList = { signal, result };
  return (await result) !== null;
}

/** A standalone CLI has no watch cache, so query the same endpoint on demand. */
export async function detectLmStudioContextWindow(model: string): Promise<number | undefined> {
  const models = watchModelList && !watchModelList.signal.aborted
    ? await watchModelList.result
    : await readLoadedContextWindows();
  return models?.get(model);
}
