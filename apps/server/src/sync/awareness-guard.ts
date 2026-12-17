import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

export interface Identity {
  userId: string;
  name: string;
}

/**
 * Rewrites a client's awareness update so presence cannot be spoofed.
 *
 * Wire format (y-protocols/awareness): varUint count, then per client
 * varUint clientID, varUint clock, varString JSON state.
 *
 * - `user.id` and `user.name` are replaced by the authenticated identity, so a
 *   user cannot show someone else's name on their cursor.
 * - A clientID already claimed by another connection is dropped, so one user
 *   cannot move or remove another user's cursor.
 */
export function guardAwarenessUpdate(
  update: Uint8Array,
  who: Identity,
  isOwnedByOther: (clientId: number) => boolean,
  minClock: (clientId: number) => number = () => 0,
): { update: Uint8Array; clientIds: number[]; clocks: number[]; bumped: number[] } | null {
  const dec = decoding.createDecoder(update);
  const enc = encoding.createEncoder();
  const count = decoding.readVarUint(dec);
  const kept: Array<[number, number, string]> = [];
  const bumped: number[] = [];
  for (let i = 0; i < count; i++) {
    const clientId = decoding.readVarUint(dec);
    let clock = decoding.readVarUint(dec);
    const raw = decoding.readVarString(dec);
    if (isOwnedByOther(clientId)) continue;
    let json = raw;
    if (raw !== 'null') {
      let state: Record<string, unknown>;
      try {
        state = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (state === null || typeof state !== 'object') continue;
      const user = (typeof state.user === 'object' && state.user) || {};
      const color = (user as { color?: unknown }).color;
      state.user = {
        id: who.userId,
        name: who.name,
        color: typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#888888',
      };
      json = JSON.stringify(state);
      if (json.length > 16_384) continue; // presence is small; refuse blobs
      // A cursor coming back after the server removed it (its old socket
      // closed while the browser was offline) would otherwise carry a clock
      // the server already used for the removal, and be ignored.
      const floor = minClock(clientId);
      if (clock < floor) {
        clock = floor;
        bumped.push(clientId);
      }
    }
    kept.push([clientId, clock, json]);
  }
  if (kept.length === 0) return null;
  encoding.writeVarUint(enc, kept.length);
  for (const [id, clock, json] of kept) {
    encoding.writeVarUint(enc, id);
    encoding.writeVarUint(enc, clock);
    encoding.writeVarString(enc, json);
  }
  return { update: encoding.toUint8Array(enc), clientIds: kept.map((k) => k[0]), clocks: kept.map((k) => k[1]), bumped };
}
