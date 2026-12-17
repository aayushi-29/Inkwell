import { useState, type FormEvent } from 'react';
import { forgotPassword } from '../api';
import { BrandMark } from '../components/Brand';
import { ThemeToggle } from '../components/ThemeToggle';

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [resetUrl, setResetUrl] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await forgotPassword(email);
      setSent(true);
      setResetUrl(r.reset_url ?? null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <div className="auth-top">
        <a href="#/login" className="wordmark wordmark-sm auth-back">
          <BrandMark size={22} />
          <strong>Inkwell</strong>
        </a>
        <ThemeToggle />
      </div>
      <div className="card">
        <h2>Reset your password</h2>
        {sent ? (
          <>
            <p className="muted small">
              If an account exists for <strong>{email}</strong>, we&rsquo;ve sent a link to reset its password. It expires in an hour.
            </p>
            {resetUrl && (
              <div className="reset-fallback">
                <p className="muted small">
                  No email service is configured for this deployment yet, so here&rsquo;s the link directly instead:
                </p>
                <a className="reset-fallback-link" href={resetUrl}>
                  {resetUrl}
                </a>
              </div>
            )}
            <a className="link" href="#/login">
              Back to sign in
            </a>
          </>
        ) : (
          <form onSubmit={submit}>
            <p className="muted small">Enter the email on your account and we&rsquo;ll send a link to choose a new password.</p>
            <label>
              Email
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" autoFocus />
            </label>
            {error && <p className="error">{error}</p>}
            <button className="primary" disabled={busy}>
              {busy ? 'Sending\u2026' : 'Send reset link'}
            </button>
            <a className="link" href="#/login">
              Back to sign in
            </a>
          </form>
        )}
      </div>
    </div>
  );
}
