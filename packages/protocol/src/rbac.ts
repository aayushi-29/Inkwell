/**
 * Role based access control, in one place.
 *
 * Two layers:
 *  - a system role per account (admin, member, guest), for what you can do in
 *    the workspace as a whole;
 *  - a document role per document (owner, editor, commenter, viewer), for what
 *    you can do with that document.
 *
 * Code never asks "is this user an owner?"; it asks "may this role do X?".
 * The server enforces it on every HTTP route and on the WebSocket (viewers'
 * writes are dropped server side); the web app only uses it to hide buttons.
 */

export const Roles = ['owner', 'editor', 'commenter', 'viewer'] as const;
export type Role = (typeof Roles)[number];

export const SystemRoles = ['admin', 'member', 'guest'] as const;
export type SystemRole = (typeof SystemRoles)[number];

export const DocPermissions = [
  'doc.read', // open, export, list members, list and preview versions
  'doc.write', // edit content over the WebSocket
  'doc.rename',
  'doc.version.create',
  'doc.version.restore',
  'doc.share', // add, change and remove members
  'doc.activity', // read the document's audit log
  'doc.delete',
  'doc.transfer', // hand ownership to another member
  'doc.comment', // start comment threads, reply, edit or delete your own comments
  'doc.comment.resolve', // resolve or reopen anyone's thread
  'doc.comment.moderate', // delete anyone's comments
] as const;
export type DocPermission = (typeof DocPermissions)[number];

export const SystemPermissions = [
  'docs.create',
  'admin.users.read',
  'admin.users.manage', // change system roles, suspend, sign out everywhere
  'admin.audit.read',
  'admin.docs.delete', // take down any document, without being able to read it
] as const;
export type SystemPermission = (typeof SystemPermissions)[number];

const DOC_MATRIX: Record<Role, ReadonlySet<DocPermission>> = {
  owner: new Set(DocPermissions),
  editor: new Set<DocPermission>([
    'doc.read',
    'doc.write',
    'doc.rename',
    'doc.version.create',
    'doc.version.restore',
    'doc.comment',
    'doc.comment.resolve',
  ]),
  // Can discuss the document but not change it: their sync writes are dropped.
  commenter: new Set<DocPermission>(['doc.read', 'doc.comment']),
  viewer: new Set<DocPermission>(['doc.read']),
};

const SYSTEM_MATRIX: Record<SystemRole, ReadonlySet<SystemPermission>> = {
  admin: new Set(SystemPermissions),
  member: new Set<SystemPermission>(['docs.create']),
  // Guests work only in documents someone shares with them.
  guest: new Set<SystemPermission>(),
};

export function docCan(role: Role | null | undefined, perm: DocPermission): boolean {
  return !!role && Object.hasOwn(DOC_MATRIX, role) && DOC_MATRIX[role].has(perm);
}

export function systemCan(role: SystemRole | null | undefined, perm: SystemPermission): boolean {
  return !!role && Object.hasOwn(SYSTEM_MATRIX, role) && SYSTEM_MATRIX[role].has(perm);
}

/** The matrix as plain data, for the API, the UI and the README table. */
export function permissionMatrix() {
  return {
    document: Object.fromEntries(Roles.map((r) => [r, DocPermissions.filter((p) => DOC_MATRIX[r].has(p))])),
    system: Object.fromEntries(SystemRoles.map((r) => [r, SystemPermissions.filter((p) => SYSTEM_MATRIX[r].has(p))])),
  };
}

export function canWrite(role: Role | null | undefined): boolean {
  return docCan(role, 'doc.write');
}
export function canManage(role: Role | null | undefined): boolean {
  return docCan(role, 'doc.share');
}
export function isRole(x: unknown): x is Role {
  return typeof x === 'string' && (Roles as readonly string[]).includes(x);
}
export function isSystemRole(x: unknown): x is SystemRole {
  return typeof x === 'string' && (SystemRoles as readonly string[]).includes(x);
}
