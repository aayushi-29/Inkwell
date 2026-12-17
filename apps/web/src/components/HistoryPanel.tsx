import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import * as Y from 'yjs';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import { api, type Version } from '../api';
import { SuggestionMarks } from '../editor/suggestions';

function decodeState(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function Preview({ state }: { state: string }) {
  const doc = useMemo(() => {
    const d = new Y.Doc();
    Y.applyUpdate(d, decodeState(state));
    return d;
  }, [state]);
  const editor = useEditor(
    {
      editable: false,
      extensions: [StarterKit.configure({ undoRedo: false }), ...SuggestionMarks, Collaboration.configure({ document: doc, field: 'default' })],
    },
    [doc],
  );
  useEffect(() => () => doc.destroy(), [doc]);
  return <EditorContent editor={editor} className="editor preview" />;
}

export function HistoryPanel({ docId, canEdit, onClose }: { docId: string; canEdit: boolean; onClose: () => void }) {
  const [versions, setVersions] = useState<Version[]>([]);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<{ id: string; name: string; state: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<{ versions: Version[] }>(`/api/docs/${docId}/versions`)
      .then((r) => setVersions(r.versions))
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
  }, [docId]);

  async function save() {
    setError(null);
    try {
      await api(`/api/docs/${docId}/versions`, { body: { name: name.trim() || `Version ${new Date().toLocaleString()}` } });
      setName('');
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function open(v: Version) {
    const r = await api<{ name: string; state: string }>(`/api/docs/${docId}/versions/${v.id}`);
    setSelected({ id: v.id, name: r.name, state: r.state });
  }

  async function restore() {
    if (!selected) return;
    if (!confirm(`Replace the document with "${selected.name}"? The current text is saved as a version first.`)) return;
    await api(`/api/docs/${docId}/versions/${selected.id}/restore`, { body: {} });
    setSelected(null);
    await load();
  }

  return (
    <aside className="panel wide" aria-label="Version history">
      <div className="panel-head">
        <h2>Version history</h2>
        <button className="icon-button" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      {canEdit && (
        <div className="invite">
          <input placeholder="Name this version" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
          <button className="primary" onClick={save}>
            Save version
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <ul className="versions">
        {versions.map((v) => (
          <li key={v.id} className={selected?.id === v.id ? 'selected' : ''}>
            <button className="link" onClick={() => open(v)}>
              {v.name}
            </button>
            <span className="muted small">
              {new Date(v.created_at).toLocaleString()} {v.created_by_name ? `· ${v.created_by_name}` : ''}
            </span>
          </li>
        ))}
        {versions.length === 0 && <li className="muted">No saved versions yet.</li>}
      </ul>
      {selected && (
        <div className="preview-wrap">
          <div className="panel-head">
            <strong>{selected.name}</strong>
            {canEdit && (
              <button className="primary" onClick={restore}>
                Restore this version
              </button>
            )}
          </div>
          <Preview key={selected.id} state={selected.state} />
        </div>
      )}
    </aside>
  );
}
