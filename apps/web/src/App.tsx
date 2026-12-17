import { lazy, Suspense, useEffect, useState } from 'react';
import { getSession } from './api';
import { Welcome } from './pages/Welcome';
import { Login } from './pages/Login';
import { ForgotPassword } from './pages/ForgotPassword';
import { ResetPassword } from './pages/ResetPassword';
import { VerifyEmail } from './pages/VerifyEmail';
import { JoinSession } from './pages/JoinSession';
import { DocList } from './pages/DocList';
import { AdminPage } from './pages/AdminPage';
import { Settings } from './pages/Settings';
import { PENDING_JOIN_KEY } from './join';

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
  const join = /^#\/join\/([A-Za-z0-9]+)$/.exec(hash);
  const reset = /^#\/reset-password\/(.+)$/.exec(hash);
  const verify = /^#\/verify-email\/(.+)$/.exec(hash);

  // Both work whether or not you're already signed in (a link from an email).
  if (reset) return <ResetPassword token={decodeURIComponent(reset[1]!)} />;
  if (verify) return <VerifyEmail token={decodeURIComponent(verify[1]!)} />;

  if (!session) {
    // A join link skips the landing page: remember the code, sign in (or
    // create an account), then Login sends them straight back to it.
    if (join) {
      sessionStorage.setItem(PENDING_JOIN_KEY, join[1]!);
      return <Login initialMode="login" />;
    }
    if (hash === '#/login') return <Login initialMode="login" />;
    if (hash === '#/signup') return <Login initialMode="signup" />;
    if (hash === '#/forgot-password') return <ForgotPassword />;
    return <Welcome />;
  }

  if (join) return <JoinSession code={join[1]!} />;
  const m = /^#\/d\/([0-9a-f-]{36})$/.exec(hash);
  if (m)
    return (
      <Suspense fallback={<p className="muted" style={{ padding: 24 }}>Opening…</p>}>
        <EditorPage key={m[1]} docId={m[1]!} user={session.user} />
      </Suspense>
    );
  if (hash === '#/admin') return <AdminPage user={session.user} />;
  if (hash === '#/settings') return <Settings user={session.user} />;
  return <DocList user={session.user} />;
}
