export type SystemRole = 'admin' | 'member' | 'guest';
export interface User {
  id: string;
  email: string;
  name: string;
  system_role?: SystemRole;
}
/** What GET /api/me returns: the account plus what its workspace role allows. */
export interface Me extends User {
  system_role: SystemRole;
  permissions: string[];
}
export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
export interface CommentReply {
  id: string;
  author_id: string;
  author_name: string;
  body: string;
  created_at: string;
  edited_at: string | null;
}
export interface CommentThread {
  id: string;
  author_id: string;
  author_name: string;
  anchor_from: string;
  anchor_to: string;
  quote: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by_name: string | null;
  replies: CommentReply[];
}
export interface AdminUser {
  id: string;
  email: string;
  name: string;
  system_role: SystemRole;
  disabled_at: string | null;
  email_verified_at: string | null;
  last_login_at: string | null;
  created_at: string;
  docs_owned: number;
}
export interface AuditEvent {
  id: string;
  doc_id: string | null;
  action: string;
  detail: Record<string, unknown> | null;
  created_at: string;
  actor_email: string | null;
}
export interface DocSummary {
  id: string;
  title: string;
  role: Role;
  owner_name: string;
  updated_at: string;
  folder_id: string | null;
}
export interface Folder {
  id: string;
  name: string;
  created_at: string;
  doc_count: number;
}
export interface Member {
  user_id: string;
  email: string;
  name: string;
  role: Role;
}
export interface Version {
  id: string;
  name: string;
  created_at: string;
  created_by_name: string | null;
  bytes: number;
}
export type SessionAccess = 'editor' | 'viewer';
export interface LiveSession {
  code: string;
  access: SessionAccess;
}

const KEY = 'inkwell.session';

export function getSession(): { token: string; user: User } | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null');
  } catch {
    return null;
  }
}
export function setSession(s: { token: string; user: User } | null) {
  if (s) localStorage.setItem(KEY, JSON.stringify(s));
  else localStorage.removeItem(KEY);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
  /** Losing access or a deleted document should not be retried. */
  get fatal() {
    return this.status === 401 || this.status === 403 || this.status === 404;
  }
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const s = getSession();
  const res = await fetch(path, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(s ? { authorization: `Bearer ${s.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && s) {
    setSession(null);
    // Setting the same hash fires no event, so reload to show the sign-in page.
    if (location.hash === '#/login') location.reload();
    else location.hash = '#/login';
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string })?.error ?? res.statusText, (data as { code?: string })?.code);
  return data as T;
}

/** Signs this account out on every device, then locally. */
export async function signOutEverywhere() {
  try {
    await api('/api/auth/logout-all', { body: {} });
  } finally {
    setSession(null);
    location.hash = '#/login';
    location.reload();
  }
}

// ---- account -----------------------------------------------------------

export async function renameSelf(name: string) {
  await api('/api/me', { method: 'PATCH', body: { name } });
  const s = getSession();
  if (s) setSession({ ...s, user: { ...s.user, name } });
}

export const changePassword = (current_password: string, new_password: string) =>
  api<{ token: string; user: User }>('/api/auth/change-password', { body: { current_password, new_password } });

export const forgotPassword = (email: string) => api<{ ok: true; reset_url?: string }>('/api/auth/forgot-password', { body: { email } });

export const resetPassword = (token: string, password: string) =>
  api<{ ok: true }>('/api/auth/reset-password', { body: { token, password } });

export const verifyEmail = (token: string) => api<{ token: string; user: User }>('/api/auth/verify-email', { body: { token } });

export const resendVerification = (email: string) =>
  api<{ ok: true; verify_url?: string }>('/api/auth/resend-verification', { body: { email } });

/** Deletes the account and every document it owns, then clears the local session. Documents it was only shared on are untouched. */
export async function deleteAccount(password: string) {
  await api('/api/auth/delete-account', { body: { password } });
  setSession(null);
}

// ---- documents -----------------------------------------------------------

export const renameDoc = (docId: string, title: string) => api(`/api/docs/${docId}`, { method: 'PATCH', body: { title } });
export const deleteDoc = (docId: string) => api(`/api/docs/${docId}`, { method: 'DELETE' });
export const setDocFolder = (docId: string, folderId: string | null) =>
  api(`/api/docs/${docId}/folder`, { method: 'PATCH', body: { folder_id: folderId } });

// ---- folders -------------------------------------------------------------

export const listFolders = () => api<{ folders: Folder[] }>('/api/folders');
export const createFolder = (name: string) => api<Folder>('/api/folders', { body: { name } });
export const renameFolder = (id: string, name: string) => api(`/api/folders/${id}`, { method: 'PATCH', body: { name } });
export const deleteFolder = (id: string) => api(`/api/folders/${id}`, { method: 'DELETE' });

// ---- live sessions ---------------------------------------------------
// A Meet-style join code for a document: owner-only to start, adjust or end.

export const activeSession = (docId: string) => api<{ session: LiveSession | null }>(`/api/docs/${docId}/sessions/active`);
export const startSession = (docId: string, access: SessionAccess) =>
  api<{ session: LiveSession }>(`/api/docs/${docId}/sessions`, { body: { access } });
export const setSessionAccess = (docId: string, access: SessionAccess) =>
  api<{ session: LiveSession }>(`/api/docs/${docId}/sessions/active`, { method: 'PATCH', body: { access } });
export const endSession = (docId: string) => api(`/api/docs/${docId}/sessions/active/end`, { method: 'POST', body: {} });
export const joinSession = (code: string) => api<{ doc_id: string; title: string }>('/api/sessions/join', { body: { code } });

/** Where a join link for this code should be opened from any browser. */
export const joinUrl = (code: string) => `${location.origin}/#/join/${code}`;

export const wsBase = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

export const getTicket = (docId: string) => async () =>
  (await api<{ ticket: string }>('/api/ws-ticket', { body: { docId } })).ticket;

const COLORS = ['#8a3b2b', '#2f6b5e', '#3a4f73', '#8a6a2f', '#6a3b6e', '#4f6b3a', '#a1543a', '#45506b'];
export function colorFor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}
