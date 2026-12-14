import page from "./usage/web/index.html";
import { units, type Unit } from "./usage/web-contract";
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

const USAGE = "Usage: ib usage web [--port <0–65535>] [--unit tokens|usd]";

export function parseUsageWebArgs(args: string[]): { port: number; unit: Unit } {
  let port: number | undefined;
  let unit: Unit | undefined;
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (flag === "--port" && port === undefined && value !== undefined && /^\d{1,5}$/.test(value) && Number(value) <= 65535) {
      port = Number(value);
    } else if (flag === "--unit" && unit === undefined && (value === "dollars" || units.includes(value as Unit))) {
      unit = value === "dollars" ? "usd" : value as Unit;
    } else {
      throw new Error(USAGE);
    }
  }
  return { port: port ?? 0, unit: unit ?? "tokens" };
}

export function runUsageWeb(args: string[]): void {
  const { port, unit } = parseUsageWebArgs(args);
  const { url } = serveUsageWeb(port);
  // The page opens in this unit. Its toggle (or the U key) switches it.
  if (unit !== "tokens") url.searchParams.set("unit", unit);
  console.log(`Usage dashboard at ${url} (Ctrl+C to stop)`);
}
