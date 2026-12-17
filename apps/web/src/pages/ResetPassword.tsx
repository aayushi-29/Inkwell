import { useState, type FormEvent } from 'react';
import { resetPassword } from '../api';
import { PasswordField } from '../components/PasswordField';
import { BrandMark } from '../components/Brand';
import { ThemeToggle } from '../components/ThemeToggle';

export function ResetPassword({ token }: { token: string }) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const mismatch = confirmPassword.length > 0 && password !== confirmPassword;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password !== confirmPassword) {
      setError('Those passwords don\u2019t match.');
      return;
    }
    setBusy(true);
    try {
      await resetPassword(token, password);
      setDone(true);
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
        <h2>Choose a new password</h2>
        {done ? (
          <>
            <p className="muted small">Your password has been changed. Sign in with it below.</p>
            <a className="button-like primary" href="#/login">
              Sign in
            </a>
          </>
        ) : (
          <form onSubmit={submit}>
            <PasswordField label="New password" value={password} onChange={setPassword} minLength={8} autoComplete="new-password" />
            <PasswordField
              label="Confirm new password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              minLength={8}
              autoComplete="new-password"
              error={mismatch}
            />
            {mismatch && <p className="error">Passwords don&rsquo;t match yet.</p>}
            {error && <p className="error">{error}</p>}
            <button className="primary" disabled={busy || password.length < 8 || mismatch}>
              {busy ? 'Saving\u2026' : 'Save new password'}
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
