/** The quill mark used next to the "Inkwell" wordmark, wherever it appears. */
export function BrandMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="brand-mark">
      <path
        d="M20 4c-6 0-11.5 3.8-14 9.5L4 20l6.5-2C16.2 15.5 20 10 20 4Z"
        fill="url(#inkwell-quill)"
      />
      <path d="M9.5 14.5 4 20" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <defs>
        <linearGradient id="inkwell-quill" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3b5bdb" />
          <stop offset="1" stopColor="#7048e8" />
        </linearGradient>
      </defs>
    </svg>
  );
}

/** A small circular check used as the bullet for a feature in a list. */
export function CheckBadge() {
  return (
    <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden="true" className="check-badge">
      <circle cx="10" cy="10" r="10" fill="currentColor" opacity=".12" />
      <path d="m5.5 10.2 2.8 2.8 6-6.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const PALETTE = ['#3b5bdb', '#2f9e44', '#e8590c', '#ae3ec9', '#0ca678', '#d6336c', '#1c7ed6', '#f08c00'];
function colorFor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

/** The small colored initial used for the signed-in user and for presence. */
export function Avatar({ id, name, size = 30 }: { id: string; name: string; size?: number }) {
  return (
    <span
      className="avatar"
      style={{ background: colorFor(id), width: size, height: size, fontSize: size * 0.42 }}
      title={name}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
