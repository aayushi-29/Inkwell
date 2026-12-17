import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

const DEFAULT_WIDTH = 360;
const MIN_WIDTH = 280;
const MAX_WIDTH = 720;
const STORAGE_KEY = 'inkwell.panelWidth';

function loadWidth(): number {
  const raw = Number(localStorage.getItem(STORAGE_KEY));
  return raw >= MIN_WIDTH && raw <= MAX_WIDTH ? raw : DEFAULT_WIDTH;
}

/**
 * Wraps the side panel (Share / History / Comments) with a drag handle on its
 * left edge, so the fixed-width panel from before can be resized like any
 * other app's sidebar. Width is remembered across documents and reloads.
 */
export function ResizablePanel({ children }: { children: ReactNode }) {
  const [width, setWidth] = useState(loadWidth);
  const dragState = useRef<{ startX: number; startWidth: number } | null>(null);

  function startResize(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    dragState.current = { startX: e.clientX, startWidth: width };
    document.body.classList.add('resizing-col');
  }

  function onMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragState.current;
    if (!drag) return;
    // The handle sits on the panel's left edge, so dragging left (toward the
    // editor) grows the panel and dragging right shrinks it.
    const next = drag.startWidth + (drag.startX - e.clientX);
    setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, next)));
  }

  function endResize(e: ReactPointerEvent<HTMLDivElement>) {
    if (!dragState.current) return;
    dragState.current = null;
    document.body.classList.remove('resizing-col');
    setWidth((w) => {
      localStorage.setItem(STORAGE_KEY, String(w));
      return w;
    });
    e.currentTarget.releasePointerCapture(e.pointerId);
  }

  return (
    <div className="panel-resizer-wrap" style={{ width }}>
      <div
        className="panel-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        onPointerDown={startResize}
        onPointerMove={onMove}
        onPointerUp={endResize}
        onDoubleClick={() => {
          setWidth(DEFAULT_WIDTH);
          localStorage.setItem(STORAGE_KEY, String(DEFAULT_WIDTH));
        }}
        title="Drag to resize, double-click to reset"
      />
      {children}
    </div>
  );
}
