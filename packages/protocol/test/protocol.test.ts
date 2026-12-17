import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import {
  BusType,
  MessageType,
  SyncType,
  decodeBus,
  decodeRole,
  docCan,
  encodeBus,
  encodeCommentsChanged,
  encodeRole,
  encodeSyncStep1,
  encodeUpdate,
  peekSyncType,
} from '../src/index.js';
import { appendParagraph, deleteFrom, fragmentToText, typeInto } from '../src/text.js';

describe('wire messages', () => {
  it('round trips the role message and refuses unknown roles', () => {
    const dec = decoding.createDecoder(encodeRole('commenter'));
    expect(decoding.readVarUint(dec)).toBe(MessageType.Role);
    expect(decodeRole(dec)).toBe('commenter');
    const bad = decoding.createDecoder(new Uint8Array([5, 97, 100, 109, 105, 110])); // "admin"
    expect(decodeRole(bad)).toBeNull();
  });

  it('tags the comments-changed message with its own type and nothing else', () => {
    const dec = decoding.createDecoder(encodeCommentsChanged());
    expect(decoding.readVarUint(dec)).toBe(MessageType.CommentsChanged);
    expect(decoding.hasContent(dec)).toBe(false);
  });

  it('peeks the sync sub type without failing on junk', () => {
    const doc = new Y.Doc();
    expect(peekSyncType(encodeSyncStep1(doc))).toBe(SyncType.Step1);
    expect(peekSyncType(encodeUpdate(Y.encodeStateAsUpdate(doc)))).toBe(SyncType.Update);
    expect(peekSyncType(encodeRole('viewer'))).toBe(-1);
    expect(peekSyncType(new Uint8Array([]))).toBe(-1);
  });

  it('round trips server to server frames', () => {
    const payload = new Uint8Array([1, 2, 3]);
    expect(decodeBus(encodeBus({ type: BusType.StateRequest, origin: 'node-a', payload }))).toEqual({
      type: BusType.StateRequest,
      origin: 'node-a',
      payload,
    });
  });
});

describe('text helpers', () => {
  it('types, deletes and reads paragraphs', () => {
    const doc = new Y.Doc();
    appendParagraph(doc, 'hello');
    appendParagraph(doc, 'world');
    typeInto(doc, 0, 5, ' there');
    deleteFrom(doc, 1, 0, 1);
    expect(fragmentToText(doc.getXmlFragment('default'))).toBe('hello there\norld');
  });
});

describe('roles', () => {
  it('lets a commenter comment but not write, and a viewer only read', () => {
    expect(docCan('commenter', 'doc.comment')).toBe(true);
    expect(docCan('commenter', 'doc.write')).toBe(false);
    expect(docCan('viewer', 'doc.comment')).toBe(false);
    expect(docCan('viewer', 'doc.read')).toBe(true);
  });
});
