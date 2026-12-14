import page from "./usage/web/index.html";
import { parseWebUsageQuery, queryWebUsage } from "./usage/web-query";

export function serveUsageWeb(port = 0, read = queryWebUsage) {
  const accessToken = crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    routes: {
      "/": page,
      "/api/usage": {
        async GET(request, server) {
          const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
          // Loopback binding prevents remote connections. The authority check
          // also prevents a rebinding hostname from reading the local API.
          const origin = request.headers.get("origin");
          if (request.headers.get("host") !== server.url.host ||
              (origin !== null && origin !== server.url.origin) ||
              request.headers.get("sec-fetch-site") === "cross-site") {
            return new Response(null, { status: 403, headers });
          }
          if (request.headers.get("authorization") !== `Bearer ${accessToken}`) {
            return Response.json({ error: "Open the complete URL printed by ib usage web." }, { status: 401, headers });
          }
          let query;
          try {
            query = parseWebUsageQuery(new URL(request.url).searchParams);
          } catch (err) {
            return Response.json({ error: (err as Error).message }, { status: 400, headers });
          }
          try {
            return Response.json(await read(query), { headers });
          } catch (err) {
            console.error("Could not read usage history:", err instanceof Error ? err.message : String(err));
            return Response.json({ error: "Could not read usage history. Check the terminal running ib usage web." },
              { status: 500, headers });
          }
        },
      },
    },
    fetch() {
      return new Response(null, { status: 404 });
    },
  });
  // The browser keeps the token in the fragment and sends it only to the API.
  const url = new URL(server.url);
  url.hash = accessToken;
  return { server, url };
}

export function runUsageWeb(args: string[]): void {
  let port = 0;
  if (args.length) {
    if (args[0] !== "--port" || args.length !== 2 || !/^\d{1,5}$/.test(args[1]!) || Number(args[1]) > 65535) {
      throw new Error("Usage: ib usage web [--port <0–65535>]");
    }
    port = Number(args[1]);
  }
  const { url } = serveUsageWeb(port);
  console.log(`Usage dashboard at ${url} (Ctrl+C to stop)`);
}
