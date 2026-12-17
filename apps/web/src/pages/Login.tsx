import { useState, type FormEvent } from 'react';
import { api, setSession, type User } from '../api';
import { PasswordField } from '../components/PasswordField';
import { BrandMark, CheckBadge } from '../components/Brand';

const FEATURES: { title: string; body: string }[] = [
  { title: 'Real-time collaboration', body: 'See everyone\u2019s cursor and edits land live, with no save button.' },
  { title: 'Works offline', body: 'Keep typing with no connection; your changes merge in automatically once you\u2019re back.' },
  { title: 'Comments & suggestions', body: 'Discuss a passage inline, or switch to Suggesting mode and let the owner accept or reject changes.' },
  { title: 'Roles for every document', body: 'Owner, editor, commenter or viewer \u2014 shared access without giving up control.' },
  { title: 'Version history', body: 'Save a named version any time and restore it later; nothing is ever truly lost.' },
];

export function Login() {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const mismatch = mode === 'signup' && confirmPassword.length > 0 && password !== confirmPassword;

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
      location.hash = '#/';
      location.reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <div className="auth-layout">
        <div className="auth-about">
          <div className="wordmark">
            <BrandMark size={30} />
            <h1>Inkwell</h1>
          </div>
          <p className="tagline">Write together, even offline.</p>
          <p className="muted">
            A real-time collaborative editor: several people writing the same document at once, with comments,
            suggestions and roles to keep everyone&rsquo;s access right.
          </p>
          <ul className="feature-list">
            {FEATURES.map((f) => (
              <li key={f.title}>
                <CheckBadge />
                <span>
                  <strong>{f.title}</strong>
                  <span className="muted small">{f.body}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
        <form className="card auth-card" onSubmit={submit}>
          <h2>{mode === 'login' ? 'Sign in' : 'Create your account'}</h2>
          <p className="muted small">
            {mode === 'login' ? 'Welcome back \u2014 pick up where you left off.' : 'Takes a few seconds, no card needed.'}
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
    </div>
  );
}
