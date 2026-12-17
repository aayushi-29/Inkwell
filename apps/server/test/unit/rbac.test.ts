import { describe, expect, it } from 'vitest';
import { DocPermissions, docCan, permissionMatrix, Roles, systemCan, SystemPermissions, SystemRoles } from '@inkwell/protocol';

describe('permission matrix', () => {
  it('is the documented table', () => {
    expect(permissionMatrix()).toEqual({
      document: {
        owner: [...DocPermissions],
        editor: ['doc.read', 'doc.write', 'doc.rename', 'doc.version.create', 'doc.version.restore', 'doc.comment', 'doc.comment.resolve'],
        commenter: ['doc.read', 'doc.comment'],
        viewer: ['doc.read'],
      },
      system: {
        admin: [...SystemPermissions],
        member: ['docs.create'],
        guest: [],
      },
    });
  });

  it('roles are strictly ordered: each role can do everything the one below it can', () => {
    for (let i = 1; i < Roles.length; i++) {
      for (const p of DocPermissions) if (docCan(Roles[i], p)) expect(docCan(Roles[i - 1], p)).toBe(true);
    }
    for (let i = 1; i < SystemRoles.length; i++) {
      for (const p of SystemPermissions) if (systemCan(SystemRoles[i], p)) expect(systemCan(SystemRoles[i - 1], p)).toBe(true);
    }
  });

  it('denies by default: no role, or an unknown role, has no permission', () => {
    for (const p of DocPermissions) {
      expect(docCan(null, p)).toBe(false);
      expect(docCan('superuser' as never, p)).toBe(false);
    }
    for (const p of SystemPermissions) expect(systemCan(undefined, p)).toBe(false);
  });
});
