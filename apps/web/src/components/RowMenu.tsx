import { useEffect, useRef, type ReactNode } from 'react';
import { MoreVertical } from 'lucide-react';

/** A small "⋮" dropdown, closed by a click outside it or by Escape. */
export function RowMenu({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOpenChange(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onOpenChange(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onOpenChange]);

  return (
    <div className="row-menu" ref={ref}>
      <button
        type="button"
        className="icon-button"
        onClick={(e) => {
          e.preventDefault();
          onOpenChange(!open);
        }}
        aria-label="More actions"
        aria-expanded={open}
      >
        <MoreVertical size={16} />
      </button>
      {open && <div className="row-menu-dropdown">{children}</div>}
    </div>
  );
}
