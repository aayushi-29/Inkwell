import * as Y from 'yjs';

/** Plain text of a TipTap/ProseMirror document stored in a Y.XmlFragment. */
export function fragmentToText(frag: Y.XmlFragment): string {
  const lines: string[] = [];
  const inline = (node: Y.XmlElement | Y.XmlText): string => {
    if (node instanceof Y.XmlText) {
      return (node.toDelta() as Array<{ insert: unknown }>).map((d) => (typeof d.insert === 'string' ? d.insert : '')).join('');
    }
    return node
      .toArray()
      .map((c) => (c instanceof Y.XmlElement || c instanceof Y.XmlText ? inline(c) : ''))
      .join('');
  };
  const block = (node: Y.XmlElement | Y.XmlText): void => {
    if (node instanceof Y.XmlText) {
      lines.push(inline(node));
      return;
    }
    const children = node.toArray();
    const hasBlockChildren = children.some((c) => c instanceof Y.XmlElement && BLOCKS.has(c.nodeName));
    if (hasBlockChildren) {
      for (const c of children) if (c instanceof Y.XmlElement || c instanceof Y.XmlText) block(c);
    } else {
      lines.push(inline(node));
    }
  };
  for (const n of frag.toArray()) if (n instanceof Y.XmlElement || n instanceof Y.XmlText) block(n);
  return lines.join('\n');
}

const BLOCKS = new Set(['paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'listItem', 'codeBlock', 'taskList', 'taskItem']);

/** Append a paragraph with the given text. Used by tests and the load tester. */
export function appendParagraph(doc: Y.Doc, text: string, fragment = 'default'): void {
  const frag = doc.getXmlFragment(fragment);
  doc.transact(() => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(text)]);
    frag.insert(frag.length, [p]);
  });
}

/** Insert text at an offset inside paragraph `index` (creating it if missing). */
export function typeInto(doc: Y.Doc, index: number, offset: number, text: string, fragment = 'default'): void {
  const frag = doc.getXmlFragment(fragment);
  doc.transact(() => {
    while (frag.length <= index) {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText('')]);
      frag.insert(frag.length, [p]);
    }
    const p = frag.get(index) as Y.XmlElement;
    let t = p.get(0) as Y.XmlText | undefined;
    if (!(t instanceof Y.XmlText)) {
      t = new Y.XmlText('');
      p.insert(0, [t]);
    }
    t.insert(Math.min(offset, t.length), text);
  });
}

export function deleteFrom(doc: Y.Doc, index: number, offset: number, len: number, fragment = 'default'): void {
  const frag = doc.getXmlFragment(fragment);
  const p = frag.get(index);
  if (!(p instanceof Y.XmlElement)) return;
  const t = p.get(0);
  if (!(t instanceof Y.XmlText) || t.length === 0) return;
  const start = Math.min(offset, t.length - 1);
  t.delete(start, Math.min(len, t.length - start));
}
