/**
 * Wire protocol shared by the browser, the sync servers and the load tester.
 *
 * Messages 0 to 3 are the standard Yjs ones (y-protocols), so any Yjs client
 * can talk to the server. Messages 100 and up are ours: 100 tells a client its
 * role, 101 tells it the document's comments changed (fetch them again).
 */
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import type * as Y from 'yjs';

export const MessageType = {
  Sync: 0,
  Awareness: 1,
  Auth: 2,
  QueryAwareness: 3,
  Role: 100,
  CommentsChanged: 101,
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

/** Sub types inside a Sync message (from y-protocols). */
export const SyncType = {
  Step1: syncProtocol.messageYjsSyncStep1,
  Step2: syncProtocol.messageYjsSyncStep2,
  Update: syncProtocol.messageYjsUpdate,
} as const;

export * from './rbac.js';
import { isRole, type Role } from './rbac.js';

/** WebSocket close codes. 4xxx are application defined. */
export const CloseCode = {
  Normal: 1000,
  GoingAway: 1001,
  TooBig: 1009,
  ServiceRestart: 1012,
  Unauthorized: 4401,
  Forbidden: 4403,
  NotFound: 4404,
  RateLimited: 4429,
  SlowConsumer: 4408,
} as const;

/** Close codes after which the client must not reconnect on its own. */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  CloseCode.Forbidden,
  CloseCode.NotFound,
]);

export const LIMITS = {
  maxMessageBytes: 1024 * 1024,
  maxMessagesPerSecond: 200,
  burstMessages: 400,
  maxSendBufferBytes: 4 * 1024 * 1024,
} as const;

// ---- client <-> server frames ------------------------------------------------

export function encodeSyncStep1(doc: Y.Doc): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MessageType.Sync);
  syncProtocol.writeSyncStep1(enc, doc);
  return encoding.toUint8Array(enc);
}

export function encodeSyncStep2(doc: Y.Doc, stateVector?: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MessageType.Sync);
  syncProtocol.writeSyncStep2(enc, doc, stateVector);
  return encoding.toUint8Array(enc);
}

export function encodeUpdate(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MessageType.Sync);
  syncProtocol.writeUpdate(enc, update);
  return encoding.toUint8Array(enc);
}

export function encodeAwareness(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MessageType.Awareness);
  encoding.writeVarUint8Array(enc, update);
  return encoding.toUint8Array(enc);
}

export function encodeQueryAwareness(): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MessageType.QueryAwareness);
  return encoding.toUint8Array(enc);
}

export function encodeRole(role: Role): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MessageType.Role);
  encoding.writeVarString(enc, role);
  return encoding.toUint8Array(enc);
}

export function decodeRole(dec: decoding.Decoder): Role | null {
  const r = decoding.readVarString(dec);
  return isRole(r) ? r : null;
}

/**
 * Peek at a sync message without consuming the caller's decoder.
 * Returns the sync sub type, or -1 if the frame is not a sync frame.
 */
export function peekSyncType(message: Uint8Array): number {
  try {
    const dec = decoding.createDecoder(message);
    if (decoding.readVarUint(dec) !== MessageType.Sync) return -1;
    return decoding.readVarUint(dec);
  } catch {
    return -1;
  }
}

// ---- server <-> server frames (Redis pub/sub) ----------------------------------

export const BusType = {
  Update: 0,
  Awareness: 1,
  /** "I just loaded this doc, here is my state vector, send me what I miss." */
  StateRequest: 2,
} as const;
export type BusType = (typeof BusType)[keyof typeof BusType];

export interface BusMessage {
  type: BusType;
  origin: string;
  payload: Uint8Array;
}

export function encodeBus(msg: BusMessage): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, msg.type);
  encoding.writeVarString(enc, msg.origin);
  encoding.writeVarUint8Array(enc, msg.payload);
  return encoding.toUint8Array(enc);
}

export function decodeBus(data: Uint8Array): BusMessage {
  const dec = decoding.createDecoder(data);
  const type = decoding.readVarUint(dec) as BusType;
  const origin = decoding.readVarString(dec);
  const payload = decoding.readVarUint8Array(dec);
  return { type, origin, payload };
}

/** Name of the XML fragment that TipTap/y-prosemirror binds to. */
export const FRAGMENT = 'default';

export { syncProtocol };

/** "Comments on this document changed": the client fetches them again over HTTP. */
export function encodeCommentsChanged(): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MessageType.CommentsChanged);
  return encoding.toUint8Array(enc);
}
