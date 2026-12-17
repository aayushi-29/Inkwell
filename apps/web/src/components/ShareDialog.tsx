import { useEffect, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { api, type Member, type Role } from '../api';
import { LiveSessionPanel } from './LiveSessionPanel';

export function ShareDialog({ docId, onClose, onTransferred }: { docId: string; onClose: () => void; onTransferred?: () => void }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<{ members: Member[] }>(`/api/docs/${docId}/members`)
      .then((r) => setMembers(r.members))
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
  }, [docId]);

  async function invite(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api(`/api/docs/${docId}/members`, { body: { email, role } });
      setEmail('');
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function transfer(m: Member) {
    if (!confirm(`Make ${m.name} the owner? You'll stay on as an editor.`)) return;
    setError(null);
    try {
      await api(`/api/docs/${docId}/transfer`, { body: { email: m.email } });
      onTransferred?.();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function change(m: Member, next: Role | 'remove') {
    setError(null);
    try {
      if (next === 'remove') await api(`/api/docs/${docId}/members/${m.user_id}`, { method: 'DELETE' });
      else await api(`/api/docs/${docId}/members/${m.user_id}`, { method: 'PATCH', body: { role: next } });
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <aside className="panel" aria-label="Share">
      <div className="panel-head">
        <h2>Share</h2>
        <button className="icon-button" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      <LiveSessionPanel docId={docId} onEnded={load} />
      <h3 className="panel-subhead">People</h3>
      <form onSubmit={invite} className="invite">
        <input type="email" placeholder="teammate@example.com" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
          <option value="editor">Can edit</option>
          <option value="commenter">Can comment</option>
          <option value="viewer">Can view</option>
        </select>
        <button className="primary">Invite</button>
      </form>
      {error && <p className="error">{error}</p>}
      <ul className="members">
        {members.map((m) => (
          <li key={m.user_id}>
            <div>
              <strong>{m.name}</strong>
              <div className="muted small">{m.email}</div>
            </div>
            {m.role === 'owner' ? (
              <span className="muted small">Owner</span>
            ) : (
              <span className="member-actions">
                <select value={m.role} onChange={(e) => change(m, e.target.value as Role | 'remove')}>
                  <option value="editor">Can edit</option>
                  <option value="commenter">Can comment</option>
                  <option value="viewer">Can view</option>
                  <option value="remove">Remove access</option>
                </select>
                <button className="link small" onClick={() => void transfer(m)}>
                  Make owner
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
      <p className="muted small">Changes apply at once, even to people who have the document open.</p>
    </aside>
  );
}
