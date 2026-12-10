import { Delivery } from './delivery';

/** Where a file is in its journey; absent once it has fully arrived or been sent. */
export interface TransferStatus {
  /** queued: waiting its turn · waiting: room is busy, retrying · sending/receiving: bytes moving · failed: gave up. */
  state: 'queued' | 'waiting' | 'sending' | 'receiving' | 'failed';
  /** 0 to 1. */
  progress: number;
  /** Why it failed, in words for the person. */
  error?: string;
}

export interface FeedItem {
  id: string;
  kind: 'text' | 'image' | 'file';
  outgoing: boolean;
  /** Participant id of the sender; absent for your own items. */
  senderId?: string;
  senderName: string;
  /** When it was sent or arrived, in ms since the epoch (client clock). */
  at: number;
  text?: string;
  name?: string;
  mime?: string;
  size?: number;
  url?: string;
  transfer?: TransferStatus;
  /** On files you sent: who has confirmed receiving it. */
  delivery?: Delivery;
}
