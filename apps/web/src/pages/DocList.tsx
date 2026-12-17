import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowRightToLine, Check, Folder as FolderIcon, FolderPlus, LogOut, Pencil, Plus, Search, Settings, Shield, Trash2, X } from 'lucide-react';
import {
  api,
  createFolder,
  deleteDoc,
  deleteFolder,
  renameDoc,
  renameFolder,
  setDocFolder,
  setSession,
  type DocSummary,
  type Folder,
  type Me,
  type User,
} from '../api';
import { Avatar, BrandMark } from '../components/Brand';
import { RowMenu } from '../components/RowMenu';
import { ThemeToggle } from '../components/ThemeToggle';

type Sort = 'updated' | 'title' | 'owner';
/** 'all' shows everything; 'unfiled' shows only documents with no folder; otherwise a folder id. */
type FolderFilter = 'all' | 'unfiled' | string;

export function DocList({ user }: { user: User }) {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [title, setTitle] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>('updated');
  const [folderFilter, setFolderFilter] = useState<FolderFilter>('all');
  const [error, setError] = useState<string | null>(null);

  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [folderRenameDraft, setFolderRenameDraft] = useState('');

  function refreshDocs() {
    return api<{ docs: DocSummary[] }>('/api/docs').then((r) => setDocs(r.docs));
  }
  function refreshFolders() {
    return api<{ folders: Folder[] }>('/api/folders').then((r) => setFolders(r.folders));
  }

  function join(e: FormEvent) {
    e.preventDefault();
    const code = joinCode.replace(/\s+/g, '');
    if (code) location.hash = `#/join/${code}`;
  }

  useEffect(() => {
    refreshDocs().catch((e: Error) => setError(e.message));
    refreshFolders().catch(() => undefined);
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

  function startRename(d: DocSummary) {
    setOpenMenu(null);
    setRenamingId(d.id);
    setRenameDraft(d.title);
  }

  async function commitRename() {
    const id = renamingId;
    const t = renameDraft.trim();
    setRenamingId(null);
    if (!id || !t) return;
    setDocs((cur) => cur && cur.map((d) => (d.id === id ? { ...d, title: t } : d)));
    try {
      await renameDoc(id, t);
    } catch (err) {
      setError((err as Error).message);
      refreshDocs().catch(() => undefined);
    }
  }

  async function removeDoc(d: DocSummary) {
    setOpenMenu(null);
    if (!confirm(`Delete "${d.title}"? This can't be undone.`)) return;
    try {
      await deleteDoc(d.id);
      setDocs((cur) => cur && cur.filter((x) => x.id !== d.id));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function moveTo(d: DocSummary, folderId: string | null) {
    setOpenMenu(null);
    setDocs((cur) => cur && cur.map((x) => (x.id === d.id ? { ...x, folder_id: folderId } : x)));
    try {
      await setDocFolder(d.id, folderId);
      refreshFolders().catch(() => undefined);
    } catch (err) {
      setError((err as Error).message);
      refreshDocs().catch(() => undefined);
    }
  }

  async function addFolder(e: FormEvent) {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name) {
      setAddingFolder(false);
      return;
    }
    try {
      const f = await createFolder(name);
      setFolders((cur) => [...(cur ?? []), f].sort((a, b) => a.name.localeCompare(b.name)));
      setNewFolderName('');
      setAddingFolder(false);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function commitFolderRename() {
    const id = renamingFolderId;
    const name = folderRenameDraft.trim();
    setRenamingFolderId(null);
    if (!id || !name) return;
    setFolders((cur) => cur && cur.map((f) => (f.id === id ? { ...f, name } : f)));
    try {
      await renameFolder(id, name);
    } catch (err) {
      setError((err as Error).message);
      refreshFolders().catch(() => undefined);
    }
  }

  async function removeFolder(f: Folder) {
    if (!confirm(`Delete the folder "${f.name}"? Its documents stay, just unfiled.`)) return;
    if (folderFilter === f.id) setFolderFilter('all');
    setFolders((cur) => cur && cur.filter((x) => x.id !== f.id));
    setDocs((cur) => cur && cur.map((d) => (d.folder_id === f.id ? { ...d, folder_id: null } : d)));
    try {
      await deleteFolder(f.id);
    } catch (err) {
      setError((err as Error).message);
      refreshFolders().catch(() => undefined);
      refreshDocs().catch(() => undefined);
    }
  }

  const visible = useMemo(() => {
    if (!docs) return null;
    const q = query.trim().toLowerCase();
    let filtered = q ? docs.filter((d) => d.title.toLowerCase().includes(q) || d.owner_name.toLowerCase().includes(q)) : docs;
    if (folderFilter === 'unfiled') filtered = filtered.filter((d) => !d.folder_id);
    else if (folderFilter !== 'all') filtered = filtered.filter((d) => d.folder_id === folderFilter);
    const sorted = [...filtered];
    if (sort === 'title') sorted.sort((a, b) => a.title.localeCompare(b.title));
    else if (sort === 'owner') sorted.sort((a, b) => a.owner_name.localeCompare(b.owner_name));
    // 'updated' keeps the server's own order (most recently touched first).
    return sorted;
  }, [docs, query, sort, folderFilter]);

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
        <a className="icon-button" href="#/settings" title="Settings">
          <Settings size={16} />
        </a>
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
          <>
            <div className="folder-bar" role="tablist" aria-label="Folders">
              <button
                type="button"
                className={`folder-pill${folderFilter === 'all' ? ' active' : ''}`}
                onClick={() => setFolderFilter('all')}
              >
                All
              </button>
              <button
                type="button"
                className={`folder-pill${folderFilter === 'unfiled' ? ' active' : ''}`}
                onClick={() => setFolderFilter('unfiled')}
              >
                Unfiled
              </button>
              {(folders ?? []).map((f) =>
                renamingFolderId === f.id ? (
                  <input
                    key={f.id}
                    autoFocus
                    className="folder-pill-input"
                    value={folderRenameDraft}
                    maxLength={80}
                    onChange={(e) => setFolderRenameDraft(e.target.value)}
                    onBlur={commitFolderRename}
                    onKeyDown={(e: KeyboardEvent) => {
                      if (e.key === 'Enter') commitFolderRename();
                      if (e.key === 'Escape') setRenamingFolderId(null);
                    }}
                  />
                ) : (
                  <span key={f.id} className={`folder-pill${folderFilter === f.id ? ' active' : ''}`}>
                    <button type="button" onClick={() => setFolderFilter(f.id)}>
                      <FolderIcon size={13} /> {f.name} <span className="folder-pill-count">{f.doc_count}</span>
                    </button>
                    <button
                      type="button"
                      className="folder-pill-action"
                      title={`Rename "${f.name}"`}
                      onClick={() => {
                        setRenamingFolderId(f.id);
                        setFolderRenameDraft(f.name);
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                    <button type="button" className="folder-pill-action" title={`Delete "${f.name}"`} onClick={() => removeFolder(f)}>
                      <X size={12} />
                    </button>
                  </span>
                ),
              )}
              {addingFolder ? (
                <form className="folder-pill-new" onSubmit={addFolder}>
                  <input
                    autoFocus
                    placeholder="Folder name"
                    value={newFolderName}
                    maxLength={80}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    onBlur={() => !newFolderName.trim() && setAddingFolder(false)}
                    onKeyDown={(e: KeyboardEvent) => e.key === 'Escape' && setAddingFolder(false)}
                  />
                </form>
              ) : (
                <button type="button" className="folder-pill folder-pill-add" onClick={() => setAddingFolder(true)}>
                  <FolderPlus size={13} /> New folder
                </button>
              )}
            </div>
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
          </>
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
        ) : visible.length === 0 && (query || folderFilter !== 'all') ? (
          <p className="muted" style={{ padding: '8px 2px' }}>
            {query ? <>No documents match &ldquo;{query}&rdquo;.</> : 'Nothing in this folder yet.'}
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
            {visible.map((d) => {
              const canRename = d.role === 'owner' || d.role === 'editor';
              return (
                <li key={d.id}>
                  {renamingId === d.id ? (
                    <input
                      autoFocus
                      className="doc-title-input"
                      value={renameDraft}
                      maxLength={200}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e: KeyboardEvent) => {
                        if (e.key === 'Enter') commitRename();
                        if (e.key === 'Escape') setRenamingId(null);
                      }}
                    />
                  ) : (
                    <a href={`#/d/${d.id}`}>{d.title}</a>
                  )}
                  <span className={`role role-${d.role}`}>{d.role}</span>
                  <span className="muted small">
                    {d.role === 'owner' ? 'You' : d.owner_name} &middot; {new Date(d.updated_at).toLocaleString()}
                  </span>
                  <RowMenu open={openMenu === d.id} onOpenChange={(o) => setOpenMenu(o ? d.id : null)}>
                    {canRename && (
                      <button type="button" onClick={() => startRename(d)}>
                        <Pencil size={14} /> Rename
                      </button>
                    )}
                    <div className="row-menu-section">Move to folder</div>
                    <button type="button" onClick={() => moveTo(d, null)}>
                      {!d.folder_id && <Check size={13} />} <span>No folder</span>
                    </button>
                    {(folders ?? []).map((f) => (
                      <button type="button" key={f.id} onClick={() => moveTo(d, f.id)}>
                        {d.folder_id === f.id && <Check size={13} />} <span>{f.name}</span>
                      </button>
                    ))}
                    {d.role === 'owner' && (
                      <button type="button" className="row-menu-danger" onClick={() => removeDoc(d)}>
                        <Trash2 size={14} /> Delete
                      </button>
                    )}
                  </RowMenu>
                </li>
              );
            })}
          </ul>
        )}
      </main>
    </div>
  );
}
