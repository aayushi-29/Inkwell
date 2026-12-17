import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, Settings } from 'lucide-react';
import { api, type AdminUser, type AuditEvent, type SystemRole, type User } from '../api';
import { ThemeToggle } from '../components/ThemeToggle';

const ROLE_LABEL: Record<SystemRole, string> = { admin: 'Admin', member: 'Member', guest: 'Guest' };

/** Workspace admin: people, roles, suspensions, sessions, the audit log and document takedown. */
export function AdminPage({ user }: { user: User }) {
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [q, setQ] = useState('');
  const [docId, setDocId] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load(search = q) {
    try {
      const [u, a] = await Promise.all([
        api<{ users: AdminUser[] }>(`/api/admin/users?limit=100${search ? `&q=${encodeURIComponent(search)}` : ''}`),
        api<{ events: AuditEvent[] }>('/api/admin/audit?limit=50'),
      ]);
      setUsers(u.users);
      setEvents(a.events);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  useEffect(() => {
    void load('');
  }, []);

  async function act(label: string, fn: () => Promise<unknown>) {
    setError(null);
    setNote(null);
    try {
      await fn();
      setNote(label);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const setRole = (u: AdminUser, role: SystemRole) =>
    act(`${u.email} is now ${ROLE_LABEL[role].toLowerCase()}.`, () =>
      api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { system_role: role } }),
    );
  const setDisabled = (u: AdminUser, disabled: boolean) =>
    act(`${u.email} is ${disabled ? 'suspended' : 'active again'}.`, () =>
      api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { disabled } }),
    );

  function takeDown(e: FormEvent) {
    e.preventDefault();
    const id = docId.trim();
    if (!id || !confirm('Take this document down for everyone?')) return;
    void act('Document taken down.', () => api(`/api/admin/docs/${id}`, { method: 'DELETE' })).then(() => setDocId(''));
  }

  return (
    <div className="page">
      <header className="topbar">
        <a href="#/" className="link">
          <ArrowLeft size={15} /> Documents
        </a>
        <strong>Admin</strong>
        <span className="spacer" />
        <span className="muted">{user.name}</span>
        <a className="icon-button" href="#/settings" title="Settings">
          <Settings size={16} />
        </a>
        <ThemeToggle />
      </header>
      <main className="list admin">
        {error && <p className="error">{error}</p>}
        {note && <p className="muted">{note}</p>}

        <section>
          <h2>People</h2>
          <form
            className="new-doc"
            onSubmit={(e) => {
              e.preventDefault();
              void load(q);
            }}
          >
            <input placeholder="Search by name or email" value={q} onChange={(e) => setQ(e.target.value)} />
            <button>Search</button>
          </form>
          {users === null ? (
            <p className="muted">Loading…</p>
          ) : (
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Role</th>
                  <th>Docs owned</th>
                  <th>Last sign-in</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id} className={u.disabled_at ? 'suspended' : ''}>
                    <td>
                      <strong>{u.name}</strong>
                      <div className="muted small">{u.email}</div>
                      {u.disabled_at && <span className="role role-viewer">Suspended</span>}
                      {!u.email_verified_at && <span className="role role-unverified">Unverified</span>}
                    </td>
                    <td>
                      <select value={u.system_role} onChange={(e) => void setRole(u, e.target.value as SystemRole)} aria-label={`Role for ${u.email}`}>
                        {(Object.keys(ROLE_LABEL) as SystemRole[]).map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>{u.docs_owned}</td>
                    <td className="small">{u.last_login_at ? new Date(u.last_login_at).toLocaleString() : 'Never'}</td>
                    <td className="actions">
                      <button className="link" onClick={() => void setDisabled(u, !u.disabled_at)} disabled={u.id === user.id}>
                        {u.disabled_at ? 'Reactivate' : 'Suspend'}
                      </button>
                      <button
                        className="link"
                        onClick={() => void act(`${u.email} was signed out everywhere.`, () => api(`/api/admin/users/${u.id}/sign-out`, { body: {} }))}
                      >
                        Sign out
                      </button>
                      <button
                        className="link"
                        onClick={() => void act(`${u.email} can try signing in again.`, () => api(`/api/admin/users/${u.id}/unlock`, { body: {} }))}
                      >
                        Unlock
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section>
          <h2>Take down a document</h2>
          <p className="muted small">Admins can't read documents they aren't members of, but can remove one (for example after an abuse report).</p>
          <form className="new-doc" onSubmit={takeDown}>
            <input placeholder="Document id" value={docId} onChange={(e) => setDocId(e.target.value)} pattern="[0-9a-fA-F-]{36}" />
            <button className="danger">Take down</button>
          </form>
        </section>

        <section>
          <h2>Audit log</h2>
          <ul className="audit">
            {events.map((ev) => (
              <li key={ev.id}>
                <span className="small muted">{new Date(ev.created_at).toLocaleString()}</span> <strong>{ev.action}</strong>{' '}
                <span className="small">{ev.actor_email ?? 'unknown'}</span>
                {ev.detail && <code className="small"> {JSON.stringify(ev.detail)}</code>}
              </li>
            ))}
          </ul>
        </section>
      </main>
    </div>
  );
}
