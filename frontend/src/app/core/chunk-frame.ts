// Binary wire framing for file-chunk, mirroring
// backend/src/main/java/ca/amartian/quickdot/relay/ChunkFrame.java:
//   [4 bytes: transferId UTF-8 byte length (uint32, big-endian)]
//   [N bytes: transferId, UTF-8]
//   [8 bytes: sequence number (uint64, big-endian)]
//   [remaining bytes: chunk payload]

export interface ChunkFrame {
  transferId: string;
  sequence: number;
  payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeChunkFrame(transferId: string, sequence: number, payload: Uint8Array): ArrayBuffer {
  const idBytes = encoder.encode(transferId);
  const buffer = new ArrayBuffer(4 + idBytes.length + 8 + payload.length);
  const view = new DataView(buffer);
  let offset = 0;
  view.setUint32(offset, idBytes.length);
  offset += 4;
  new Uint8Array(buffer, offset, idBytes.length).set(idBytes);
  offset += idBytes.length;
  view.setBigUint64(offset, BigInt(sequence));
  offset += 8;
  new Uint8Array(buffer, offset).set(payload);
  return buffer;
}

/** A binary frame that doesn't match the wire format. Callers drop the frame; it must never escape as a RangeError. */
export class ChunkFrameError extends Error {
  constructor(reason: string) {
    super(`Malformed chunk frame: ${reason}`);
    this.name = 'ChunkFrameError';
  }
}

const LENGTH_PREFIX_BYTES = 4;
const SEQUENCE_BYTES = 8;
/** Transfer ids are UUIDs; anything wildly longer is garbage, not a real frame. */
const MAX_ID_BYTES = 256;

export function decodeChunkFrame(buffer: ArrayBuffer): ChunkFrame {
  if (!(buffer instanceof ArrayBuffer)) {
    throw new ChunkFrameError('not a binary buffer');
  }
  if (buffer.byteLength < LENGTH_PREFIX_BYTES + SEQUENCE_BYTES) {
    throw new ChunkFrameError(`${buffer.byteLength} bytes is too short for a header`);
  }
  const view = new DataView(buffer);
  let offset = 0;
  const idLength = view.getUint32(offset);
  offset += LENGTH_PREFIX_BYTES;
  if (idLength === 0 || idLength > MAX_ID_BYTES || offset + idLength + SEQUENCE_BYTES > buffer.byteLength) {
    throw new ChunkFrameError(`transfer id length ${idLength} does not fit in ${buffer.byteLength} bytes`);
  }
  const transferId = decoder.decode(new Uint8Array(buffer, offset, idLength));
  offset += idLength;
  const sequence = Number(view.getBigUint64(offset));
  offset += SEQUENCE_BYTES;
  const payload = new Uint8Array(buffer, offset);
  return { transferId, sequence, payload };
}
