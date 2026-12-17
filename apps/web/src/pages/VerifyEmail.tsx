import { useEffect, useState } from 'react';
import { setSession, verifyEmail } from '../api';
import { BrandMark } from '../components/Brand';
import { ThemeToggle } from '../components/ThemeToggle';
import { PENDING_JOIN_KEY } from '../join';

export function VerifyEmail({ token }: { token: string }) {
  const [state, setState] = useState<'checking' | 'error'>('checking');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    verifyEmail(token)
      .then((s) => {
        if (cancelled) return;
        setSession(s);
        const pendingJoin = sessionStorage.getItem(PENDING_JOIN_KEY);
        location.hash = pendingJoin ? `#/join/${pendingJoin}` : '#/';
        location.reload();
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setError(err.message);
        setState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  return (
    <div className="auth">
      <div className="auth-top">
        <a href="#/" className="wordmark wordmark-sm auth-back">
          <BrandMark size={22} />
          <strong>Inkwell</strong>
        </a>
        <ThemeToggle />
      </div>
      <div className="card">
        <h2>Verifying your email</h2>
        {state === 'checking' ? (
          <p className="muted small">One moment&hellip;</p>
        ) : (
          <>
            <p className="error">{error}</p>
            <p className="muted small">The link may have already been used or expired.</p>
            <a className="link" href="#/forgot-password">
              Get a new link
            </a>
            <a className="link" href="#/login">
              Back to sign in
            </a>
          </>
        )}
      </div>
    </div>
  );
}
