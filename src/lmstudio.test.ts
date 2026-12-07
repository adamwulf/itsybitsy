import { expect, test } from "bun:test";
import { probeLmStudio } from "./lmstudio";

test("LM Studio probe checks the unauthenticated model list even when it is empty", async () => {
  const controller = new AbortController();
  const online = await probeLmStudio(controller.signal, async (url, init) => {
    expect(url).toBe("http://127.0.0.1:1234/v1/models");
    expect(init.redirect).toBe("error");
    expect(init.headers).toBeUndefined();
    return Response.json({ object: "list", data: [] });
  });
  expect(online).toBe(true);
});

test("LM Studio probe treats an HTTP error, wrong payload, or connection failure as offline", async () => {
  const { signal } = new AbortController();
  expect(await probeLmStudio(signal, async () => new Response(null, { status: 401 }))).toBe(false);
  expect(await probeLmStudio(signal, async () => Response.json({ ok: true }))).toBe(false);
  expect(await probeLmStudio(signal, async () => { throw new Error("connection refused"); })).toBe(false);
});
