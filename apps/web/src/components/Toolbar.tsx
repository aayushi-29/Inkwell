import { useEffect, useReducer } from 'react';
import type { Editor } from '@tiptap/react';

export function Toolbar({ editor }: { editor: Editor }) {
  // Re-render when the selection or marks change.
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    editor.on('transaction', force);
    return () => {
      editor.off('transaction', force);
    };
  }, [editor]);

  const b = (label: string, title: string, active: boolean, run: () => void) => (
    <button
      type="button"
      title={title}
      aria-pressed={active}
      className={active ? 'active' : ''}
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {label}
    </button>
  );
  const c = () => editor.chain().focus();
  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      {b('B', 'Bold', editor.isActive('bold'), () => c().toggleBold().run())}
      {b('I', 'Italic', editor.isActive('italic'), () => c().toggleItalic().run())}
      {b('S', 'Strikethrough', editor.isActive('strike'), () => c().toggleStrike().run())}
      {b('H1', 'Heading 1', editor.isActive('heading', { level: 1 }), () => c().toggleHeading({ level: 1 }).run())}
      {b('H2', 'Heading 2', editor.isActive('heading', { level: 2 }), () => c().toggleHeading({ level: 2 }).run())}
      {b('• List', 'Bullet list', editor.isActive('bulletList'), () => c().toggleBulletList().run())}
      {b('1. List', 'Numbered list', editor.isActive('orderedList'), () => c().toggleOrderedList().run())}
      {b('“ ”', 'Quote', editor.isActive('blockquote'), () => c().toggleBlockquote().run())}
      {b('</>', 'Code block', editor.isActive('codeBlock'), () => c().toggleCodeBlock().run())}
    </div>
  );
}
