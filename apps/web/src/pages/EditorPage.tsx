import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import Placeholder from '@tiptap/extension-placeholder';
import { History, ListTree, MessageSquare, Maximize2, MessageSquarePlus, Minimize2, Settings, Users } from 'lucide-react';
import { CollabProvider, type Status } from '@inkwell/client';
import { api, colorFor, getTicket, wsBase, type CommentThread, type Role, type User } from '../api';
import { BrandMark } from '../components/Brand';
import { Toolbar } from '../components/Toolbar';
import { Presence } from '../components/Presence';
import { ShareDialog } from '../components/ShareDialog';
import { ResizablePanel } from '../components/ResizablePanel';
import { HistoryPanel } from '../components/HistoryPanel';
import { OutlinePanel } from '../components/OutlinePanel';
import { CommentsPanel, type Draft } from '../components/CommentsPanel';
import { ThemeToggle } from '../components/ThemeToggle';
import { SuggestionMarks, createSuggestionExtension, type SuggestCtl } from '../editor/suggestions';
import { anchorsFor, createCommentsExtension, refreshComments, selectedRange, type CommentCtl } from '../editor/comments';

interface Props {
  docId: string;
  user: User;
}

/**
 * One open document. The Y.Doc is kept in IndexedDB as well as synced, so the
 * page opens instantly, works offline, and survives closing the tab while
 * offline. On reconnect the provider's handshake merges both sides.
 */
export function EditorPage({ docId, user }: Props) {
  const color = useMemo(() => colorFor(user.id), [user.id]);
  const { doc, provider, local } = useMemo(() => {
    const doc = new Y.Doc();
    const local = new IndexeddbPersistence(`inkwell:${user.id}:${docId}`, doc);
    const provider = new CollabProvider({ url: wsBase(), docId, doc, getTicket: getTicket(docId) });
    return { doc, provider, local };
  }, [docId, user.id]);

  const [status, setStatus] = useState<Status>(provider.status);
  const [synced, setSynced] = useState(false);
  const [savedLocally, setSavedLocally] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [role, setRole] = useState<Role | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [panel, setPanel] = useState<'share' | 'history' | 'comments' | 'outline' | null>(null);
  const [focusMode, setFocusMode] = useState(false);
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [activeThread, setActiveThread] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [suggesting, setSuggesting] = useState(false);

  // Plain objects the editor plugins read on every keystroke, without re-creating the editor.
  const suggestCtl = useRef<SuggestCtl>({ suggesting: false, user: { id: user.id, name: user.name } }).current;
  const commentCtl = useRef<CommentCtl>({ threads: [], active: null, onSelect: () => {} }).current;

  const loadComments = useCallback(async () => {
    try {
      const r = await api<{ threads: CommentThread[] }>(`/api/docs/${docId}/comments`);
      setThreads(r.threads);
    } catch {
      /* offline or no access: keep what we have */
    }
  }, [docId]);

  useEffect(() => {
    const onStatus = (s: Status) => setStatus(s);
    const onSynced = (v: boolean) => setSynced(v);
    const onRole = (r: Role) => setRole(r);
    const onFatal = (code: number) =>
      setFatal(code === 4404 ? 'This document was deleted.' : 'You no longer have access to this document.');
    provider.on('status', onStatus);
    provider.on('synced', onSynced);
    provider.on('role', onRole);
    provider.on('fatal', onFatal);
    // The provider starts connecting while the page renders, so it may already
    // be connected (and synced) by now: read its state, don't wait for events.
    setStatus(provider.status);
    setSynced(provider.synced);
    if (provider.role) setRole(provider.role);
    const onComments = () => void loadComments();
    provider.on('comments', onComments);
    local.on('synced', () => setSavedLocally(true));
    const goOnline = () => {
      setOnline(true);
      // Reconnect at once (this also puts our cursor back for the others).
      void provider.connect();
      void loadComments();
    };
    const goOffline = () => {
      setOnline(false);
      // Don't wait for a dead socket to time out: keep editing locally and sync on return.
      provider.disconnect();
    };
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    api<{ title: string; role: Role }>(`/api/docs/${docId}`)
      .then((d) => {
        setTitle(d.title);
        setRole((r) => r ?? d.role);
      })
      .catch((e: Error & { status?: number }) => {
        if (navigator.onLine && e.status === 404) setFatal('Document not found.');
      });
    void loadComments();
    return () => {
      provider.off('comments', onComments);
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      provider.destroy();
      void local.destroy();
      doc.destroy();
    };
  }, [doc, provider, local, docId, loadComments]);

  // Fetch comments again whenever we finish (re)syncing: we may have missed notices while away.
  useEffect(() => {
    if (synced) void loadComments();
  }, [synced, loadComments]);

  // Focus mode hides the surrounding chrome so there's nothing but the page; Escape backs out of it.
  useEffect(() => {
    if (!focusMode) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setFocusMode(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusMode]);

  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({ undoRedo: false }), // Yjs brings its own per-user undo
        Collaboration.configure({ document: doc, field: 'default' }),
        CollaborationCaret.configure({ provider, user: { name: user.name, color } }),
        Placeholder.configure({ placeholder: 'Start writing…' }),
        ...SuggestionMarks,
        createSuggestionExtension(suggestCtl),
        createCommentsExtension(commentCtl),
      ],
      editable: false,
    },
    [doc, provider],
  );

  useEffect(() => {
    editor?.setEditable(role === 'owner' || role === 'editor');
  }, [editor, role]);

  // Keep the plugins' view of comments and suggestion mode current.
  useEffect(() => {
    commentCtl.threads = threads;
    commentCtl.active = activeThread;
    commentCtl.onSelect = (id) => {
      setActiveThread(id);
      setPanel('comments');
    };
    if (editor) refreshComments(editor);
  }, [editor, threads, activeThread, commentCtl]);

  const canWriteDoc = role === 'owner' || role === 'editor';
  useEffect(() => {
    suggestCtl.suggesting = suggesting && canWriteDoc;
  }, [suggesting, canWriteDoc, suggestCtl]);

  function startComment() {
    if (!editor) return;
    const r = selectedRange(editor);
    if (!r) return;
    const anchors = anchorsFor(editor.state, r.from, r.to);
    if (!anchors) return;
    const quote = editor.state.doc.textBetween(r.from, r.to, ' ').slice(0, 1000);
    setDraft({ ...anchors, quote });
    setActiveThread(null);
    setPanel('comments');
  }

  async function saveTitle() {
    const t = title.trim();
    if (!t) return;
    await api(`/api/docs/${docId}`, { method: 'PATCH', body: { title: t } }).catch(() => {});
  }

  const canEdit = canWriteDoc;
  const canComment = canEdit || role === 'commenter';
  const openThreads = threads.filter((t) => !t.resolved_at).length;
  const statusText = fatal
    ? 'Disconnected'
    : !online
      ? savedLocally
        ? 'Offline · edits saved on this device'
        : 'Offline'
      : status === 'connected' && synced
        ? 'All changes synced'
        : status === 'connecting'
          ? 'Connecting…'
          : 'Reconnecting…';
  const statusClass = !online ? 'off' : status === 'connected' && synced ? 'ok' : 'warn';

  return (
    <div className={`page${focusMode ? ' focus-mode' : ''}`}>
      {!focusMode && (
        <header className="topbar">
          <a href="#/" className="wordmark wordmark-sm">
            <BrandMark size={20} />
            <strong>Inkwell</strong>
          </a>
          <input
            className="title"
            value={title}
            disabled={!canEdit}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            aria-label="Document title"
          />
          <span className={`status ${statusClass}`} role="status">
            {statusText}
          </span>
          <span className="spacer" />
          <Presence provider={provider} self={doc.clientID} />
          {role === 'viewer' && <span className="role role-viewer">View only</span>}
          {role === 'commenter' && <span className="role role-viewer">Can comment</span>}
          {canEdit && (
            <select
              aria-label="Mode"
              value={suggesting ? 'suggesting' : 'editing'}
              onChange={(e) => setSuggesting(e.target.value === 'suggesting')}
              data-testid="mode"
            >
              <option value="editing">Editing</option>
              <option value="suggesting">Suggesting</option>
            </select>
          )}
          {canComment && (
            <button onMouseDown={(e) => e.preventDefault()} onClick={startComment} title="Comment on the selected text">
              <MessageSquarePlus size={15} /> Comment
            </button>
          )}
          <button
            className={panel === 'outline' ? 'active' : ''}
            onClick={() => setPanel(panel === 'outline' ? null : 'outline')}
            title="Outline"
          >
            <ListTree size={15} /> Outline
          </button>
          <button
            className={panel === 'comments' ? 'active' : ''}
            onClick={() => setPanel(panel === 'comments' ? null : 'comments')}
            data-testid="comments-toggle"
            title="Comments"
          >
            <MessageSquare size={15} /> Comments{openThreads ? ` (${openThreads})` : ''}
          </button>
          <button
            className={panel === 'history' ? 'active' : ''}
            onClick={() => setPanel(panel === 'history' ? null : 'history')}
            title="Version history"
          >
            <History size={15} /> History
          </button>
          {role === 'owner' && (
            <button
              className={`primary${panel === 'share' ? ' active' : ''}`}
              onClick={() => setPanel(panel === 'share' ? null : 'share')}
              title="Share"
            >
              <Users size={15} /> Share
            </button>
          )}
          <span className="topbar-sep" aria-hidden="true" />
          <a className="icon-button" href="#/settings" title="Settings">
            <Settings size={16} />
          </a>
          <ThemeToggle />
          <button
            className="icon-button"
            onClick={() => {
              setPanel(null);
              setFocusMode(true);
            }}
            title="Focus mode (hide everything but the page)"
          >
            <Maximize2 size={16} />
          </button>
        </header>
      )}
      {focusMode && (
        <button className="icon-button focus-exit" onClick={() => setFocusMode(false)} title="Exit focus mode (Esc)">
          <Minimize2 size={16} />
        </button>
      )}
      {fatal && <div className="banner">{fatal}</div>}
      <div className="workspace">
        <main className="editor-wrap">
          {canEdit && editor && !suggesting && <Toolbar editor={editor} />}
          {canEdit && suggesting && (
            <div className="suggest-note" role="note">
              Suggesting: your typing and deletions show as suggestions for the owner or an editor to accept.
            </div>
          )}
          <EditorContent editor={editor} className="editor" />
        </main>
        {panel && !focusMode && (
          <ResizablePanel>
            {panel === 'share' && <ShareDialog docId={docId} onClose={() => setPanel(null)} onTransferred={() => setPanel(null)} />}
            {panel === 'history' && <HistoryPanel docId={docId} canEdit={canEdit} onClose={() => setPanel(null)} />}
            {panel === 'outline' && editor && <OutlinePanel editor={editor} onClose={() => setPanel(null)} />}
            {panel === 'comments' && editor && (
              <CommentsPanel
                docId={docId}
                editor={editor}
                role={role}
                me={user.id}
                threads={threads}
                active={activeThread}
                draft={draft}
                onDraftDone={() => setDraft(null)}
                onSelect={setActiveThread}
                reload={loadComments}
                onClose={() => setPanel(null)}
              />
            )}
          </ResizablePanel>
        )}
      </div>
    </div>
  );
}
