import { ChunkFrameError, decodeChunkFrame, encodeChunkFrame } from './chunk-frame';

describe('chunk frames', () => {
  it('round-trips a frame', () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const decoded = decodeChunkFrame(encodeChunkFrame('transfer-1', 7, payload));
    expect(decoded.transferId).toBe('transfer-1');
    expect(decoded.sequence).toBe(7);
    expect(Array.from(decoded.payload)).toEqual([1, 2, 3, 4, 5]);
  });

  it('round-trips an empty payload', () => {
    const decoded = decodeChunkFrame(encodeChunkFrame('t', 0, new Uint8Array(0)));
    expect(decoded.payload.length).toBe(0);
  });

  // Production saw an uncaught RangeError from getUint32 on a frame shorter than its header.
  it('rejects a frame shorter than its header with ChunkFrameError, not RangeError', () => {
    expect(() => decodeChunkFrame(new ArrayBuffer(0))).toThrowError(ChunkFrameError);
    expect(() => decodeChunkFrame(new ArrayBuffer(3))).toThrowError(ChunkFrameError);
    expect(() => decodeChunkFrame(new ArrayBuffer(11))).toThrowError(ChunkFrameError);
  });

  it('rejects an id length that runs past the end of the frame', () => {
    const buffer = new ArrayBuffer(16);
    new DataView(buffer).setUint32(0, 5_000);
    expect(() => decodeChunkFrame(buffer)).toThrowError(ChunkFrameError);
  });

  it('rejects a zero-length transfer id', () => {
    expect(() => decodeChunkFrame(new ArrayBuffer(16))).toThrowError(ChunkFrameError);
  });

  it('rejects something that is not an ArrayBuffer', () => {
    expect(() => decodeChunkFrame(new Blob(['x']) as unknown as ArrayBuffer)).toThrowError(ChunkFrameError);
  });
});
