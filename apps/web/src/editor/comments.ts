import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { EditorState } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import type { CommentThread } from '../api';

/**
 * Comment highlights. A thread stores two Yjs relative positions; each one
 * names a character by its CRDT id, so the highlight follows the text when
 * other people type before it. We turn them back into editor positions when
 * the comments or the remote text change, and simply map the highlights
 * through local edits in between.
 */

export interface CommentCtl {
  threads: CommentThread[];
  active: string | null;
  onSelect: (threadId: string) => void;
}

export const commentsKey = new PluginKey<DecorationSet>('inkwellComments');
const REFRESH = 'inkwellCommentsRefresh';

export function encodeB64(u: Uint8Array): string {
  let s = '';
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s);
}
function decodeB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function binding(state: EditorState) {
  return ySyncPluginKey.getState(state)?.binding ?? null;
}

/** Turn a thread's anchors into editor positions, or null if they can't be placed yet. */
export function threadRange(state: EditorState, t: Pick<CommentThread, 'anchor_from' | 'anchor_to'>): { from: number; to: number } | null {
  const b = binding(state);
  if (!b) return null;
  try {
    const type = b.type as Y.XmlFragment;
    const doc = type.doc!;
    const from = relativePositionToAbsolutePosition(doc, type, Y.decodeRelativePosition(decodeB64(t.anchor_from)), b.mapping);
    const to = relativePositionToAbsolutePosition(doc, type, Y.decodeRelativePosition(decodeB64(t.anchor_to)), b.mapping);
    if (from === null || to === null) return null;
    const max = state.doc.content.size;
    return { from: Math.min(from, to, max), to: Math.min(Math.max(from, to), max) };
  } catch {
    return null;
  }
}

/** Anchors for the editor's current text range, ready to send to the server. */
export function anchorsFor(state: EditorState, from: number, to: number): { anchor_from: string; anchor_to: string } | null {
  const b = binding(state);
  if (!b) return null;
  const type = b.type as Y.XmlFragment;
  return {
    anchor_from: encodeB64(Y.encodeRelativePosition(absolutePositionToRelativePosition(from, type, b.mapping))),
    anchor_to: encodeB64(Y.encodeRelativePosition(absolutePositionToRelativePosition(to, type, b.mapping))),
  };
}

function build(state: EditorState, ctl: CommentCtl): DecorationSet {
  const decos: Decoration[] = [];
  for (const t of ctl.threads) {
    if (t.resolved_at) continue;
    const r = threadRange(state, t);
    if (!r || r.from === r.to) continue;
    decos.push(
      Decoration.inline(
        r.from,
        r.to,
        { class: t.id === ctl.active ? 'comment-anchor active' : 'comment-anchor', 'data-thread': t.id },
        { threadId: t.id },
      ),
    );
  }
  return DecorationSet.create(state.doc, decos);
}

export function createCommentsExtension(ctl: CommentCtl) {
  return Extension.create({
    name: 'inkwellComments',
    addProseMirrorPlugins() {
      return [
        new Plugin<DecorationSet>({
          key: commentsKey,
          state: {
            init: () => DecorationSet.empty,
            apply(tr, old, _prev, next) {
              const y = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
              // Remote text (or the first render) and new comment data: place from the anchors.
              if (tr.getMeta(REFRESH) || (y?.isChangeOrigin && tr.docChanged)) return build(next, ctl);
              return tr.docChanged ? old.map(tr.mapping, tr.doc) : old;
            },
          },
          props: {
            decorations: (state) => commentsKey.getState(state),
            handleClick(view, pos) {
              const hit = commentsKey.getState(view.state)?.find(pos, pos);
              const id = hit?.[0]?.spec.threadId as string | undefined;
              if (id) ctl.onSelect(id);
              return false;
            },
          },
        }),
      ];
    },
  });
}

/** Redraw highlights after the comment list or the active thread changed. */
export function refreshComments(editor: Editor) {
  if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(REFRESH, true));
}

/**
 * The text range the user has selected. A commenter's editor is read only,
 * and a read only ProseMirror view does not always track the selection, so
 * fall back to the browser's own selection inside the editor.
 */
export function selectedRange(editor: Editor): { from: number; to: number } | null {
  const { from, to, empty } = editor.state.selection;
  if (!empty) return { from, to };
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const dom = editor.view.dom;
  const r = sel.getRangeAt(0);
  if (!dom.contains(r.startContainer) || !dom.contains(r.endContainer)) return null;
  try {
    const a = editor.view.posAtDOM(r.startContainer, r.startOffset);
    const b = editor.view.posAtDOM(r.endContainer, r.endOffset);
    return a === b ? null : { from: Math.min(a, b), to: Math.max(a, b) };
  } catch {
    return null;
  }
}
