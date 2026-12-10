// Wire types mirroring backend/src/main/java/ca/amartian/quickdot/ws/protocol/*
// (spec §5). Keep field names identical to the Jackson-serialized JSON.

export interface ParticipantView {
  id: string;
  name: string;
}

export interface WelcomeMessage {
  type: 'welcome';
  you: ParticipantView;
  participants: ParticipantView[];
  expiresAt: string; // ISO instant
  /** Time left by the server's clock. Absent from servers older than this field. */
  remainingMs?: number;
}

export interface JoinedMessage {
  type: 'joined';
  id: string;
  name: string;
}

export interface LeftMessage {
  type: 'left';
  id: string;
}

export interface IncomingTextMessage {
  type: 'text';
  from: ParticipantView;
  id: string;
  text: string;
}

export interface FileStartMessage {
  type: 'file-start';
  from: ParticipantView;
  transferId: string;
  name: string;
  mime: string;
  size: number;
}

export interface FileEndMessage {
  type: 'file-end';
  from: ParticipantView;
  transferId: string;
}

/** The server accepted our file-start; chunks may follow. */
export interface FileAcceptedMessage {
  type: 'file-accepted';
  transferId: string;
}

/** The file was passed on in full; these people's receipts are expected. */
export interface FileRelayedMessage {
  type: 'file-relayed';
  transferId: string;
  recipients: ParticipantView[];
}

/** One recipient's verdict on a file we sent. */
export interface FileReceiptMessage {
  type: 'file-receipt';
  transferId: string;
  by: ParticipantView;
  ok: boolean;
}

/** A transfer stopped early (sender dropped, or the server refused a chunk): discard the partial file. */
export interface FileAbortedMessage {
  type: 'file-aborted';
  transferId: string;
}

export interface PingMessage {
  type: 'ping';
}

export interface RoomEndedMessage {
  type: 'room-ended';
  by: string;
}

export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
  /** Set when the error is about one specific file transfer. */
  transferId?: string | null;
}

export type ServerMessage =
  | WelcomeMessage
  | FileRelayedMessage
  | FileReceiptMessage
  | JoinedMessage
  | LeftMessage
  | IncomingTextMessage
  | FileStartMessage
  | FileEndMessage
  | FileAcceptedMessage
  | FileAbortedMessage
  | PingMessage
  | RoomEndedMessage
  | ErrorMessage;
