import { compose, Readable } from "node:stream";
import { createZstdDecompress } from "node:zlib";

type ReadRange = (start: number, length: number) => Promise<Buffer>;

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f;
const CHUNK_SIZE = 256 * 1024;
const HEADER_LOOKAHEAD = 7;

// Bun's streaming decoder can return output for a truncated frame and can
// ignore a second frame in the same write. Follow the frame and block sizes
// (RFC 8878 §3.1–3.2) so writes stop at frame boundaries and EOF is verified.
// The decoder still validates compressed content, including any checksum.
async function* framedChunks(size: number, read: ReadRange): AsyncGenerator<Buffer> {
  let nextHeader = 0;
  let atFrameHeader = true;
  let checksumSize = 0;
  for (let start = 0; start < size;) {
    const end = Math.min(start + CHUNK_SIZE, size);
    const chunk = await read(start, Math.min(end + HEADER_LOOKAHEAD, size) - start);
    let emitted = 0;
    while (nextHeader < end) {
      const position = nextHeader - start;
      // End each write at a header or read boundary. Output per decoder write
      // stays bounded even when a single small input chunk holds many blocks.
      if (position > emitted) yield chunk.subarray(emitted, position);
      emitted = position;
      if (atFrameHeader) {
        const magic = chunk.readUInt32LE(position);
        if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
          nextHeader += 8 + chunk.readUInt32LE(position + 4);
        } else {
          if (magic !== ZSTD_MAGIC) throw new Error("Invalid Zstandard frame");
          const descriptor = chunk.readUInt8(position + 4);
          const singleSegment = (descriptor & 0x20) !== 0;
          const windowDescriptorLength = singleSegment ? 0 : 1;
          const dictionaryIdLength = [0, 1, 2, 4][descriptor & 3]!;
          const contentSizeLength = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >>> 6]!;
          checksumSize = descriptor & 4 ? 4 : 0;
          nextHeader += 5 + windowDescriptorLength + dictionaryIdLength + contentSizeLength;
          atFrameHeader = false;
        }
      } else {
        const block = chunk.readUIntLE(position, 3);
        const runLengthEncoded = ((block >>> 1) & 3) === 1;
        nextHeader += 3 + (runLengthEncoded ? 1 : block >>> 3);
        if (block & 1) {
          nextHeader += checksumSize;
          atFrameHeader = true;
        }
      }
      if (nextHeader > size) throw new Error("Truncated Zstandard frame");
    }
    yield chunk.subarray(emitted, end - start);
    start = end;
  }
  if (!size || !atFrameHeader || nextHeader !== size) throw new Error("Incomplete Zstandard stream");
}

export async function* decompressZstd(size: number, read: ReadRange): AsyncGenerator<Buffer> {
  const stream = compose(Readable.from(framedChunks(size, read)), createZstdDecompress());
  try {
    for await (const chunk of stream) yield chunk;
  } catch (cause) {
    throw Object.assign(new Error("Unreadable Zstandard stream", { cause }), { code: "EIO" });
  }
}
