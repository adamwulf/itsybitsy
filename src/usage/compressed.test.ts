import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { constants, createZstdCompress } from "node:zlib";
import { createCliFixture, type CliFixture } from "../test-cli-runner";
import type { UsageReport } from "./report";

// A single test can run several isolated scans, each in its own CLI process.
setDefaultTimeout(60_000);

const session = "4d6698e9-4c4a-4c24-9b48-92ad2aa58fb1";
const otherSession = "493362e7-3752-4474-9435-4b3cc9d238ea";
const rollout = `rollout-2026-11-02T01-00-00-${session}.jsonl`;

function record(second: number, type: string, payload: unknown): string {
  const timestamp = `2026-11-02T01:00:${String(second).padStart(2, "0")}Z`;
  return JSON.stringify({ timestamp, type, payload });
}

const metadata = () => record(0, "session_meta", { id: session, model_provider: "openai", source: "cli" });
const context = () => record(1, "turn_context", { model: "gpt-5.5", turn_id: "turn-1" });

function token(second: number, count: number, delta = count): string {
  const usage = (n: number) => ({ input_tokens: 10 * n, output_tokens: n, cached_input_tokens: 2 * n });
  return record(second, "event_msg", {
    type: "token_count", info: { total_token_usage: usage(count), last_token_usage: usage(delta) },
  });
}

async function write(path: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, data);
}

async function scan(fixture: CliFixture, ...args: string[]): Promise<UsageReport> {
  const result = await fixture.run(["usage", "scan", "--json", ...args]);
  expect(result.stderr).toContain("Reconciling session ownership and usage");
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}

test("imports compressed rollouts from the default and custom Codex roots", async () => {
  const fixture = await createCliFixture();
  try {
    await fixture.writeRegistry({ version: 1, repos: [] });
    const path = join(fixture.home, ".codex", "sessions", "2026", "11", "02", rollout + ".zst");
    const largeRecord = record(2, "response_item", {
      type: "function_call_output", output: randomBytes(350 * 1024).toString("hex") + "🧪",
    });
    const contents = Buffer.from([metadata(), context(), largeRecord, "broken record", token(3, 5)].join("\n"));
    // A frame boundary can be mid-record and even mid-code point.
    const split = contents.indexOf("🧪") + 1;
    const firstFrame = Bun.zstdCompressSync(contents.subarray(0, split));
    expect(firstFrame.length).toBeGreaterThan(256 * 1024);
    // Put the next frame's magic across a file read boundary.
    const skippableFrame = Buffer.alloc(512 * 1024 - 2 - firstFrame.length);
    skippableFrame.writeUInt32LE(0x184d2a50);
    skippableFrame.writeUInt32LE(skippableFrame.length - 8, 4);
    const packed = Buffer.concat([firstFrame, skippableFrame, Bun.zstdCompressSync(contents.subarray(split))]);
    await write(path, packed);
    const custom = join(fixture.root, "relocated-codex");
    // Missing session_meta falls back to the UUID in the rollout filename.
    await write(join(custom, `rollout-2026-11-02T01-00-00-${otherSession}.jsonl.zst`),
      Bun.zstdCompressSync([context(), token(2, 7)].join("\n")));
    await write(join(fixture.home, ".claude", "projects", "ignored.jsonl.zst"), packed);
    const archive = join(fixture.home, ".codex", "archived_sessions");
    const missing = join(fixture.root, "missing-codex");

    const first = await scan(fixture, "--session-root", `codex=${custom}`, "--session-root", `codex=${missing}`);
    expect(first.files).toMatchObject({ new: 2, unreadable: 0 });
    expect(first.tokens.standalone).toMatchObject({ input: 120, output: 12, cacheRead: 24 });
    expect(first.attribution.standalone).toBe(2);
    expect(first.warnings).toContainEqual({ code: "malformed", count: 1, path });
    expect(first.warnings).toContainEqual({ code: "missing-root", path: missing });
    expect(first.warnings.some(warning => warning.path === archive)).toBe(false);
    expect(Buffer.from(await Bun.file(path).bytes()).equals(packed)).toBe(true);

    const repeat = await scan(fixture, "--session-root", `codex=${custom}`, "--session-root", `codex=${archive}`);
    expect(repeat.files).toMatchObject({ new: 0, updated: 0, unchanged: 2 });
    expect(repeat.tokens).toEqual(first.tokens);
    expect(repeat.warnings).toContainEqual({ code: "missing-root", path: archive });
  } finally {
    await fixture.cleanup();
  }
});

test("deduplicates across compression and keeps a plain file's append cursor", async () => {
  const fixture = await createCliFixture();
  try {
    await fixture.writeRegistry({ version: 1, repos: [] });
    const plain = join(fixture.home, ".codex", "sessions", rollout);
    const compressed = plain + ".zst";
    const prefix = [metadata(), context(), token(2, 5), ""].join("\n");
    const complete = prefix + token(3, 7, 2) + "\n";
    await write(plain, complete.slice(0, -1));

    const first = await scan(fixture);
    expect(first.tokens.standalone.output).toBe(5);
    const db = new Database(first.indexPath, { readonly: true });
    try {
      const source = db.query<{ id: number; offset: number }, [string]>(
        "SELECT id, offset FROM sources WHERE path = ? AND superseded = 0",
      );
      const initial = source.get(plain)!;
      expect(initial.offset).toBe(Buffer.byteLength(prefix));

      await write(compressed, Bun.zstdCompressSync(complete));
      const both = await scan(fixture);
      expect(both.files).toMatchObject({ new: 1, unchanged: 1 });
      expect(both.tokens.standalone.output).toBe(7);
      expect(both.attribution.standalone).toBe(1);
      expect(source.get(plain)).toEqual(initial);

      await appendFile(plain, "\n");
      const appended = await scan(fixture);
      expect(appended.files).toMatchObject({ updated: 1, unchanged: 1 });
      expect(appended.tokens).toEqual(both.tokens);
      expect(source.get(plain)).toEqual({ id: initial.id, offset: Buffer.byteLength(complete) });

      await unlink(plain);
      const compressedOnly = await scan(fixture, "--rescan");
      expect(compressedOnly.tokens).toEqual(both.tokens);
      expect(compressedOnly.files.retained).toBeGreaterThan(0);

      await write(plain, complete);
      await unlink(compressed);
      const plainOnly = await scan(fixture);
      expect(plainOnly.tokens).toEqual(both.tokens);
    } finally {
      db.close();
    }
  } finally {
    await fixture.cleanup();
  }
});

test("retains committed usage after a damaged stream and retries repaired data", async () => {
  const fixture = await createCliFixture();
  try {
    await fixture.writeRegistry({ version: 1, repos: [] });
    const archive = join(fixture.home, ".codex", "archived_sessions", rollout + ".zst");
    const opening = [metadata(), context(), token(2, 5), ""].join("\n");
    await write(archive, Bun.zstdCompressSync(opening));
    const first = await scan(fixture);
    expect(first.tokens.standalone.output).toBe(5);

    // Match streaming encoders that omit the decompressed size and add a checksum.
    const revised = Bun.zstdCompressSync(opening + token(3, 12, 7) + "\n");
    const compressor = createZstdCompress({
      params: { [constants.ZSTD_c_contentSizeFlag]: 0, [constants.ZSTD_c_checksumFlag]: 1 },
    });
    const ending = Buffer.concat(await Array.fromAsync(Readable.from([token(4, 16, 4)]).pipe(compressor)));
    const wrongChecksum = Buffer.from(ending);
    const lastByte = wrongChecksum.length - 1;
    wrongChecksum.writeUInt8(wrongChecksum.readUInt8(lastByte) ^ 1, lastByte);
    for (const damaged of [ending.subarray(0, -1), wrongChecksum, Buffer.concat([ending, Buffer.from("junk")])]) {
      await Bun.write(archive, Buffer.concat([revised, damaged]));
      const failed = await scan(fixture);
      expect(failed.files).toMatchObject({ new: 0, updated: 0, unreadable: 1, retained: 1 });
      expect(failed.tokens).toEqual(first.tokens);
      expect(failed.warnings).toContainEqual({ code: "unreadable-session", path: archive });
    }

    // The last valid record is unterminated. A later partial tail should stay pending.
    await Bun.write(archive, Buffer.concat([revised, ending]));
    const repaired = await scan(fixture);
    expect(repaired.files).toMatchObject({ updated: 1, unreadable: 0, retained: 0 });
    expect(repaired.tokens.standalone.output).toBe(16);
    await Bun.write(archive, Buffer.concat([revised, ending, Bun.zstdCompressSync('\n{"type":')]));
    const partialTail = await scan(fixture);
    expect(partialTail.files).toMatchObject({ updated: 1, unreadable: 0, retained: 0 });
    expect(partialTail.tokens).toEqual(repaired.tokens);
  } finally {
    await fixture.cleanup();
  }
});
