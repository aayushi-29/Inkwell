import { useState, type FormEvent } from 'react';
import { ApiError, api, resendVerification, setSession, type User } from '../api';
import { PasswordField } from '../components/PasswordField';
import { BrandMark } from '../components/Brand';
import { ThemeToggle } from '../components/ThemeToggle';
import { PENDING_JOIN_KEY } from '../join';

export function Login({ initialMode = 'login' }: { initialMode?: 'login' | 'signup' }) {
  const [mode, setMode] = useState<'login' | 'signup'>(initialMode);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [unverified, setUnverified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [resendSent, setResendSent] = useState(false);
  const [resendUrl, setResendUrl] = useState<string | null>(null);

  // After signing up, we wait for the email link instead of signing in right away.
  const [awaitingVerification, setAwaitingVerification] = useState(false);
  const [verifyUrl, setVerifyUrl] = useState<string | null>(null);

  const mismatch = mode === 'signup' && confirmPassword.length > 0 && password !== confirmPassword;
  const pendingJoin = sessionStorage.getItem(PENDING_JOIN_KEY);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setUnverified(false);
    if (mode === 'signup' && password !== confirmPassword) {
      setError('Those passwords don\u2019t match.');
      return;
    }
    setBusy(true);
    try {
      if (mode === 'signup') {
        const r = await api<{ ok: true; email: string; verify_url?: string }>('/api/auth/signup', { body: { email, name, password } });
        setAwaitingVerification(true);
        setVerifyUrl(r.verify_url ?? null);
        return;
      }
      const s = await api<{ token: string; user: User }>('/api/auth/login', { body: { email, password } });
      setSession(s);
      // A pending join link survives signing in: send them straight to it instead of the dashboard.
      location.hash = pendingJoin ? `#/join/${pendingJoin}` : '#/';
      location.reload();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'email_unverified') setUnverified(true);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    setResendBusy(true);
    try {
      const r = await resendVerification(email);
      setResendSent(true);
      setResendUrl(r.verify_url ?? null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setResendBusy(false);
    }
  }

  if (awaitingVerification) {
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
          <h2>Verify your email</h2>
          <p className="muted small">
            We&rsquo;ve sent a link to <strong>{email}</strong> to confirm your address. Open it to finish creating your account.
          </p>
          {verifyUrl && (
            <div className="reset-fallback">
              <p className="muted small">No email service is configured for this deployment yet, so here&rsquo;s the link directly instead:</p>
              <a className="reset-fallback-link" href={verifyUrl}>
                {verifyUrl}
              </a>
            </div>
          )}
          <button type="button" className="link" onClick={() => setAwaitingVerification(false)}>
            Back to sign in
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="auth">
      <div className="auth-top">
        <a href="#/" className="wordmark wordmark-sm auth-back">
          <BrandMark size={22} />
          <strong>Inkwell</strong>
        </a>
        <ThemeToggle />
      </div>
      <form className="card auth-card" onSubmit={submit}>
        <h2>{mode === 'login' ? 'Sign in' : 'Create your account'}</h2>
        <p className="muted small">
          {pendingJoin
            ? "Sign in to join the document you've been invited to."
            : mode === 'login'
              ? 'Welcome back \u2014 pick up where you left off.'
              : "Takes a few seconds; we'll just ask you to confirm your email."}
        </p>
        {mode === 'signup' && (
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoComplete="name" />
          </label>
        )}
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        </label>
        <PasswordField
          label="Password"
          value={password}
          onChange={setPassword}
          minLength={mode === 'signup' ? 8 : 1}
          autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
        />
        {mode === 'login' && (
          <a className="link forgot-link" href="#/forgot-password">
            Forgot password?
          </a>
        )}
        {mode === 'signup' && (
          <>
            <PasswordField
              label="Confirm password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              minLength={8}
              autoComplete="new-password"
              error={mismatch}
            />
            {mismatch && <p className="error">Passwords don&rsquo;t match yet.</p>}
          </>
        )}
        {error && <p className="error">{error}</p>}
        {unverified &&
          (resendSent ? (
            <div className="reset-fallback">
              <p className="muted small">Sent &mdash; check your inbox.</p>
              {resendUrl && (
                <a className="reset-fallback-link" href={resendUrl}>
                  {resendUrl}
                </a>
              )}
            </div>
          ) : (
            <button type="button" className="link" onClick={resend} disabled={resendBusy}>
              {resendBusy ? 'Sending\u2026' : 'Resend verification email'}
            </button>
          ))}
        <button className="primary" disabled={busy || (mode === 'signup' && mismatch)}>
          {busy ? 'Please wait\u2026' : mode === 'login' ? 'Sign in' : 'Create account'}
        </button>
        <button
          type="button"
          className="link"
          onClick={() => {
            setMode(mode === 'login' ? 'signup' : 'login');
            setError(null);
            setUnverified(false);
            setConfirmPassword('');
          }}
        >
          {mode === 'login' ? 'New here? Create an account' : 'Have an account? Sign in'}
        </button>
      </form>
    </div>
  );
}
