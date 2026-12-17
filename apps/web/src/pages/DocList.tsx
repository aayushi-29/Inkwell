import { useEffect, useState, type FormEvent } from 'react';
import { api, setSession, type DocSummary, type Me, type User } from '../api';
import { Avatar, BrandMark } from '../components/Brand';

export function DocList({ user }: { user: User }) {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [title, setTitle] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  function join(e: FormEvent) {
    e.preventDefault();
    const code = joinCode.replace(/\s+/g, '');
    if (code) location.hash = `#/join/${code}`;
  }

  useEffect(() => {
    api<{ docs: DocSummary[] }>('/api/docs')
      .then((r) => setDocs(r.docs))
      .catch((e: Error) => setError(e.message));
    // The workspace role can change while signed in, so ask the server rather than trusting the stored session.
    api<Me>('/api/me')
      .then(setMe)
      .catch(() => undefined);
  }, []);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<{ id: string }>('/api/docs', { body: { title: title.trim() || 'Untitled document' } });
      location.hash = `#/d/${r.id}`;
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const canCreate = me?.permissions.includes('docs.create') ?? false;
  const isAdmin = me?.permissions.includes('admin.users.read') ?? false;

  return (
    <div className="page">
      <header className="topbar">
        <span className="wordmark wordmark-sm">
          <BrandMark size={20} />
          <strong>Inkwell</strong>
        </span>
        <span className="muted small topbar-tagline">Real-time collaborative editor</span>
        <span className="spacer" />
        {isAdmin && (
          <a className="link" href="#/admin">
            Admin
          </a>
        )}
        <Avatar id={user.id} name={user.name} size={28} />
        <span className="muted">{user.name}</span>
        {me && <span className={`role role-sys-${me.system_role}`}>{me.system_role}</span>}
        <button
          className="link"
          onClick={() => {
            setSession(null);
            location.reload();
          }}
        >
          Sign out
        </button>
      </header>
      <main className="list">
        <div className="list-actions">
          {canCreate ? (
            <form className="new-doc" onSubmit={create}>
              <input placeholder="New document title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
              <button className="primary">+ New document</button>
            </form>
          ) : (
            me && <p className="muted">You have a guest account, so you can work on documents shared with you but can&rsquo;t create new ones.</p>
          )}
          <form className="join-code" onSubmit={join}>
            <input
              placeholder="Have a session code?"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value)}
              maxLength={32}
              aria-label="Session code"
            />
            <button disabled={!joinCode.trim()}>Join</button>
          </form>
        </div>
        {error && <p className="error">{error}</p>}
        {docs === null ? (
          <p className="muted">Loading&hellip;</p>
        ) : docs.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">
              <BrandMark size={28} />
            </div>
            <p>No documents yet</p>
            <p className="muted small">
              {canCreate ? 'Create one above, or ask a teammate to share one with you.' : 'Ask a teammate to share a document with you.'}
            </p>
          </div>
        ) : (
          <ul className="docs">
            {docs.map((d) => (
              <li key={d.id}>
                <a href={`#/d/${d.id}`}>{d.title}</a>
                <span className={`role role-${d.role}`}>{d.role}</span>
                <span className="muted small">
                  {d.role === 'owner' ? 'You' : d.owner_name} &middot; {new Date(d.updated_at).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
