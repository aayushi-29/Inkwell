import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { X } from 'lucide-react';

interface HeadingItem {
  pos: number;
  level: number;
  text: string;
}

function collectHeadings(editor: Editor): HeadingItem[] {
  const items: HeadingItem[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'heading') {
      items.push({ pos, level: (node.attrs.level as number) ?? 1, text: node.textContent.trim() });
    }
    return true;
  });
  return items;
}

/** A table of contents built from the document's own H1/H2 headings; click one to jump there. */
export function OutlinePanel({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const [headings, setHeadings] = useState<HeadingItem[]>(() => collectHeadings(editor));

  useEffect(() => {
    const onUpdate = () => setHeadings(collectHeadings(editor));
    editor.on('update', onUpdate);
    editor.on('transaction', onUpdate);
    onUpdate();
    return () => {
      editor.off('update', onUpdate);
      editor.off('transaction', onUpdate);
    };
  }, [editor]);

  function goTo(pos: number) {
    const dom = editor.view.nodeDOM(pos) as HTMLElement | null;
    dom?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return (
    <aside className="panel outline" aria-label="Outline">
      <div className="panel-head">
        <h2>Outline</h2>
        <button className="icon-button" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      {headings.length === 0 ? (
        <p className="muted small">Add a heading (H1 or H2) and it&rsquo;ll show up here, so you can jump straight to it.</p>
      ) : (
        <ul className="outline-list">
          {headings.map((h, i) => (
            <li key={i} className={`outline-level-${h.level}`}>
              <button type="button" className="link" onClick={() => goTo(h.pos)}>
                {h.text || 'Untitled heading'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
