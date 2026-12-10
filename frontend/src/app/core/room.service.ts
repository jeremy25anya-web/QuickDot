import { Injectable, computed, inject, signal } from '@angular/core';
import { environment } from '../../environments/environment';
import { ChunkFrameError, decodeChunkFrame, encodeChunkFrame } from './chunk-frame';
import { FeedItem, TransferStatus } from './feed-item';
import {
  ACCEPT_TIMEOUT_MS,
  BLOCKED_EXTENSIONS,
  CHUNK_SIZE_BYTES,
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
  FileStartMessage,
  IncomingTextMessage,
  JoinedMessage,
  LeftMessage,
  ParticipantView,
  RoomEndedMessage,
  ServerMessage,
  WelcomeMessage
} from './protocol';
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

  connect(code: string): void {
    this.reset();
    this.intentionalClose = false;
    this.reconnectAttempt = 0;
    this.code.set(code);
    this.openSocket(code);
  }

  leave(): void {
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
    const generation = this.generation;
    this.uploadQueue = this.uploadQueue.then(() =>
      generation === this.generation ? this.upload(file, transferId, generation) : undefined
    );
    return this.uploadQueue;
  }

  /** Ends the room for everyone. The server checks the host token and closes every connection. */
  endRoom(hostToken: string): void {
    this.send({ type: 'end-room', hostToken });
  }

  /** Sends one file. Never throws: every outcome ends up on the file's own feed row. */
  private async upload(file: File, transferId: string, generation: number): Promise<void> {
    this.uploading.set(true);
    try {
      if (!(await this.waitForOpen(generation))) {
        return this.failUpload(transferId, generation, 'Lost the connection before this could send.');
      }
      const refused = await this.requestTransfer(file, transferId, generation);
      if (refused) {
        return this.failUpload(transferId, generation, refused);
      }
      const cutOff = await this.streamChunks(file, transferId, generation);
      if (cutOff) {
        return this.failUpload(transferId, generation, cutOff);
      }
      this.send({ type: 'file-end', transferId });
      this.patchItem(transferId, { transfer: undefined });
    } catch {
      this.failUpload(transferId, generation, 'Something went wrong sending this file.');
    } finally {
      this.acceptWaiters.delete(transferId);
      this.transferErrors.delete(transferId);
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
  private async requestTransfer(file: File, transferId: string, generation: number): Promise<string | null> {
    for (let attempt = 0; attempt <= RATE_LIMIT_MAX_RETRIES; attempt++) {
      if (generation !== this.generation) return 'Left the room.';
      this.transferErrors.delete(transferId);
      const verdict = this.awaitAccept(transferId);
      this.send({ type: 'file-start', transferId, name: file.name, mime: file.type, size: file.size });
      const outcome = await verdict;
      if (outcome.ok) {
        this.patchItem(transferId, { transfer: { state: 'sending', progress: 0 } });
        return null;
      }
      if (outcome.code !== 'RATE_LIMITED') {
        return outcome.message;
      }
      this.patchItem(transferId, { transfer: { state: 'waiting', progress: 0 } });
      await sleep(RATE_LIMIT_RETRY_MS);
    }
    return 'The room stayed too busy to send this.';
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
  private async streamChunks(file: File, transferId: string, generation: number): Promise<string | null> {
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
      this.patchItem(transferId, {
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
    this.reconnectAttempt = 0;
    this.you.set(message.you);
    this.participants.set(message.participants);
    message.participants.forEach((p) => this.assignSlot(p.id));
    // Anchor the deadline to this device's clock: a phone running 10 minutes slow would otherwise show 40.
    this.expiresAt.set(
      message.remainingMs === undefined ? Date.parse(message.expiresAt) : Date.now() + message.remainingMs
    );
    this.connectionState.set('open');
  }

  private handleJoined(message: JoinedMessage): void {
    this.participants.update((current) => [...current, { id: message.id, name: message.name }]);
    this.assignSlot(message.id);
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
  }

  private handleFileStart(message: FileStartMessage): void {
    this.incomingTransfers.set(message.transferId, {
      from: message.from,
      name: message.name,
      mime: message.mime,
      size: message.size,
      received: 0,
      parts: []
    });
    // Show it straight away with a progress bar, so a big file isn't invisible until the last byte.
    this.appendItem({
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
    });
  }

  private handleChunk(buffer: ArrayBuffer): void {
    const frame = decodeChunkFrame(buffer);
    const transfer = this.incomingTransfers.get(frame.transferId);
    if (!transfer) {
      return;
    }
    transfer.parts.push(frame.payload);
    transfer.received += frame.payload.length;
    this.patchItem(frame.transferId, {
      transfer: { state: 'receiving', progress: Math.min(1, transfer.received / Math.max(1, transfer.size)) }
    });
  }

  private handleFileEnd(message: FileEndMessage): void {
    const transfer = this.incomingTransfers.get(message.transferId);
    this.incomingTransfers.delete(message.transferId);
    if (!transfer) {
      return;
    }
    const blob = new Blob(transfer.parts as BlobPart[], { type: transfer.mime });
    this.patchItem(message.transferId, { size: blob.size, url: URL.createObjectURL(blob), transfer: undefined, at: Date.now() });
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
    this.socket?.close();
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
  }
}
