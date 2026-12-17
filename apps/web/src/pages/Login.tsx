import { useState, type FormEvent } from 'react';
import { api, setSession, type User } from '../api';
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
  const [busy, setBusy] = useState(false);

  const mismatch = mode === 'signup' && confirmPassword.length > 0 && password !== confirmPassword;
  const pendingJoin = sessionStorage.getItem(PENDING_JOIN_KEY);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (mode === 'signup' && password !== confirmPassword) {
      setError('Those passwords don\u2019t match.');
      return;
    }
    setBusy(true);
    try {
      const s = await api<{ token: string; user: User }>(`/api/auth/${mode}`, {
        body: mode === 'signup' ? { email, name, password } : { email, password },
      });
      setSession(s);
      // A pending join link survives signing in: send them straight to it instead of the dashboard.
      location.hash = pendingJoin ? `#/join/${pendingJoin}` : '#/';
      location.reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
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
              : 'Takes a few seconds, no card needed.'}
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
        <button className="primary" disabled={busy || (mode === 'signup' && mismatch)}>
          {busy ? 'Please wait\u2026' : mode === 'login' ? 'Sign in' : 'Create account'}
        </button>
        <button
          type="button"
          className="link"
          onClick={() => {
            setMode(mode === 'login' ? 'signup' : 'login');
            setError(null);
            setConfirmPassword('');
          }}
        >
          {mode === 'login' ? 'New here? Create an account' : 'Have an account? Sign in'}
        </button>
      </form>
    </div>
  );
}
