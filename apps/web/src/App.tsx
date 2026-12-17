import { lazy, Suspense, useEffect, useState } from 'react';
import { getSession } from './api';
import { Login } from './pages/Login';
import { DocList } from './pages/DocList';
import { AdminPage } from './pages/AdminPage';

// The editor (ProseMirror + Yjs) is the heavy part; load it only when needed.
const EditorPage = lazy(() => import('./pages/EditorPage').then((m) => ({ default: m.EditorPage })));

function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

export function App() {
  const hash = useHash();
  const session = getSession();
  if (!session) return <Login />;
  const m = /^#\/d\/([0-9a-f-]{36})$/.exec(hash);
  if (m)
    return (
      <Suspense fallback={<p className="muted" style={{ padding: 24 }}>Opening…</p>}>
        <EditorPage key={m[1]} docId={m[1]!} user={session.user} />
      </Suspense>
    );
  if (hash === '#/admin') return <AdminPage user={session.user} />;
  return <DocList user={session.user} />;
}
