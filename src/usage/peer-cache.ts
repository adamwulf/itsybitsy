import { renameSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { normalizePeerId, readPeers, type Peer } from "../peers/store";
import { cachedUsageFreshness, usageDirectory, usageIndexPath, verifyReceivedUsage, type UsageFreshness } from "./snapshot";

export function peerUsagePath(id: string, dir = usageDirectory()): string {
  if (normalizePeerId(id) !== id) throw new Error("Invalid authenticated peer id");
  return join(dir, "peers", id + ".sqlite");
}

export type UsageSource =
  | { kind: "local"; indexPath: string }
  | { kind: "peer"; peerId: string; name: string; snapshotPath: string; freshness: UsageFreshness };

/** Local queries can use projectUsageIndex on the private index. Open accepted
 * peer snapshots read-only, with identity scoped by peerId. */
export async function enumerateUsageSources(dir = usageDirectory(), paired = readPeers): Promise<UsageSource[]> {
  const sources: UsageSource[] = [{ kind: "local", indexPath: usageIndexPath(dir) }];
  const peers = new Map((await paired()).map(peer => [peer.id, peer]));
  for (const { id, name } of peers.values()) {
    const path = peerUsagePath(id, dir);
    const freshness = await cachedUsageFreshness(path).catch(() => null);
    if (freshness?.fetchedAt) sources.push({ kind: "peer", peerId: id, name, snapshotPath: path, freshness });
  }
  return sources;
}

interface RefreshOptions {
  signal?: AbortSignal;
  commitAllowed(): Promise<void>;
  verifyClient?(): void;
  now(): number;
}

/** The endpoint owner serializes each peer's complete receive/validate/commit.
 * A different peer has an independent slot and replacement path. */
export class UsagePeerCache {
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(private readonly dir = usageDirectory()) {}

  async refresh(authenticatedId: string, receive: (sink: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
    options: RefreshOptions): Promise<UsageFreshness> {
    const path = peerUsagePath(authenticatedId, this.dir);
    const previous = this.pending.get(authenticatedId);
    const work = (previous ?? Promise.resolve()).catch(() => {}).then(() => this.replace(path, receive, options));
    this.pending.set(authenticatedId, work);
    try {
      return await work;
    } finally {
      if (this.pending.get(authenticatedId) === work) this.pending.delete(authenticatedId);
    }
  }

  private async replace(path: string, receive: (sink: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
    { signal, commitAllowed, verifyClient, now }: RefreshOptions): Promise<UsageFreshness> {
    signal?.throwIfAborted();
    verifyClient?.();
    const temp = path + "." + crypto.randomUUID() + ".tmp";
    await mkdir(join(this.dir, "peers"), { recursive: true, mode: 0o700 });
    try {
      const file = await open(temp, "wx", 0o600);
      try {
        await receive(async chunk => {
          let offset = 0;
          while (offset < chunk.length) {
            signal?.throwIfAborted();
            const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
            if (bytesWritten <= 0) throw new Error("Could not write usage snapshot");
            offset += bytesWritten;
          }
        });
      } finally {
        await file.close();
      }
      signal?.throwIfAborted();
      const freshness = await verifyReceivedUsage(temp, new Date(now()).toISOString());
      await commitAllowed();
      signal?.throwIfAborted();
      verifyClient?.();
      renameSync(temp, path);
      return freshness;
    } finally {
      await rm(temp, { force: true });
    }
  }
}
