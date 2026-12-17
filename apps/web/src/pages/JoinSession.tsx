import { useEffect, useState } from 'react';
import { joinSession } from '../api';
import { PENDING_JOIN_KEY } from '../join';

/**
 * Lands here from a `#/join/<code>` link. The caller already knows the user
 * is signed in (see App.tsx \u2014 a signed-out visitor sees Login first, which
 * remembers the code and comes back here once they're in).
 */
export function JoinSession({ code }: { code: string }) {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    sessionStorage.removeItem(PENDING_JOIN_KEY);
    joinSession(code)
      .then((r) => {
        location.hash = `#/d/${r.doc_id}`;
      })
      .catch((e: Error) => setError(e.message));
  }, [code]);

  return (
    <div className="auth">
      <div className="card auth-card" style={{ textAlign: 'center' }}>
        {error ? (
          <>
            <h2>Can&rsquo;t join that session</h2>
            <p className="error">{error}</p>
            <a href="#/" className="link">
              Back to Inkwell
            </a>
          </>
        ) : (
          <p className="muted">Joining&hellip;</p>
        )}
      </div>
    </div>
  );
}
