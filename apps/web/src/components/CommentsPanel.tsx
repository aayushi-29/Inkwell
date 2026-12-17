import { useEffect, useReducer, useState } from 'react';
import { X } from 'lucide-react';
import type { Editor } from '@tiptap/react';
import { api, type CommentThread, type Role } from '../api';
import { threadRange } from '../editor/comments';
import { listSuggestions, resolveSuggestion } from '../editor/suggestions';

export interface Draft {
  quote: string;
  anchor_from: string;
  anchor_to: string;
}

interface Props {
  docId: string;
  editor: Editor;
  role: Role | null;
  me: string;
  threads: CommentThread[];
  active: string | null;
  draft: Draft | null;
  onDraftDone: () => void;
  onSelect: (id: string | null) => void;
  reload: () => Promise<void>;
  onClose: () => void;
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Suggestions and comment threads, in document order, like the Google Docs margin. */
export function CommentsPanel({ docId, editor, role, me, threads, active, draft, onDraftDone, onSelect, reload, onClose }: Props) {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const f = ({ transaction }: { transaction: { docChanged: boolean } }) => transaction.docChanged && force();
    editor.on('transaction', f);
    return () => {
      editor.off('transaction', f);
    };
  }, [editor]);

  const [showResolved, setShowResolved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canWrite = role === 'owner' || role === 'editor';
  const canComment = canWrite || role === 'commenter';

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const suggestions = listSuggestions(editor.state.doc);
  const placed = threads
    .map((t) => ({ t, range: threadRange(editor.state, t) }))
    .sort((a, b) => (a.range?.from ?? Infinity) - (b.range?.from ?? Infinity));
  const open = placed.filter((p) => !p.t.resolved_at);
  const resolved = placed.filter((p) => p.t.resolved_at);

  return (
    <aside className="panel comments" aria-label="Comments" data-testid="comments-panel">
      <div className="panel-head">
        <h2>Comments</h2>
        <button className="icon-button" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      {error && <p className="error">{error}</p>}

      {draft && (
        <NewThread
          draft={draft}
          onCancel={onDraftDone}
          onSubmit={(body) =>
            run(async () => {
              await api(`/api/docs/${docId}/comments`, { body: { ...draft, body } });
              onDraftDone();
            })
          }
        />
      )}

      {suggestions.length > 0 && (
        <section>
          <h3>Suggestions</h3>
          <ul className="threads">
            {suggestions.map((s) => (
              <li key={`${s.kind}:${s.id}`} className={`suggestion ${s.kind}`} data-testid="suggestion">
                <div className="small muted">
                  {s.authorName} {s.kind === 'insert' ? 'suggested adding' : 'suggested removing'}
                </div>
                <div className={s.kind === 'insert' ? 'suggest-ins' : 'suggest-del'}>{s.text}</div>
                {canWrite && (
                  <div className="thread-actions">
                    <button onClick={() => resolveSuggestion(editor, s, true)}>Accept</button>
                    <button onClick={() => resolveSuggestion(editor, s, false)}>Reject</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {open.length === 0 && !draft && suggestions.length === 0 && (
        <p className="muted small">
          {canComment ? 'Select some text and press Comment to start a discussion.' : 'No comments yet.'}
        </p>
      )}

      <ul className="threads">
        {open.map(({ t, range }) => (
          <Thread
            key={t.id}
            t={t}
            detached={!range || range.from === range.to}
            active={t.id === active}
            me={me}
            role={role}
            onSelect={() => onSelect(t.id)}
            run={run}
            docId={docId}
          />
        ))}
      </ul>

      {resolved.length > 0 && (
        <button className="link" onClick={() => setShowResolved(!showResolved)}>
          {showResolved ? 'Hide' : 'Show'} resolved ({resolved.length})
        </button>
      )}
      {showResolved && (
        <ul className="threads resolved">
          {resolved.map(({ t }) => (
            <Thread key={t.id} t={t} detached={false} active={false} me={me} role={role} onSelect={() => {}} run={run} docId={docId} />
          ))}
        </ul>
      )}
    </aside>
  );
}

function NewThread({ draft, onCancel, onSubmit }: { draft: Draft; onCancel: () => void; onSubmit: (body: string) => void }) {
  const [body, setBody] = useState('');
  return (
    <form
      className="thread new"
      onSubmit={(e) => {
        e.preventDefault();
        if (body.trim()) onSubmit(body.trim());
      }}
    >
      <blockquote>{draft.quote}</blockquote>
      <textarea autoFocus value={body} onChange={(e) => setBody(e.target.value)} placeholder="Add a comment" aria-label="New comment" maxLength={5000} />
      <div className="thread-actions">
        <button type="submit" className="primary" disabled={!body.trim()}>
          Comment
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Thread(props: {
  t: CommentThread;
  detached: boolean;
  active: boolean;
  me: string;
  role: Role | null;
  docId: string;
  onSelect: () => void;
  run: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const { t, detached, active, me, role, docId, onSelect, run } = props;
  const [reply, setReply] = useState('');
  const base = `/api/docs/${docId}/comments/${t.id}`;
  const isOwner = role === 'owner';
  const canComment = role === 'owner' || role === 'editor' || role === 'commenter';
  const canResolve = role === 'owner' || role === 'editor' || (canComment && t.author_id === me);
  const canDeleteThread = isOwner || (canComment && t.author_id === me);

  return (
    <li className={`thread${active ? ' active' : ''}${t.resolved_at ? ' is-resolved' : ''}`} onClick={onSelect} data-testid="thread">
      <blockquote className={detached ? 'detached' : ''}>
        {t.quote}
        {detached && <span className="small muted"> (text deleted)</span>}
      </blockquote>
      {t.replies.map((r, i) => (
        <div key={r.id} className="reply">
          <div className="small">
            <strong>{r.author_name}</strong> <span className="muted">{when(r.created_at)}{r.edited_at ? ' (edited)' : ''}</span>
          </div>
          <div className="body">{r.body}</div>
          {i > 0 && canComment && (r.author_id === me || isOwner) && (
            <button className="link small" onClick={() => run(() => api(`${base}/replies/${r.id}`, { method: 'DELETE' }))}>
              Delete
            </button>
          )}
        </div>
      ))}
      {t.resolved_at && (
        <div className="small muted">
          Resolved by {t.resolved_by_name ?? 'someone'} on {when(t.resolved_at)}
        </div>
      )}
      {canComment && !t.resolved_at && (
        <form
          className="reply-form"
          onSubmit={(e) => {
            e.preventDefault();
            const body = reply.trim();
            if (body) void run(() => api(`${base}/replies`, { body: { body } })).then(() => setReply(''));
          }}
        >
          <input value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Reply" aria-label="Reply" maxLength={5000} />
        </form>
      )}
      <div className="thread-actions">
        {canResolve && (
          <button onClick={() => run(() => api(base, { method: 'PATCH', body: { resolved: !t.resolved_at } }))}>
            {t.resolved_at ? 'Reopen' : 'Resolve'}
          </button>
        )}
        {canDeleteThread && (
          <button className="link" onClick={() => run(() => api(base, { method: 'DELETE' }))}>
            Delete thread
          </button>
        )}
      </div>
    </li>
  );
}
