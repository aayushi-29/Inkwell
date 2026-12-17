import { useState, type FormEvent } from 'react';
import { ArrowLeft, Check } from 'lucide-react';
import { changePassword, renameSelf, setSession, signOutEverywhere, type User } from '../api';
import { PasswordField } from '../components/PasswordField';
import { BrandMark } from '../components/Brand';
import { ThemeToggle } from '../components/ThemeToggle';

export function Settings({ user }: { user: User }) {
  const [name, setName] = useState(user.name);
  const [nameSaved, setNameSaved] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [nameBusy, setNameBusy] = useState(false);

  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirmNext, setConfirmNext] = useState('');
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSaved, setPwSaved] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);

  async function saveName(e: FormEvent) {
    e.preventDefault();
    const t = name.trim();
    if (!t || t === user.name) return;
    setNameBusy(true);
    setNameError(null);
    setNameSaved(false);
    try {
      await renameSelf(t);
      setNameSaved(true);
    } catch (err) {
      setNameError((err as Error).message);
    } finally {
      setNameBusy(false);
    }
  }

  async function savePassword(e: FormEvent) {
    e.preventDefault();
    setPwError(null);
    setPwSaved(false);
    if (next !== confirmNext) {
      setPwError('Those passwords don\u2019t match.');
      return;
    }
    setPwBusy(true);
    try {
      const s = await changePassword(current, next);
      setSession(s);
      setCurrent('');
      setNext('');
      setConfirmNext('');
      setPwSaved(true);
    } catch (err) {
      setPwError((err as Error).message);
    } finally {
      setPwBusy(false);
    }
  }

  return (
    <div className="page">
      <header className="topbar">
        <a href="#/" className="link">
          <ArrowLeft size={15} /> Documents
        </a>
        <strong>Settings</strong>
        <span className="spacer" />
        <ThemeToggle />
      </header>
      <main className="settings">
        <section className="card settings-section">
          <h2>Account</h2>
          <form onSubmit={saveName}>
            <label>
              Display name
              <input value={name} onChange={(e) => { setName(e.target.value); setNameSaved(false); }} maxLength={80} required />
            </label>
            <label>
              Email
              <input value={user.email} disabled />
            </label>
            {nameError && <p className="error">{nameError}</p>}
            <div className="settings-row">
              <button className="primary" disabled={nameBusy || !name.trim() || name.trim() === user.name}>
                Save name
              </button>
              {nameSaved && (
                <span className="muted small settings-saved">
                  <Check size={14} /> Saved
                </span>
              )}
            </div>
          </form>
        </section>

        <section className="card settings-section">
          <h2>Appearance</h2>
          <div className="settings-row">
            <span>Theme</span>
            <ThemeToggle labeled />
          </div>
        </section>

        <section className="card settings-section">
          <h2>Security</h2>
          <form onSubmit={savePassword}>
            <PasswordField label="Current password" value={current} onChange={setCurrent} autoComplete="current-password" minLength={1} />
            <PasswordField label="New password" value={next} onChange={setNext} autoComplete="new-password" minLength={8} />
            <PasswordField
              label="Confirm new password"
              value={confirmNext}
              onChange={setConfirmNext}
              autoComplete="new-password"
              minLength={8}
              error={confirmNext.length > 0 && confirmNext !== next}
            />
            {pwError && <p className="error">{pwError}</p>}
            <div className="settings-row">
              <button className="primary" disabled={pwBusy || !current || next.length < 8}>
                Change password
              </button>
              {pwSaved && (
                <span className="muted small settings-saved">
                  <Check size={14} /> Changed &mdash; other devices are signed out
                </span>
              )}
            </div>
          </form>
          <p className="muted small">Changing your password signs you out everywhere except here.</p>
          <div className="settings-row">
            <button type="button" onClick={() => confirm('Sign out of every device, including this one?') && signOutEverywhere()}>
              Sign out everywhere
            </button>
          </div>
        </section>

        <p className="muted small settings-brand">
          <BrandMark size={14} /> Inkwell
        </p>
      </main>
    </div>
  );
}
