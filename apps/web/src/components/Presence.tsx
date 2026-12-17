import { useEffect, useState } from 'react';
import type { CollabProvider } from '@inkwell/client';

interface Person {
  id: string;
  name: string;
  color: string;
}

/** Avatars of everyone in the document, one per person even with several tabs. */
export function Presence({ provider, self }: { provider: CollabProvider; self: number }) {
  const [people, setPeople] = useState<Person[]>([]);
  useEffect(() => {
    const update = () => {
      const byId = new Map<string, Person>();
      provider.awareness.getStates().forEach((state, clientId) => {
        if (clientId === self) return;
        const u = (state as { user?: Partial<Person> }).user;
        if (!u?.name) return;
        byId.set(u.id ?? String(clientId), { id: u.id ?? String(clientId), name: u.name, color: u.color ?? '#888' });
      });
      setPeople(Array.from(byId.values()));
    };
    provider.awareness.on('change', update);
    update();
    return () => provider.awareness.off('change', update);
  }, [provider, self]);

  if (people.length === 0) return null;
  return (
    <div className="presence" aria-label={`${people.length} others here`}>
      {people.slice(0, 5).map((p) => (
        <span key={p.id} className="avatar" style={{ background: p.color }} title={p.name}>
          {p.name.slice(0, 1).toUpperCase()}
        </span>
      ))}
      {people.length > 5 && <span className="avatar more">+{people.length - 5}</span>}
    </div>
  );
}
