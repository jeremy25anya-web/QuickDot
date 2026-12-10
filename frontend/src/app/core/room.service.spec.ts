import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import { decodeChunkFrame, encodeChunkFrame } from './chunk-frame';
import { describeDelivery } from './delivery';
import { FeedItem } from './feed-item';
import { CacheRoom, CachedItem, RoomCache } from './room-cache';
import { RoomService } from './room.service';

/** Minimal stand-in for the browser WebSocket: records what was sent, lets a test push server messages. */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.OPEN;
  binaryType = 'blob';
  bufferedAmount = 0;
  sent: (string | ArrayBuffer)[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  /** Pushes a server message to the client. */
  receive(message: object): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  receiveBinary(buffer: ArrayBuffer): void {
    this.onmessage?.({ data: buffer } as MessageEvent);
  }

  get controlMessages(): { type: string; [key: string]: unknown }[] {
    return this.sent.filter((s): s is string => typeof s === 'string').map((s) => JSON.parse(s));
  }

  get binaryFrames(): ArrayBuffer[] {
    return this.sent.filter((s): s is ArrayBuffer => typeof s !== 'string');
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

function makeFile(name: string, bytes: number, type = 'audio/mpeg'): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

describe('RoomService file transfer', () => {
  let service: RoomService;
  let socket: FakeWebSocket;
  const realWebSocket = globalThis.WebSocket;
  const realCreateObjectUrl = URL.createObjectURL;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    URL.createObjectURL = () => 'blob:test';
    URL.revokeObjectURL = () => undefined;
    // Older jsdom Blobs have no arrayBuffer(); the service only needs the bytes.
    if (!Blob.prototype.arrayBuffer) {
      Blob.prototype.arrayBuffer = function (this: Blob) {
        return new Promise<ArrayBuffer>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.readAsArrayBuffer(this);
        });
      };
    }

    service = TestBed.inject(RoomService);
    service.connect('ABC234');
    socket = FakeWebSocket.instances[0];
    socket.receive({
      type: 'welcome',
      you: { id: 'me', name: 'Brave Otter' },
      participants: [{ id: 'p1', name: 'Quiet Heron' }],
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString()
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    globalThis.WebSocket = realWebSocket;
    URL.createObjectURL = realCreateObjectUrl;
  });

  const startOf = (name: string) => socket.controlMessages.filter((m) => m.type === 'file-start' && m['name'] === name);

  it('counts down from the time the server says is left, whatever this device clock reads', () => {
    const before = Date.now();
    // The server's timestamp looks 40 minutes away to a device running 10 minutes slow.
    socket.receive({
      type: 'welcome',
      you: { id: 'me', name: 'Brave Otter' },
      participants: [],
      expiresAt: new Date(before + 40 * 60_000).toISOString(),
      remainingMs: 30 * 60_000
    });

    expect(service.expiresAt()! - before).toBeGreaterThanOrEqual(30 * 60_000);
    expect(service.expiresAt()! - before).toBeLessThan(31 * 60_000);
  });

  it('does not send any bytes until the server accepts the file', async () => {
    service.sendFile(makeFile('a.mp3', 1000));
    await flush();

    expect(socket.controlMessages.map((m) => m.type)).toEqual(['file-start']);
    expect(socket.binaryFrames).toHaveLength(0);

    const transferId = socket.controlMessages[0]['transferId'] as string;
    socket.receive({ type: 'file-accepted', transferId });
    await vi.waitFor(() => expect(socket.controlMessages.map((m) => m.type)).toEqual(['file-start', 'file-end']));

    expect(socket.binaryFrames).toHaveLength(1);
    expect(decodeChunkFrame(socket.binaryFrames[0]).transferId).toBe(transferId);
    expect(service.items()[0].transfer).toBeUndefined();
  });

  const heron = { id: 'p1', name: 'Quiet Heron' };

  /** Sends a small file and plays the server's side up to file-end. Returns the transfer id. */
  async function sendAndRelay(name = 'doc.pdf'): Promise<string> {
    service.sendFile(makeFile(name, 100, 'application/pdf'));
    await flush();
    const id = startOf(name).at(-1)!['transferId'] as string;
    socket.receive({ type: 'file-accepted', transferId: id });
    await vi.waitFor(() => expect(socket.controlMessages.at(-1)?.type).toBe('file-end'));
    socket.receive({ type: 'file-relayed', transferId: id, recipients: [heron] });
    return id;
  }

  const view = () => describeDelivery(service.items()[0].delivery!, service.participants());

  it('only says Delivered once the receiver confirms', async () => {
    const id = await sendAndRelay();
    expect(view()).toMatchObject({ tone: 'pending', canRetry: false });

    socket.receive({ type: 'file-receipt', transferId: id, by: heron, ok: true });

    expect(view()).toEqual({ label: 'Delivered to Quiet Heron', tone: 'ok', canRetry: false });
  });

  it('offers a retry to just the person who got a broken file', async () => {
    socket.receive({ type: 'joined', id: 'p2', name: 'Amber Fox' });
    const id = await sendAndRelay();
    socket.receive({ type: 'file-receipt', transferId: id, by: { id: 'p2', name: 'Amber Fox' }, ok: true });
    socket.receive({ type: 'file-receipt', transferId: id, by: heron, ok: false });
    expect(view()).toEqual({ label: "Didn't reach Quiet Heron", tone: 'problem', canRetry: true });

    service.retry(service.items()[0].id);
    await flush();

    expect(startOf('doc.pdf').at(-1)).toMatchObject({ transferId: id, to: ['p1'] });
  });

  it('flags a file nobody confirmed, and still accepts a late receipt', async () => {
    vi.useFakeTimers();
    service.sendFile(makeFile('slow.pdf', 100, 'application/pdf'));
    await vi.advanceTimersByTimeAsync(0);
    const id = startOf('slow.pdf')[0]['transferId'] as string;
    socket.receive({ type: 'file-accepted', transferId: id });
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(service.items()[0].delivery).toBeDefined());

    await vi.advanceTimersByTimeAsync(61_000);
    expect(view().label).toBe('Not confirmed by Quiet Heron');

    socket.receive({ type: 'file-receipt', transferId: id, by: heron, ok: true });
    expect(view().tone).toBe('ok');
  });

  it('treats a receiver who leaves before confirming as missed', async () => {
    await sendAndRelay();
    socket.receive({ type: 'left', id: 'p1' });
    expect(view()).toEqual({ label: "Didn't reach Quiet Heron", tone: 'problem', canRetry: false });
  });

  it('reports a file with a missing piece instead of offering it for download', () => {
    socket.receive({ type: 'file-start', from: heron, transferId: 'in-3', name: 'a.pdf', mime: 'application/pdf', size: 10 });
    socket.receiveBinary(encodeChunkFrame('in-3', 1, new Uint8Array(5)));
    socket.receive({ type: 'file-end', from: heron, transferId: 'in-3' });

    expect(service.items()[0].transfer?.state).toBe('failed');
    expect(service.items()[0].url).toBeUndefined();
    expect(socket.controlMessages.at(-1)).toEqual({ type: 'file-received', transferId: 'in-3', ok: false });

    // The retry replaces the broken row rather than adding a second one.
    socket.receive({ type: 'file-start', from: heron, transferId: 'in-3', name: 'a.pdf', mime: 'application/pdf', size: 5 });
    socket.receiveBinary(encodeChunkFrame('in-3', 0, new Uint8Array(5)));
    socket.receive({ type: 'file-end', from: heron, transferId: 'in-3' });

    expect(service.items()).toHaveLength(1);
    expect(service.items()[0].url).toBe('blob:test');
    expect(socket.controlMessages.at(-1)).toEqual({ type: 'file-received', transferId: 'in-3', ok: true });
  });

  it('fails only the refused file and still sends the rest of an album', async () => {
    service.sendFile(makeFile('one.mp3', 500));
    service.sendFile(makeFile('two.mp3', 500));
    service.sendFile(makeFile('three.mp3', 500));
    expect(service.items().map((i) => i.transfer?.state)).toEqual(['queued', 'queued', 'queued']);

    // File 1 is refused outright.
    await flush();
    const first = startOf('one.mp3')[0]['transferId'] as string;
    socket.receive({ type: 'error', code: 'ROOM_ITEM_LIMIT', message: 'This room has reached its item limit', transferId: first });
    await vi.waitFor(() => expect(startOf('two.mp3')).toHaveLength(1));

    // Files 2 and 3 go through.
    socket.receive({ type: 'file-accepted', transferId: startOf('two.mp3')[0]['transferId'] });
    await vi.waitFor(() => expect(startOf('three.mp3')).toHaveLength(1));
    socket.receive({ type: 'file-accepted', transferId: startOf('three.mp3')[0]['transferId'] });
    await vi.waitFor(() => expect(socket.controlMessages.filter((m) => m.type === 'file-end')).toHaveLength(2));

    const [one, two, three] = service.items();
    expect(one.transfer?.state).toBe('failed');
    expect(one.transfer?.error).toContain('item limit');
    expect(two.transfer).toBeUndefined();
    expect(three.transfer).toBeUndefined();
    // No bytes were ever streamed for the refused file.
    const sentIds = socket.binaryFrames.map((b) => decodeChunkFrame(b).transferId);
    expect(sentIds).not.toContain(first);
  });

  it('retries a file the room rate-limited instead of dropping it', async () => {
    vi.useFakeTimers();
    service.sendFile(makeFile('album-11.mp3', 500));
    await vi.advanceTimersByTimeAsync(0);

    const id = startOf('album-11.mp3')[0]['transferId'] as string;
    socket.receive({ type: 'error', code: 'RATE_LIMITED', message: 'Too many uploads in this room', transferId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(service.items()[0].transfer?.state).toBe('waiting');
    expect(startOf('album-11.mp3')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(4_100); // past the retry delay
    expect(startOf('album-11.mp3')).toHaveLength(2);

    socket.receive({ type: 'file-accepted', transferId: id });
    await vi.advanceTimersByTimeAsync(50);
    expect(socket.controlMessages.some((m) => m.type === 'file-end')).toBe(true);
    expect(service.items()[0].transfer).toBeUndefined();
  });

  it('fails a file the server never answers instead of hanging the queue', async () => {
    vi.useFakeTimers();
    service.sendFile(makeFile('silent.mp3', 500));
    await vi.advanceTimersByTimeAsync(10_500);

    expect(service.items()[0].transfer?.state).toBe('failed');
    expect(socket.binaryFrames).toHaveLength(0);
  });

  it('pauses when the socket is backed up and resumes once it drains', async () => {
    vi.useFakeTimers();
    socket.bufferedAmount = 50 * 1024 * 1024;
    service.sendFile(makeFile('big.zip', 300 * 1024)); // two chunks
    await vi.advanceTimersByTimeAsync(0);
    socket.receive({ type: 'file-accepted', transferId: startOf('big.zip')[0]['transferId'] });

    await vi.advanceTimersByTimeAsync(500);
    expect(socket.binaryFrames).toHaveLength(0); // held back

    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.binaryFrames).toHaveLength(2);
  });

  it('stops sending and marks the file failed when the server aborts it mid-stream', async () => {
    vi.useFakeTimers();
    socket.bufferedAmount = 50 * 1024 * 1024; // hold it between chunks
    service.sendFile(makeFile('cut.zip', 600 * 1024));
    await vi.advanceTimersByTimeAsync(0);
    const id = startOf('cut.zip')[0]['transferId'] as string;
    socket.receive({ type: 'file-accepted', transferId: id });
    await vi.advanceTimersByTimeAsync(50);

    socket.receive({ type: 'error', code: 'FILE_TOO_LARGE', message: 'File exceeds the 100 MB limit', transferId: id });
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(100);

    expect(service.items()[0].transfer?.state).toBe('failed');
    expect(socket.controlMessages.some((m) => m.type === 'file-end')).toBe(false);
  });

  it('shows an incoming file with progress, then completes it', () => {
    socket.receive({
      type: 'file-start',
      from: { id: 'p1', name: 'Quiet Heron' },
      transferId: 'in-1',
      name: 'song.mp3',
      mime: 'audio/mpeg',
      size: 10
    });
    expect(service.items()[0].transfer).toEqual({ state: 'receiving', progress: 0 });
    expect(service.items()[0].url).toBeUndefined();

    socket.receiveBinary(encodeChunkFrame('in-1', 0, new Uint8Array(5)));
    expect(service.items()[0].transfer?.progress).toBe(0.5);

    socket.receiveBinary(encodeChunkFrame('in-1', 1, new Uint8Array(5)));
    socket.receive({ type: 'file-end', from: { id: 'p1', name: 'Quiet Heron' }, transferId: 'in-1' });

    const item = service.items()[0];
    expect(item.transfer).toBeUndefined();
    expect(item.url).toBe('blob:test');
    expect(item.size).toBe(10);
  });

  it('drops a half-received file when the sender is aborted', () => {
    socket.receive({
      type: 'file-start',
      from: { id: 'p1', name: 'Quiet Heron' },
      transferId: 'in-2',
      name: 'song.mp3',
      mime: 'audio/mpeg',
      size: 10
    });
    socket.receiveBinary(encodeChunkFrame('in-2', 0, new Uint8Array(5)));

    socket.receive({ type: 'file-aborted', transferId: 'in-2' });

    expect(service.items()).toHaveLength(0);
  });

  // The production crash: a malformed binary frame threw RangeError out of onmessage.
  it('survives a malformed binary frame and keeps handling messages', () => {
    expect(() => socket.receiveBinary(new ArrayBuffer(2))).not.toThrow();
    expect(() => socket.onmessage?.({ data: '{not json' } as MessageEvent)).not.toThrow();

    socket.receive({ type: 'text', from: { id: 'p1', name: 'Quiet Heron' }, id: 'm1', text: 'still here' });
    expect(service.items().at(-1)?.text).toBe('still here');
  });

  it('accepts files up to 100 MB and refuses larger ones before sending anything', () => {
    const tooBig = { name: 'huge.zip', size: 101 * 1024 * 1024, type: 'application/zip' } as File;
    service.sendFile(tooBig);
    expect(socket.sent).toHaveLength(0);
    expect(service.items()).toHaveLength(0);
  });
});

/** Stands in for IndexedDB: what one page load saves, the next can read back. */
class MemoryCache {
  rows = new Map<string, CachedItem & { room: CacheRoom }>();

  async save(room: CacheRoom, item: FeedItem, blob?: Blob): Promise<boolean> {
    const { url: _url, ...stored } = item;
    this.rows.set(item.id, { room, item: stored, blob: blob ?? this.rows.get(item.id)?.blob });
    return true;
  }
  async remove(id: string): Promise<void> {
    this.rows.delete(id);
  }
  async load(code: string, stamp: string): Promise<CachedItem[]> {
    return [...this.rows.values()].filter((r) => r.room.code === code && r.room.stamp === stamp);
  }
  async clear(code: string): Promise<void> {
    for (const [id, row] of this.rows) if (row.room.code === code) this.rows.delete(id);
  }
}

describe('RoomService after a reload', () => {
  const realWebSocket = globalThis.WebSocket;
  const heron = { id: 'p1', name: 'Quiet Heron' };
  const stamp = '2026-01-01T00:30:00Z';
  let cache: MemoryCache;

  beforeEach(() => {
    cache = new MemoryCache();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    URL.createObjectURL = () => 'blob:test';
    URL.revokeObjectURL = () => undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.WebSocket = realWebSocket;
  });

  /** One page load: a fresh service joined to the room, sharing the device's cache. */
  function load(expiresAt = stamp, participants = [heron]) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: RoomCache, useValue: cache }] });
    FakeWebSocket.instances = [];
    const service = TestBed.inject(RoomService);
    service.connect('ABC234');
    const socket = FakeWebSocket.instances[0];
    socket.receive({ type: 'welcome', you: { id: 'me', name: 'Brave Otter' }, participants, expiresAt, remainingMs: 60_000 });
    return { service, socket };
  }

  it('brings back messages, but never into a different room with the same code', async () => {
    load().socket.receive({ type: 'text', from: heron, id: 'm1', text: 'hello' });

    const same = load();
    await flush();
    expect(same.service.items().map((i) => i.text)).toEqual(['hello']);

    const other = load('2026-01-02T00:30:00Z');
    await flush();
    expect(other.service.items()).toHaveLength(0);
  });

  it('finishes a send the reload interrupted, once someone is there to get it', async () => {
    load().service.sendFile(makeFile('album-1.wav', 100, 'audio/wav'));
    await flush();

    const after = load(stamp, []);
    await flush();
    expect(after.service.items()[0].name).toBe('album-1.wav');
    expect(after.socket.controlMessages).toHaveLength(0);

    after.socket.receive({ type: 'joined', ...heron });
    await vi.waitFor(() => expect(after.socket.controlMessages.map((m) => m.type)).toEqual(['file-start']));
  });

  it('forgets the room when you leave it', async () => {
    const { service, socket } = load();
    socket.receive({ type: 'text', from: heron, id: 'm1', text: 'hello' });

    service.leave();
    await flush();

    expect(cache.rows.size).toBe(0);
  });
});
