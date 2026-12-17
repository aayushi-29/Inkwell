import { useEffect, useState } from 'react';
import {
  activeSession,
  endSession,
  joinUrl,
  setSessionAccess,
  startSession,
  type LiveSession,
  type SessionAccess,
} from '../api';

/**
 * A Google Meet style join link for one document: while it's live, anyone
 * signed in with the code can open the document and start collaborating,
 * without being invited by email first. Shown only to the owner, who can
 * change the access level or end it (which also shuts out anyone currently
 * in via the link).
 */
export function LiveSessionPanel({ docId, onEnded }: { docId: string; onEnded?: () => void }) {
  const [live, setLive] = useState<LiveSession | null | undefined>(undefined); // undefined = loading
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    activeSession(docId)
      .then((r) => setLive(r.session))
      .catch(() => setLive(null));
  }, [docId]);

  async function start(access: SessionAccess) {
    setBusy(true);
    setError(null);
    try {
      const r = await startSession(docId, access);
      setLive(r.session);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function changeAccess(access: SessionAccess) {
    if (!live) return;
    setBusy(true);
    setError(null);
    try {
      const r = await setSessionAccess(docId, access);
      setLive(r.session);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function end() {
    if (!confirm('End this session? Anyone who joined through the link loses access right away.')) return;
    setBusy(true);
    setError(null);
    try {
      await endSession(docId);
      setLive(null);
      onEnded?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!live) return;
    try {
      await navigator.clipboard.writeText(joinUrl(live.code));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard may be unavailable; the link is still shown below to copy by hand */
    }
  }

  if (live === undefined) return null;

  return (
    <section className="live-session">
      <h3 className="panel-subhead">Live session</h3>
      {!live ? (
        <>
          <p className="muted small">
            Start a session to get a link anyone signed in can use to join and collaborate right now &mdash; no invite needed.
          </p>
          <div className="live-session-start">
            <button className="primary" disabled={busy} onClick={() => void start('editor')}>
              Start session
            </button>
          </div>
        </>
      ) : (
        <div className="live-session-active">
          <div className="live-session-code">
            <code>{joinUrl(live.code)}</code>
            <button className="link small" onClick={() => void copy()}>
              {copied ? 'Copied!' : 'Copy link'}
            </button>
          </div>
          <label className="live-session-row">
            <span>People who join can</span>
            <select value={live.access} disabled={busy} onChange={(e) => void changeAccess(e.target.value as SessionAccess)}>
              <option value="editor">Edit</option>
              <option value="viewer">View only</option>
            </select>
          </label>
          <button className="link small" disabled={busy} onClick={() => void end()}>
            End session
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
