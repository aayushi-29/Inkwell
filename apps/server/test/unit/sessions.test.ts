import { describe, expect, it } from 'vitest';
import { generateSessionCode } from '../../src/sessions.js';

describe('generateSessionCode', () => {
  it('is 8 characters from the unambiguous alphabet', () => {
    const code = generateSessionCode();
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  });

  it('never contains look-alike characters', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateSessionCode()).not.toMatch(/[0O1IL]/);
    }
  });

  it("isn't the same twice in a row, for all practical purposes", () => {
    const a = generateSessionCode();
    const b = generateSessionCode();
    expect(a).not.toBe(b);
  });
});
