import { useEffect, useReducer, type ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { Bold, Code2, Italic, List, ListOrdered, Quote, Strikethrough } from 'lucide-react';

const H1 = () => <span className="toolbar-glyph">H1</span>;
const H2 = () => <span className="toolbar-glyph">H2</span>;

export function Toolbar({ editor }: { editor: Editor }) {
  // Re-render when the selection or marks change.
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    editor.on('transaction', force);
    return () => {
      editor.off('transaction', force);
    };
  }, [editor]);

  const b = (icon: ReactNode, title: string, active: boolean, run: () => void) => (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      className={active ? 'active' : ''}
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {icon}
    </button>
  );
  const c = () => editor.chain().focus();
  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      {b(<Bold size={15} />, 'Bold', editor.isActive('bold'), () => c().toggleBold().run())}
      {b(<Italic size={15} />, 'Italic', editor.isActive('italic'), () => c().toggleItalic().run())}
      {b(<Strikethrough size={15} />, 'Strikethrough', editor.isActive('strike'), () => c().toggleStrike().run())}
      <span className="toolbar-divider" aria-hidden="true" />
      {b(<H1 />, 'Heading 1', editor.isActive('heading', { level: 1 }), () => c().toggleHeading({ level: 1 }).run())}
      {b(<H2 />, 'Heading 2', editor.isActive('heading', { level: 2 }), () => c().toggleHeading({ level: 2 }).run())}
      <span className="toolbar-divider" aria-hidden="true" />
      {b(<List size={15} />, 'Bullet list', editor.isActive('bulletList'), () => c().toggleBulletList().run())}
      {b(<ListOrdered size={15} />, 'Numbered list', editor.isActive('orderedList'), () => c().toggleOrderedList().run())}
      <span className="toolbar-divider" aria-hidden="true" />
      {b(<Quote size={15} />, 'Quote', editor.isActive('blockquote'), () => c().toggleBlockquote().run())}
      {b(<Code2 size={15} />, 'Code block', editor.isActive('codeBlock'), () => c().toggleCodeBlock().run())}
    </div>
  );
}
