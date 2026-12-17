import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowRightToLine, LogOut, Plus, Search, Shield } from 'lucide-react';
import { api, setSession, type DocSummary, type Me, type User } from '../api';
import { Avatar, BrandMark } from '../components/Brand';
import { ThemeToggle } from '../components/ThemeToggle';

type Sort = 'updated' | 'title' | 'owner';

export function DocList({ user }: { user: User }) {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [title, setTitle] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>('updated');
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

  const visible = useMemo(() => {
    if (!docs) return null;
    const q = query.trim().toLowerCase();
    const filtered = q ? docs.filter((d) => d.title.toLowerCase().includes(q) || d.owner_name.toLowerCase().includes(q)) : docs;
    const sorted = [...filtered];
    if (sort === 'title') sorted.sort((a, b) => a.title.localeCompare(b.title));
    else if (sort === 'owner') sorted.sort((a, b) => a.owner_name.localeCompare(b.owner_name));
    // 'updated' keeps the server's own order (most recently touched first).
    return sorted;
  }, [docs, query, sort]);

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
            <Shield size={14} /> Admin
          </a>
        )}
        <Avatar id={user.id} name={user.name} size={28} />
        <span className="muted">{user.name}</span>
        {me && <span className={`role role-sys-${me.system_role}`}>{me.system_role}</span>}
        <span className="topbar-sep" aria-hidden="true" />
        <ThemeToggle />
        <button
          className="icon-button"
          onClick={() => {
            setSession(null);
            location.reload();
          }}
          title="Sign out"
        >
          <LogOut size={16} />
        </button>
      </header>
      <main className="list">
        <div className="list-actions">
          {canCreate ? (
            <form className="new-doc" onSubmit={create}>
              <input placeholder="New document title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
              <button className="primary">
                <Plus size={15} /> New document
              </button>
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
            <button disabled={!joinCode.trim()}>
              <ArrowRightToLine size={15} /> Join
            </button>
          </form>
        </div>
        {error && <p className="error">{error}</p>}
        {docs !== null && docs.length > 0 && (
          <div className="list-filters">
            <span className="search-box">
              <Search size={14} />
              <input placeholder="Search your documents" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search documents" />
            </span>
            <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
              <option value="updated">Last edited</option>
              <option value="title">Title</option>
              <option value="owner">Owner</option>
            </select>
          </div>
        )}
        {visible === null ? (
          <ul className="docs" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <li key={i} className="skeleton-row">
                <span className="skeleton skeleton-text" style={{ width: `${55 - i * 10}%` }} />
                <span className="skeleton skeleton-pill" />
                <span className="skeleton skeleton-text" style={{ width: 120 }} />
              </li>
            ))}
          </ul>
        ) : visible.length === 0 && query ? (
          <p className="muted" style={{ padding: '8px 2px' }}>
            No documents match &ldquo;{query}&rdquo;.
          </p>
        ) : visible.length === 0 ? (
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
            {visible.map((d) => (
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
