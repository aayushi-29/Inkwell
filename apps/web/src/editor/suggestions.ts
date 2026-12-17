import { Extension, Mark, mergeAttributes, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { Mark as PMMark, MarkType, Node as PMNode } from '@tiptap/pm/model';
import { ySyncPluginKey } from '@tiptap/y-tiptap';

/**
 * Suggestion mode, like "Suggesting" in Google Docs.
 *
 * A suggestion is ordinary document content with a mark on it:
 *   - suggestionInsert: text someone proposes to add (shown underlined);
 *   - suggestionDelete: text someone proposes to remove (shown struck out).
 * Because they are marks in the Yjs document, suggestions sync, merge offline
 * and survive restarts exactly like the rest of the text, with no new server
 * code. Accepting or rejecting is a normal edit: drop the mark, or the text.
 *
 * While suggesting, this plugin turns typing, Backspace, Delete and paste into
 * marked edits, and refuses any other local change (formatting, splitting or
 * joining paragraphs), so suggestions stay text only. Remote edits from Yjs
 * always pass.
 */

export interface SuggestionAttrs {
  id: string;
  author: string;
  authorName: string;
  at: number;
}

export interface Suggestion extends SuggestionAttrs {
  kind: 'insert' | 'delete';
  text: string;
  from: number;
}

/** Shared between React and the plugin: who is typing, and in which mode. */
export interface SuggestCtl {
  suggesting: boolean;
  user: { id: string; name: string };
}

const META = 'inkwellSuggestion';
export const suggestKey = new PluginKey('inkwellSuggest');

const attrs = {
  id: { default: '' },
  author: { default: '' },
  authorName: { default: '' },
  at: { default: 0 },
};
const dataAttrs = (a: Record<string, unknown>) => ({
  'data-suggestion': a.id,
  'data-author': a.authorName,
  title: `${String(a.authorName)} suggested this`,
});

export const SuggestionInsert = Mark.create({
  name: 'suggestionInsert',
  inclusive: false, // typing next to a suggestion in normal mode is not part of it
  excludes: '',
  addAttributes: () => attrs,
  parseHTML: () => [{ tag: 'ins[data-suggestion]' }],
  renderHTML: ({ HTMLAttributes, mark }) => ['ins', mergeAttributes(HTMLAttributes, dataAttrs(mark.attrs), { class: 'suggest-ins' }), 0],
});

export const SuggestionDelete = Mark.create({
  name: 'suggestionDelete',
  inclusive: false,
  excludes: '',
  addAttributes: () => attrs,
  parseHTML: () => [{ tag: 'del[data-suggestion]' }],
  renderHTML: ({ HTMLAttributes, mark }) => ['del', mergeAttributes(HTMLAttributes, dataAttrs(mark.attrs), { class: 'suggest-del' }), 0],
});

/** Marks any editor showing an Inkwell document needs, even a read-only preview. */
export const SuggestionMarks = [SuggestionInsert, SuggestionDelete];

function newId(): string {
  // crypto.randomUUID needs a secure context; plain http on a LAN address is not one.
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const mine = (m: PMMark | undefined, ctl: SuggestCtl) => !!m && m.attrs.author === ctl.user.id;

/** The suggestion mark of this type on the character just before `pos`, if any. */
function markBefore(doc: PMNode, pos: number, type: MarkType): PMMark | undefined {
  const $pos = doc.resolve(pos);
  if ($pos.parentOffset === 0) return undefined;
  return $pos.nodeBefore?.marks.find((m) => m.type === type);
}
function markAfter(doc: PMNode, pos: number, type: MarkType): PMMark | undefined {
  const $pos = doc.resolve(pos);
  return $pos.nodeAfter?.marks.find((m) => m.type === type);
}

/**
 * Propose deleting [from, to). Text that is the user's own pending insertion
 * is really removed (taking back your own suggestion); everything else gets a
 * delete mark. Returns nothing; read positions through tr.mapping.
 */
function suggestDelete(tr: Transaction, from: number, to: number, ctl: SuggestCtl) {
  const { suggestionInsert: ins, suggestionDelete: del } = tr.doc.type.schema.marks as Record<string, MarkType>;
  const segs: { s: number; e: number; own: boolean; done: boolean }[] = [];
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return true;
    const s = Math.max(pos, from);
    const e = Math.min(pos + node.nodeSize, to);
    if (s < e) {
      const insMark = node.marks.find((m) => m.type === ins);
      segs.push({ s, e, own: mine(insMark, ctl), done: node.marks.some((m) => m.type === del!) });
    }
    return false;
  });
  // Reuse the very mark of a delete suggestion this one touches (same id and
  // time), so one backspace run is one suggestion and one element on screen.
  const near = markBefore(tr.doc, from, del!) ?? markAfter(tr.doc, to, del!);
  const mark = near && mine(near, ctl) ? near : del!.create({ id: newId(), author: ctl.user.id, authorName: ctl.user.name, at: Date.now() });
  for (const seg of segs.reverse()) {
    if (seg.own) tr.delete(seg.s, seg.e);
    else if (!seg.done) tr.addMark(seg.s, seg.e, mark);
  }
}

function suggestInsert(state: EditorState, tr: Transaction, pos: number, text: string, ctl: SuggestCtl) {
  const { suggestionInsert: ins, suggestionDelete: del } = state.schema.marks as Record<string, MarkType>;
  const before = markBefore(tr.doc, pos, ins!);
  const after = markAfter(tr.doc, pos, ins!);
  // Keep typing into your own suggestion: reuse its mark, so it stays one suggestion.
  const join = mine(before, ctl) ? before : mine(after, ctl) ? after : undefined;
  const base = (state.storedMarks ?? tr.doc.resolve(pos).marks()).filter((m) => m.type !== ins && m.type !== del);
  const mark = join ?? ins!.create({ id: newId(), author: ctl.user.id, authorName: ctl.user.name, at: Date.now() });
  tr.insert(pos, state.schema.text(text, [...base, mark]));
  tr.setSelection(TextSelection.create(tr.doc, pos + text.length));
}

/** Skip over text that is already proposed for deletion, the way Google Docs moves the cursor. */
function skipDeleted(doc: PMNode, pos: number, dir: -1 | 1): number {
  const del = doc.type.schema.marks.suggestionDelete!;
  for (;;) {
    const m = dir < 0 ? markBefore(doc, pos, del) : markAfter(doc, pos, del);
    if (!m) return pos;
    pos += dir;
  }
}

export function createSuggestionExtension(ctl: SuggestCtl) {
  return Extension.create({
    name: 'inkwellSuggest',
    // Run before the built-in keymaps, so Backspace and Delete become suggestions.
    priority: 1000,
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: suggestKey,
          // While suggesting, only our own marked edits and remote Yjs edits may change the document.
          filterTransaction: (tr) =>
            !ctl.suggesting || !tr.docChanged || !!tr.getMeta(META) || tr.getMeta(ySyncPluginKey) !== undefined,
          props: {
            handleTextInput(view, from, to, text) {
              if (!ctl.suggesting) return false;
              const tr = view.state.tr.setMeta(META, true);
              if (from < to) suggestDelete(tr, from, to, ctl);
              suggestInsert(view.state, tr, tr.mapping.map(to), text, ctl);
              view.dispatch(tr.scrollIntoView());
              return true;
            },
            handleKeyDown(view, event) {
              if (!ctl.suggesting) return false;
              const { state } = view;
              const { from, to, empty, $from } = state.selection;
              if (event.key === 'Enter') return true; // paragraphs can't be suggested yet
              if (event.key !== 'Backspace' && event.key !== 'Delete') return false;
              const tr = state.tr.setMeta(META, true);
              if (!empty) {
                suggestDelete(tr, from, to, ctl);
                tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(from)));
              } else if (event.key === 'Backspace') {
                const end = skipDeleted(state.doc, from, -1);
                if (state.doc.resolve(end).parentOffset === 0) {
                  // At the start of a paragraph: just move the cursor, never join blocks.
                  if (end !== from) view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, end)));
                  return true;
                }
                suggestDelete(tr, end - 1, end, ctl);
                tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(end - 1)));
              } else {
                const start = skipDeleted(state.doc, from, 1);
                if (start >= $from.end()) {
                  if (start !== from) view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, start)));
                  return true;
                }
                suggestDelete(tr, start, start + 1, ctl);
                tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(start + 1)));
              }
              view.dispatch(tr.scrollIntoView());
              return true;
            },
            handlePaste(view, _event, slice) {
              if (!ctl.suggesting) return false;
              const text = slice.content.textBetween(0, slice.content.size, ' ', ' ').replace(/\s+/g, ' ');
              if (!text) return true;
              const { from, to } = view.state.selection;
              const tr = view.state.tr.setMeta(META, true);
              if (from < to) suggestDelete(tr, from, to, ctl);
              suggestInsert(view.state, tr, tr.mapping.map(to), text, ctl);
              view.dispatch(tr.scrollIntoView());
              return true;
            },
            handleDrop: () => ctl.suggesting, // moving text by drag is not a text suggestion
          },
        }),
      ];
    },
  });
}

/** All open suggestions in document order, one entry per id and kind. */
export function listSuggestions(doc: PMNode): Suggestion[] {
  const out = new Map<string, Suggestion>();
  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    for (const m of node.marks) {
      const kind = m.type.name === 'suggestionInsert' ? 'insert' : m.type.name === 'suggestionDelete' ? 'delete' : null;
      if (!kind) continue;
      const key = `${kind}:${m.attrs.id as string}`;
      const cur = out.get(key);
      if (cur) cur.text += node.text ?? '';
      else out.set(key, { ...(m.attrs as SuggestionAttrs), kind, text: node.text ?? '', from: pos });
    }
    return false;
  });
  return [...out.values()].sort((a, b) => a.from - b.from);
}

/**
 * Accept or reject one suggestion. Accepting an insertion keeps the text;
 * accepting a deletion removes it. Rejecting does the opposite.
 */
export function resolveSuggestion(editor: Editor, s: Pick<Suggestion, 'id' | 'kind'>, accept: boolean): boolean {
  const { state } = editor;
  const type = state.schema.marks[s.kind === 'insert' ? 'suggestionInsert' : 'suggestionDelete']!;
  const ranges: { from: number; to: number }[] = [];
  state.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    if (node.marks.some((m) => m.type === type && m.attrs.id === s.id)) ranges.push({ from: pos, to: pos + node.nodeSize });
    return false;
  });
  if (!ranges.length) return false;
  const removeText = (s.kind === 'insert') !== accept;
  const tr = state.tr.setMeta(META, true);
  for (const r of ranges.reverse()) {
    if (removeText) tr.delete(r.from, r.to);
    else tr.removeMark(r.from, r.to, type);
  }
  editor.view.dispatch(tr);
  return true;
}
