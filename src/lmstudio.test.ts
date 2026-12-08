import { afterEach, beforeEach, expect, test } from "bun:test";
import { resolveLmStudioModel, detectLmStudioContextWindow, lmStudioSpawnCtx, pollLmStudioModels } from "./lmstudio";

const result = (body: string, exitCode = 0) => () => ({ stdout: new Response(body).body!, exited: Promise.resolve(exitCode) });

let controller: AbortController;
beforeEach(() => { controller = new AbortController(); });

afterEach(() => {
  controller.abort();
  lmStudioSpawnCtx.reset();
});

test("LM Studio probe connects directly to loopback with a proxy configured", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ models: [] }) });
  let proxyRequests = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    proxyRequests++;
    return new Response(null, { status: 403 });
  } });
  try {
    lmStudioSpawnCtx.set((command, signal) => {
      expect(command.at(-1)).toBe("http://127.0.0.1:1234/api/v1/models");
      expect(signal).toBe(controller.signal);
      return Bun.spawn([...command.slice(0, -1), new URL("/api/v1/models", server.url).href], {
        stdout: "pipe", stderr: "ignore", signal,
        env: { ...process.env, http_proxy: proxy.url.href, HTTP_PROXY: proxy.url.href, no_proxy: "", NO_PROXY: "" },
      });
    });
    expect(await pollLmStudioModels(controller.signal)).toBe(true);
    expect(proxyRequests).toBe(0);
  } finally {
    proxy.stop(true);
    server.stop(true);
  }
});

test("LM Studio probe treats an HTTP error, wrong payload, or connection failure as offline", async () => {
  const { signal } = controller;
  for (const spawn of [result("", 22), result('{"ok":true}'), result("", 28)]) {
    lmStudioSpawnCtx.set(spawn);
    expect(await pollLmStudioModels(signal)).toBe(false);
  }
});

test("LM Studio launch checks the current advertised IDs independently of loaded context", async () => {
  const id = "Local @ custom";
  let available: string[] = [id];
  lmStudioSpawnCtx.set(command => {
    if (command.at(-1) === "http://127.0.0.1:1234/api/v1/models") return result('{"models":[]}')();
    expect(command.at(-1)).toBe("http://127.0.0.1:1234/v1/models");
    return result(JSON.stringify({ data: available.map(id => ({ id })) }))();
  });

  expect(await pollLmStudioModels(controller.signal)).toBe(true);
  expect(await detectLmStudioContextWindow(id)).toBeUndefined();
  expect(await resolveLmStudioModel(id)).toEqual({ model: id });
  expect(await resolveLmStudioModel(id.toLowerCase())).toEqual({ error: expect.stringContaining("is unavailable") });
  available = [];
  expect(await resolveLmStudioModel(id)).toEqual({ error: expect.stringContaining("is unavailable") });
});

test.each([
  { advertised: ["third", "Local @ custom", "first"], selected: "first" },
  { advertised: ["third", "Local @ custom", "First"], selected: "Local @ custom" },
  { advertised: ["third"], selected: "third" },
])("the same LM Studio preferences select $selected locally", async ({ advertised, selected }) => {
  lmStudioSpawnCtx.set(result(JSON.stringify({ data: advertised.map(id => ({ id })) })));
  expect(await resolveLmStudioModel("first, Local @ custom,third")).toEqual({ model: selected });
});

test("each LM Studio poll refreshes context by loaded instance ID and shares it with launches", async () => {
  const { signal } = controller;
  const id = "local @ custom";
  const list = (contextLength: number) => JSON.stringify({
    models: [{ key: "qwen/model", max_context_length: 1_048_576, loaded_instances: [{ id, config: { context_length: contextLength } }] }],
  });
  let contextLength = 8192;
  let requests = 0;
  lmStudioSpawnCtx.set(() => {
    requests++;
    return result(list(contextLength))();
  });

  expect(await pollLmStudioModels(signal)).toBe(true);
  expect(await detectLmStudioContextWindow(id)).toBe(8192);
  expect(requests).toBe(1);

  contextLength = 509_954;
  expect(await pollLmStudioModels(signal)).toBe(true);
  expect(await detectLmStudioContextWindow(id)).toBe(509_954);
  expect(requests).toBe(2);
  expect(await detectLmStudioContextWindow("qwen/model")).toBeUndefined();
  expect(requests).toBe(2);
});

test("LM Studio launches share an in-flight dashboard poll, including an offline result", async () => {
  const exit = Promise.withResolvers<number>();
  let requests = 0;
  lmStudioSpawnCtx.set(() => {
    requests++;
    return { stdout: new Response("").body!, exited: exit.promise };
  });
  const poll = pollLmStudioModels(controller.signal);
  const lookup = detectLmStudioContextWindow("model");
  expect(requests).toBe(1);
  exit.resolve(28);
  expect(await poll).toBe(false);
  expect(await lookup).toBeUndefined();
  expect(await detectLmStudioContextWindow("model")).toBeUndefined();
  expect(requests).toBe(1);
  controller.abort();
  expect(await detectLmStudioContextWindow("model")).toBeUndefined();
  expect(requests).toBe(2);
});
