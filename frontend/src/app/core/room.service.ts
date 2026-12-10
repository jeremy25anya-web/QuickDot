import { Injectable, computed, inject, signal } from '@angular/core';
import { environment } from '../../environments/environment';
import { ChunkFrameError, decodeChunkFrame, encodeChunkFrame } from './chunk-frame';
import { Delivery } from './delivery';
import { FeedItem, TransferStatus } from './feed-item';
import {
  ACCEPT_TIMEOUT_MS,
  BLOCKED_EXTENSIONS,
  CHUNK_SIZE_BYTES,
  CONFIRM_TIMEOUT_MS,
  MAX_FILE_BYTES,
  RATE_LIMIT_MAX_RETRIES,
  RATE_LIMIT_RETRY_MS,
  RECONNECT_WAIT_MS,
  UPLOAD_BUFFER_HIGH_WATER_BYTES,
  fileExtension,
  formatSize
} from './limits';
import {
  ErrorMessage,
  FileAbortedMessage,
  FileAcceptedMessage,
  FileEndMessage,
  FileReceiptMessage,
  FileRelayedMessage,
  FileStartMessage,
  IncomingTextMessage,
  JoinedMessage,
  LeftMessage,
  ParticipantView,
  RoomEndedMessage,
  ServerMessage,
  WelcomeMessage
} from './protocol';
import { CacheRoom, RoomCache } from './room-cache';
import { ToastService } from './toast.service';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000];
/** One colour per other person (styles.scss --p0..--p6); you stay neutral. */
export const PARTICIPANT_COLOURS = 7;

interface IncomingTransfer {
  from: ParticipantView;
  name: string;
  mime: string;
  size: number;
  received: number;
  parts: Uint8Array[];
  /** The chunk we expect next; a jump means one went missing. */
  nextSequence: number;
  broken: boolean;
}

/** What the server said about a file-start: accepted, refused with a reason, or never answered. */
type AcceptOutcome = { ok: true } | { ok: false; code: string; message: string };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function randomId(): string {
  return crypto.randomUUID();
}

/**
 * Owns the single active room's WebSocket connection and all room state.
 * One room is active at a time app-wide (matches the prototype and the
 * backend's one-connection-per-participant model) — connect() resets state.
 */
@Injectable({ providedIn: 'root' })
export class RoomService {
  private readonly toast = inject(ToastService);
  private readonly cache = inject(RoomCache);

  readonly code = signal<string | null>(null);
  readonly you = signal<ParticipantView | null>(null);
  readonly participants = signal<ParticipantView[]>([]);
  readonly items = signal<FeedItem[]>([]);
  readonly expiresAt = signal<number | null>(null);
  readonly connectionState = signal<ConnectionState>('connecting');
  /** Set when the server rejects the connection outright (room gone/full). */
  readonly fatalError = signal<string | null>(null);
  /** The server's error code behind fatalError, e.g. ROOM_FULL. */
  readonly fatalCode = signal<string | null>(null);
  /** Name of whoever ended the room for everyone, once they have. */
  readonly endedBy = signal<string | null>(null);
  readonly uploading = signal(false);
  /**
   * Colour slot per other participant, for this viewer only: the first
   * person you meet gets 0, the next 1, and so on. A slot is kept for the
   * life of the room, so someone's old messages keep their colour after
   * they leave.
   */
  readonly slots = signal<ReadonlyMap<string, number>>(new Map());

  readonly connected = computed(() => this.participants().length > 0);

  private socket: WebSocket | null = null;
  private readonly incomingTransfers = new Map<string, IncomingTransfer>();
  private intentionalClose = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Uploads run one at a time (spec §6: 1 concurrent upload per connection). */
  private uploadQueue: Promise<void> = Promise.resolve();
  /** Bumped on every reset, so queued uploads from a previous room are dropped. */
  private generation = 0;
  /** Resolvers for file-starts still waiting on the server's accept/refuse. */
  private readonly acceptWaiters = new Map<string, (outcome: AcceptOutcome) => void>();
  /** Server errors that named a transfer, so a mid-stream upload notices it was cut off. */
  private readonly transferErrors = new Map<string, ErrorMessage>();
  /** The files behind our own rows, kept so Retry can send them again. */
  private readonly outgoingFiles = new Map<string, File>();
  private readonly confirmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cacheRoom: CacheRoom | null = null;
  private cacheFailureShown = false;
  /** Sends a reload interrupted, waiting for someone to send them to. */
  private interrupted: string[] = [];

  connect(code: string): void {
    this.reset();
    this.intentionalClose = false;
    this.reconnectAttempt = 0;
    this.code.set(code);
    this.openSocket(code);
  }

  leave(): void {
    // Leaving is deliberate, so this device's copy goes too. A full room just means "try again".
    const code = this.code();
    if (code && this.fatalCode() !== 'ROOM_FULL') {
      void this.cache.clear(code);
    }
    this.intentionalClose = true;
    clearTimeout(this.reconnectTimer);
    this.reset();
  }

  private openSocket(code: string): void {
    this.connectionState.set(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const socket = new WebSocket(`${environment.wsBaseUrl}/ws/${code}`);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;

    socket.onmessage = (event) => this.handleMessage(event);
    socket.onclose = () => this.handleSocketDown(socket, code);
    socket.onerror = () => this.handleSocketDown(socket, code);
  }

  private handleSocketDown(socket: WebSocket, code: string): void {
    if (this.socket !== socket) {
      return; // a newer socket already superseded this one
    }
    if (this.intentionalClose || this.fatalError() || this.endedBy()) {
      return; // spec Stage 6 doesn't reconnect after an intentional leave or a room-gone/full rejection
    }
    this.connectionState.set('reconnecting');
    const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      if (!this.intentionalClose) {
        this.openSocket(code);
      }
    }, delay);
  }

  sendText(text: string): void {
    const trimmed = text.trim();
    const me = this.you();
    if (!trimmed || !me || !this.isOpen()) {
      return;
    }
    this.appendItem({
      id: randomId(),
      kind: 'text',
      outgoing: true,
      senderName: me.name,
      at: Date.now(),
      text: trimmed
    });
    this.persist(this.items().at(-1)!.id);
    this.send({ type: 'text', text: trimmed });
  }

  /**
   * Checks the file against the limits straight away, shows it in the feed as
   * queued, then sends it when its turn comes. Several files (a multi-select,
   * an album, a drop, a paste) go one after another, each reporting its own
   * progress and its own failure.
   */
  sendFile(file: File): Promise<void> {
    const me = this.you();
    if (!me || !this.isOpen()) {
      return this.uploadQueue;
    }
    if (file.size > MAX_FILE_BYTES) {
      this.toast.show(`${file.name} is ${formatSize(file.size)}. The limit is ${formatSize(MAX_FILE_BYTES)}.`, true);
      return this.uploadQueue;
    }
    const ext = fileExtension(file.name);
    if (BLOCKED_EXTENSIONS.includes(ext)) {
      this.toast.show(`Can't send .${ext} files. Executables are blocked.`, true);
      return this.uploadQueue;
    }
    const transferId = randomId();
    this.appendItem({
      id: transferId,
      kind: file.type.startsWith('image/') ? 'image' : 'file',
      outgoing: true,
      senderName: me.name,
      at: Date.now(),
      name: file.name,
      mime: file.type,
      size: file.size,
      url: URL.createObjectURL(file),
      transfer: { state: 'queued', progress: 0 }
    });
    this.outgoingFiles.set(transferId, file);
    this.persist(transferId, file);
    return this.enqueue(file, transferId, transferId);
  }

  /** Sends a file again, only to the people here who haven't confirmed getting it. */
  retry(itemId: string): Promise<void> {
    const item = this.items().find((i) => i.id === itemId);
    const file = this.outgoingFiles.get(itemId);
    const me = this.you();
    if (!item || !file || !me || !this.isOpen() || item.transfer?.state === 'queued') {
      return this.uploadQueue;
    }
    const previous = item.delivery;
    const to = this.participants().filter((p) => !previous?.confirmed.includes(p.id));
    if (to.length === 0) {
      this.toast.show('No one else is here to receive it.', true);
      return this.uploadQueue;
    }
    // The server ties a transfer id to the connection that first used it, so after a reconnect we need a new one.
    const wireId = previous && previous.sentAs === me.id ? previous.wireId : randomId();
    clearTimeout(this.confirmTimers.get(itemId));
    this.patchItem(itemId, { transfer: { state: 'queued', progress: 0 } });
    return this.enqueue(file, itemId, wireId, to);
  }

  private enqueue(file: File, itemId: string, wireId: string, to?: ParticipantView[]): Promise<void> {
    const generation = this.generation;
    this.uploadQueue = this.uploadQueue.then(() =>
      generation === this.generation ? this.upload(file, itemId, wireId, generation, to) : undefined
    );
    return this.uploadQueue;
  }

  /** Ends the room for everyone. The server checks the host token and closes every connection. */
  endRoom(hostToken: string): void {
    this.send({ type: 'end-room', hostToken });
  }

  /** Sends one file. Never throws: every outcome ends up on the file's own feed row. */
  private async upload(
    file: File,
    itemId: string,
    wireId: string,
    generation: number,
    to?: ParticipantView[]
  ): Promise<void> {
    this.uploading.set(true);
    try {
      if (!(await this.waitForOpen(generation))) {
        return this.failUpload(itemId, generation, 'Lost the connection before this could send.');
      }
      const sentAs = this.you()?.id ?? '';
      const expected = to ?? this.participants();
      const refused = await this.requestTransfer(file, itemId, wireId, generation, to);
      if (refused) {
        return this.failUpload(itemId, generation, refused);
      }
      const cutOff = await this.streamChunks(file, itemId, wireId, generation);
      if (cutOff || !this.isOpen()) {
        return this.failUpload(itemId, generation, cutOff ?? 'The connection dropped while sending.');
      }
      this.send({ type: 'file-end', transferId: wireId });
      this.awaitReceipts(itemId, wireId, sentAs, expected);
    } catch {
      this.failUpload(itemId, generation, 'Something went wrong sending this file.');
    } finally {
      this.acceptWaiters.delete(wireId);
      this.transferErrors.delete(wireId);
      if (generation === this.generation) {
        this.uploading.set(false);
      }
    }
  }

  /**
   * Opens the transfer and waits for the server's verdict before any bytes go
   * out. If the room is momentarily over its upload rate, waits and tries
   * again instead of dropping the file. Returns a reason string if refused.
   */
  private async requestTransfer(
    file: File,
    itemId: string,
    wireId: string,
    generation: number,
    to?: ParticipantView[]
  ): Promise<string | null> {
    for (let attempt = 0; attempt <= RATE_LIMIT_MAX_RETRIES; attempt++) {
      if (generation !== this.generation) return 'Left the room.';
      this.transferErrors.delete(wireId);
      const verdict = this.awaitAccept(wireId);
      this.send({
        type: 'file-start',
        transferId: wireId,
        name: file.name,
        mime: file.type,
        size: file.size,
        ...(to ? { to: to.map((p) => p.id) } : {})
      });
      const outcome = await verdict;
      if (outcome.ok) {
        this.patchItem(itemId, { transfer: { state: 'sending', progress: 0 } });
        return null;
      }
      if (outcome.code !== 'RATE_LIMITED') {
        return outcome.message;
      }
      this.patchItem(itemId, { transfer: { state: 'waiting', progress: 0 } });
      await sleep(RATE_LIMIT_RETRY_MS);
    }
    return 'The room stayed too busy to send this.';
  }

  /** Everything is on its way; now track who actually gets it. */
  private awaitReceipts(itemId: string, wireId: string, sentAs: string, expected: ParticipantView[]): void {
    const previous = this.items().find((i) => i.id === itemId)?.delivery;
    // On a retry, people who already confirmed stay confirmed.
    const done = previous?.expected.filter((p) => previous.confirmed.includes(p.id)) ?? [];
    this.patchItem(itemId, {
      transfer: undefined,
      delivery: {
        wireId,
        sentAs,
        expected: [...done, ...expected],
        confirmed: done.map((p) => p.id),
        failed: [],
        overdue: false
      }
    });
    this.persist(itemId);
    clearTimeout(this.confirmTimers.get(itemId));
    this.confirmTimers.set(
      itemId,
      setTimeout(() => this.patchDelivery(itemId, () => ({ overdue: true })), CONFIRM_TIMEOUT_MS)
    );
  }

  private patchDelivery(itemId: string, change: (delivery: Delivery) => Partial<Delivery>): void {
    this.items.update((current) =>
      current.map((item) =>
        item.id === itemId && item.delivery ? { ...item, delivery: { ...item.delivery, ...change(item.delivery) } } : item
      )
    );
    if (this.items().some((i) => i.id === itemId && i.delivery)) {
      this.persist(itemId);
    }
  }

  private itemSentAs(wireId: string): FeedItem | undefined {
    return this.items().find((i) => i.outgoing && i.delivery?.wireId === wireId);
  }

  private handleFileRelayed(message: FileRelayedMessage): void {
    const item = this.itemSentAs(message.transferId);
    if (!item) return;
    // The server's list is the truth about who it was passed to.
    this.patchDelivery(item.id, (d) => ({
      expected: [...d.expected.filter((p) => d.confirmed.includes(p.id)), ...message.recipients]
    }));
  }

  private handleFileReceipt(message: FileReceiptMessage): void {
    const item = this.itemSentAs(message.transferId);
    if (!item) return;
    const id = message.by.id;
    this.patchDelivery(item.id, (d) => ({
      expected: d.expected.some((p) => p.id === id) ? d.expected : [...d.expected, message.by],
      confirmed: message.ok ? [...d.confirmed, id] : d.confirmed,
      failed: message.ok ? d.failed.filter((f) => f !== id) : [...d.failed, id]
    }));
  }

  private awaitAccept(transferId: string): Promise<AcceptOutcome> {
    return new Promise<AcceptOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.acceptWaiters.delete(transferId);
        resolve({ ok: false, code: 'TIMEOUT', message: "The server didn't respond, so this wasn't sent." });
      }, ACCEPT_TIMEOUT_MS);
      this.acceptWaiters.set(transferId, (outcome) => {
        clearTimeout(timer);
        this.acceptWaiters.delete(transferId);
        resolve(outcome);
      });
    });
  }

  /** Streams the file with backpressure. Returns a reason string if it was cut off. */
  private async streamChunks(
    file: File,
    itemId: string,
    transferId: string,
    generation: number
  ): Promise<string | null> {
    let sequence = 0;
    for (let offset = 0; offset < file.size; offset += CHUNK_SIZE_BYTES) {
      const socket = this.socket;
      if (generation !== this.generation || !socket || socket.readyState !== WebSocket.OPEN) {
        return 'The connection dropped while sending.';
      }
      const cutOff = this.transferErrors.get(transferId);
      if (cutOff) return cutOff.message;

      // Don't let the browser pile up the whole file in the socket's send buffer.
      while (socket.bufferedAmount > UPLOAD_BUFFER_HIGH_WATER_BYTES) {
        await sleep(15);
        if (generation !== this.generation || socket.readyState !== WebSocket.OPEN) {
          return 'The connection dropped while sending.';
        }
      }

      const slice = file.slice(offset, offset + CHUNK_SIZE_BYTES);
      const buffer = new Uint8Array(await slice.arrayBuffer());
      socket.send(encodeChunkFrame(transferId, sequence, buffer));
      sequence++;
      this.patchItem(itemId, {
        transfer: { state: 'sending', progress: Math.min(1, (offset + buffer.length) / Math.max(1, file.size)) }
      });
    }
    return null;
  }

  /** Waits (briefly) for a dropped connection to come back, so a blip doesn't fail a whole album. */
  private async waitForOpen(generation: number): Promise<boolean> {
    const deadline = Date.now() + RECONNECT_WAIT_MS;
    while (!this.isOpen()) {
      if (generation !== this.generation || this.intentionalClose || Date.now() > deadline) {
        return false;
      }
      await sleep(250);
    }
    return generation === this.generation;
  }

  private failUpload(transferId: string, generation: number, reason: string): void {
    if (generation !== this.generation) return;
    const failed: TransferStatus = { state: 'failed', progress: 0, error: reason };
    this.patchItem(transferId, { transfer: failed });
    this.persist(transferId);
    const item = this.items().find((i) => i.id === transferId);
    this.toast.show(`${item?.name ?? 'A file'} didn't send. ${reason}`, true);
  }

  private patchItem(id: string, patch: Partial<FeedItem>): void {
    this.items.update((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }

  private isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private send(message: unknown): void {
    if (this.isOpen()) {
      this.socket!.send(JSON.stringify(message));
    }
  }

  private handleMessage(event: MessageEvent<string | ArrayBuffer>): void {
    // One bad frame must never take the connection's message handling down with it.
    try {
      if (typeof event.data === 'string') {
        this.handleControlMessage(JSON.parse(event.data) as ServerMessage);
      } else {
        this.handleChunk(event.data);
      }
    } catch (error) {
      if (!(error instanceof ChunkFrameError || error instanceof SyntaxError)) {
        throw error;
      }
      // Malformed frame or JSON: drop it. A transfer it belonged to simply
      // won't complete cleanly, and the sender's file-end or abort resolves it.
    }
  }

  private handleControlMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'welcome':
        this.handleWelcome(message);
        break;
      case 'joined':
        this.handleJoined(message);
        break;
      case 'left':
        this.handleLeft(message);
        break;
      case 'text':
        this.handleIncomingText(message);
        break;
      case 'file-start':
        this.handleFileStart(message);
        break;
      case 'file-end':
        this.handleFileEnd(message);
        break;
      case 'file-relayed':
        this.handleFileRelayed(message);
        break;
      case 'file-receipt':
        this.handleFileReceipt(message);
        break;
      case 'file-accepted':
        this.handleFileAccepted(message);
        break;
      case 'file-aborted':
        this.handleFileAborted(message);
        break;
      case 'ping':
        this.send({ type: 'pong' });
        break;
      case 'room-ended':
        this.handleRoomEnded(message);
        break;
      case 'error':
        this.handleError(message);
        break;
    }
  }

  private handleWelcome(message: WelcomeMessage): void {
    const firstWelcome = !this.you();
    if (!firstWelcome) {
      this.settleAfterReconnect();
    }
    this.reconnectAttempt = 0;
    this.you.set(message.you);
    this.participants.set(message.participants);
    message.participants.forEach((p) => this.assignSlot(p.id));
    // Anchor the deadline to this device's clock: a phone running 10 minutes slow would otherwise show 40.
    this.expiresAt.set(
      message.remainingMs === undefined ? Date.parse(message.expiresAt) : Date.now() + message.remainingMs
    );
    this.connectionState.set('open');
    this.cacheRoom = { code: this.code()!, stamp: message.expiresAt, expiresAt: this.expiresAt()! };
    if (firstWelcome) {
      void this.restore(this.cacheRoom, this.generation);
    }
  }

  /** We're a new participant to the server now: nothing in flight on the old connection will finish. */
  private settleAfterReconnect(): void {
    for (const id of this.incomingTransfers.keys()) {
      this.patchItem(id, {
        transfer: { state: 'failed', progress: 0, error: 'The connection dropped before this finished arriving.' }
      });
    }
    this.incomingTransfers.clear();
    for (const item of this.items()) {
      this.patchDelivery(item.id, () => ({ overdue: true }));
    }
  }

  private handleJoined(message: JoinedMessage): void {
    this.participants.update((current) => [...current, { id: message.id, name: message.name }]);
    this.assignSlot(message.id);
    this.resumeInterrupted();
  }

  /** Brings back what this tab had before it reloaded. */
  private async restore(room: CacheRoom, generation: number): Promise<void> {
    const cached = await this.cache.load(room.code, room.stamp);
    if (generation !== this.generation || cached.length === 0) return;
    const known = new Set(this.items().map((i) => i.id));
    const restored: FeedItem[] = [];
    for (const { item, blob } of cached) {
      if (known.has(item.id)) continue;
      const copy: FeedItem = { ...item, url: blob ? URL.createObjectURL(blob) : undefined };
      if (copy.outgoing && copy.kind !== 'text') {
        if (blob) {
          this.outgoingFiles.set(copy.id, new File([blob], copy.name ?? 'file', { type: copy.mime }));
        }
        if (copy.delivery) {
          // We're a new participant now, so receipts for the old send can't reach us.
          copy.delivery = { ...copy.delivery, overdue: true };
        }
        if (copy.transfer?.state === 'queued' && blob) {
          this.interrupted.push(copy.id);
        }
      }
      if (copy.senderId) this.assignSlot(copy.senderId);
      restored.push(copy);
    }
    this.items.update((current) => [...restored, ...current]);
    this.resumeInterrupted();
  }

  /**
   * Finishes sends the reload cut off. They never completed, so nobody has a
   * copy yet; wait until someone is here so they aren't sent to an empty room.
   */
  private resumeInterrupted(): void {
    const me = this.you();
    if (!me || this.participants().length === 0) return;
    for (const id of this.interrupted.splice(0)) {
      const file = this.outgoingFiles.get(id);
      if (file) void this.enqueue(file, id, randomId());
    }
  }

  private persist(itemId: string, blob?: Blob): void {
    const item = this.items().find((i) => i.id === itemId);
    if (!item || !this.cacheRoom) return;
    // Stored as "queued" until it finishes, which is how a reload knows to send it again.
    void this.cache.save(this.cacheRoom, item, blob).then((saved) => {
      if (!saved && blob && !this.cacheFailureShown) {
        this.cacheFailureShown = true;
        this.toast.show("This device couldn't keep a backup copy, so a reload would lose files.", true);
      }
    });
  }

  private handleRoomEnded(message: RoomEndedMessage): void {
    this.intentionalClose = true; // the server closes us next; don't reconnect
    this.endedBy.set(message.by);
    this.connectionState.set('closed');
  }

  /** Gives a participant the lowest free colour slot, wrapping once all are taken. */
  private assignSlot(id: string): void {
    const slots = this.slots();
    if (slots.has(id)) return;
    const taken = new Set(slots.values());
    let slot = 0;
    while (slot < PARTICIPANT_COLOURS && taken.has(slot)) slot++;
    if (slot === PARTICIPANT_COLOURS) slot = slots.size % PARTICIPANT_COLOURS;
    this.slots.set(new Map(slots).set(id, slot));
  }

  private handleLeft(message: LeftMessage): void {
    this.participants.update((current) => current.filter((p) => p.id !== message.id));
    for (const item of this.items()) {
      this.patchDelivery(item.id, (d) =>
        d.expected.some((p) => p.id === message.id) && !d.confirmed.includes(message.id)
          ? { failed: [...d.failed, message.id] }
          : {}
      );
    }
  }

  private handleIncomingText(message: IncomingTextMessage): void {
    this.appendItem({
      id: message.id,
      kind: 'text',
      outgoing: false,
      senderId: message.from.id,
      senderName: message.from.name,
      at: Date.now(),
      text: message.text
    });
    this.persist(message.id);
  }

  private handleFileStart(message: FileStartMessage): void {
    const existing = this.items().find((i) => i.id === message.transferId);
    // A retry reuses the id and replaces that row; anything else with a taken id is ignored.
    if (existing && (existing.outgoing || existing.senderId !== message.from.id)) {
      return;
    }
    this.incomingTransfers.set(message.transferId, {
      from: message.from,
      name: message.name,
      mime: message.mime,
      size: message.size,
      received: 0,
      parts: [],
      nextSequence: 0,
      broken: false
    });
    // Show it straight away with a progress bar, so a big file isn't invisible until the last byte.
    const item: FeedItem = {
      id: message.transferId,
      kind: message.mime.startsWith('image/') ? 'image' : 'file',
      outgoing: false,
      senderId: message.from.id,
      senderName: message.from.name,
      at: Date.now(),
      name: message.name,
      mime: message.mime,
      size: message.size,
      transfer: { state: 'receiving', progress: 0 }
    };
    if (!existing) {
      this.appendItem(item);
      return;
    }
    if (existing.url) {
      URL.revokeObjectURL(existing.url);
    }
    this.items.update((current) => current.map((i) => (i.id === item.id ? item : i)));
  }

  private handleChunk(buffer: ArrayBuffer): void {
    const frame = decodeChunkFrame(buffer);
    const transfer = this.incomingTransfers.get(frame.transferId);
    if (!transfer) {
      return;
    }
    transfer.broken ||= frame.sequence !== transfer.nextSequence;
    transfer.nextSequence = frame.sequence + 1;
    transfer.parts.push(frame.payload);
    transfer.received += frame.payload.length;
    this.patchItem(frame.transferId, {
      transfer: { state: 'receiving', progress: Math.min(1, transfer.received / Math.max(1, transfer.size)) }
    });
  }

  /** Checks the whole file arrived, then tells the sender either way. */
  private handleFileEnd(message: FileEndMessage): void {
    const transfer = this.incomingTransfers.get(message.transferId);
    this.incomingTransfers.delete(message.transferId);
    if (!transfer) {
      return;
    }
    const ok = !transfer.broken && transfer.received === transfer.size;
    this.send({ type: 'file-received', transferId: message.transferId, ok });
    if (!ok) {
      this.patchItem(message.transferId, {
        transfer: { state: 'failed', progress: 0, error: `Didn't arrive in full. ${transfer.from.name} can retry.` }
      });
      return;
    }
    const blob = new Blob(transfer.parts as BlobPart[], { type: transfer.mime });
    this.patchItem(message.transferId, { size: blob.size, url: URL.createObjectURL(blob), transfer: undefined, at: Date.now() });
    this.persist(message.transferId, blob);
  }

  private handleFileAccepted(message: FileAcceptedMessage): void {
    this.acceptWaiters.get(message.transferId)?.({ ok: true });
  }

  /** The sender dropped or was cut off mid-file: throw away the partial file and say so. */
  private handleFileAborted(message: FileAbortedMessage): void {
    const transfer = this.incomingTransfers.get(message.transferId);
    this.incomingTransfers.delete(message.transferId);
    if (!transfer) {
      return;
    }
    this.items.update((current) => current.filter((item) => item.id !== message.transferId));
    void this.cache.remove(message.transferId);
    this.toast.show(`${transfer.name} from ${transfer.from.name} didn't finish sending.`, true);
  }

  private handleError(message: ErrorMessage): void {
    if (message.transferId) {
      // About one file, not the whole room: settle that file's own row instead of a generic toast.
      this.transferErrors.set(message.transferId, message);
      this.acceptWaiters.get(message.transferId)?.({ ok: false, code: message.code, message: message.message });
      return;
    }
    if (message.code === 'ROOM_NOT_FOUND' || message.code === 'ROOM_FULL') {
      this.fatalCode.set(message.code);
      this.fatalError.set(message.message);
      this.connectionState.set('closed');
      return;
    }
    this.toast.show(message.message, true);
  }

  private appendItem(item: FeedItem): void {
    this.items.update((current) => [...current, item]);
  }

  private reset(): void {
    this.generation++;
    clearTimeout(this.reconnectTimer);
    // "leave" tells the server this was on purpose; a reload or a dropped link says nothing.
    this.socket?.close(1000, 'leave');
    this.socket = null;
    this.code.set(null);
    this.you.set(null);
    this.participants.set([]);
    for (const item of this.items()) {
      if (item.url) {
        URL.revokeObjectURL(item.url);
      }
    }
    this.items.set([]);
    this.expiresAt.set(null);
    this.fatalError.set(null);
    this.fatalCode.set(null);
    this.endedBy.set(null);
    this.slots.set(new Map());
    this.uploading.set(false);
    this.incomingTransfers.clear();
    this.acceptWaiters.clear();
    this.transferErrors.clear();
    this.outgoingFiles.clear();
    this.confirmTimers.forEach((timer) => clearTimeout(timer));
    this.confirmTimers.clear();
    this.cacheRoom = null;
    this.cacheFailureShown = false;
    this.interrupted = [];
  }
}
