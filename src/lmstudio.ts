export const LM_STUDIO_BASE_URL = "http://127.0.0.1:1234/v1";

/** Check the HTTP service without loading a model or generating a response. */
export async function probeLmStudio(
  signal: AbortSignal,
  fetchModels: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<boolean> {
  try {
    const response = await fetchModels(`${LM_STUDIO_BASE_URL}/models`, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    });
    if (!response.ok) return false;
    const body = await response.json() as { object?: unknown; data?: unknown } | null;
    return body?.object === "list" && Array.isArray(body.data);
  } catch {
    return false;
  }
}
