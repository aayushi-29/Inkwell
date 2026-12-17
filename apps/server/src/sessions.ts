import { randomInt } from 'node:crypto';

// No 0/O, 1/I/L, or other look-alikes: a code is read aloud or typed from a
// screen share, so it should never be ambiguous.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** An 8 character, Meet-style join code (e.g. "K7F3QXWP"). */
export function generateSessionCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

/** Postgres' unique_violation code, so a route can retry a code collision. */
export const UNIQUE_VIOLATION = '23505';
