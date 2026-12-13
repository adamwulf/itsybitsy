import { handoffUsageSnapshot } from "./peers/peer-outbox";
import { singleLine } from "./peers/single-line";
import { readPeers, shortPeerId } from "./peers/store";
import { peerUsagePath } from "./usage/peer-cache";
import { cachedUsageFreshness, publishUsageSnapshot, type UsageFreshness } from "./usage/snapshot";

const detail = (err: unknown) => singleLine(err instanceof Error ? err.message : String(err));
const dates = ({ scanCompletedAt, fetchedAt }: UsageFreshness) =>
  `scan ${scanCompletedAt}${fetchedAt ? `, fetched ${fetchedAt}` : ""}`;

export async function runUsageSync(args: string[]): Promise<number> {
  if (args.length) throw new Error(`Unknown usage sync argument ${args[0]}`);
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Interrupted"));
  process.on("SIGINT", interrupt);
  try {
    const { signal } = controller;
    let failed = false;
    try {
      const publication = await publishUsageSnapshot(undefined, signal);
      if (publication) console.log(`This install: published (${dates(publication)})`);
      else {
        console.log("This install: no committed scan to publish. Run ib usage scan to collect local usage.");
        failed = true;
      }
    } catch (err) {
      console.error(`This install: publication failed (${detail(err)})`);
      failed = true;
    }
    const peers = new Map((await readPeers()).map(peer => [peer.id, peer]));
    if (!peers.size) console.log("No paired peers.");
    for (const peer of peers.values()) {
      const name = `${singleLine(peer.name)} (${shortPeerId(peer.id)})`;
      const result = signal.aborted ? null : await handoffUsageSnapshot(peer.id, peer.name, signal);
      if (result?.ok) {
        console.log(`${name}: refreshed (${dates(JSON.parse(result.stdout))})`);
      } else {
        failed = true;
        const cached = await cachedUsageFreshness(peerUsagePath(peer.id)).catch(() => null);
        const reason = signal.aborted ? "interrupted" : singleLine(result?.stderr || "no result from ib watch");
        console.log(`${name}: ${reason}; ${cached ? `kept cached snapshot (${dates(cached)})` : "no cached snapshot"}`);
      }
    }
    return signal.aborted ? 130 : failed ? 1 : 0;
  } finally {
    process.off("SIGINT", interrupt);
  }
}
