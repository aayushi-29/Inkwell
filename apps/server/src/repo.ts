import type { Role, SystemRole } from '@inkwell/protocol';
import type { Pool } from './db/pool.js';

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  system_role: SystemRole;
  token_version: number;
  disabled_at: string | null;
  email_verified_at: string | null;
}

/** What every authenticated request checks against the token. */
export interface AuthState {
  id: string;
  email: string;
  name: string;
  system_role: SystemRole;
  token_version: number;
  disabled_at: string | null;
}

export interface AdminUserRow {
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

const USER_COLS = 'id, email, name, password_hash, system_role, token_version, disabled_at, email_verified_at';

export interface DocSummary {
  id: string;
  title: string;
  role: Role;
  owner_name: string;
  updated_at: string;
  folder_id: string | null;
}

export interface FolderRow {
  id: string;
  name: string;
  created_at: string;
  doc_count: number;
}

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

export interface MemberRow {
  user_id: string;
  email: string;
  name: string;
  role: Role;
}

export interface DocSessionRow {
  id: string;
  doc_id: string;
  code: string;
  access: 'editor' | 'viewer';
  created_by: string;
  created_at: string;
  ended_at: string | null;
}

export class Repo {
  constructor(readonly pool: Pool) {}

  async createUser(email: string, name: string, hash: string, role: SystemRole = 'member'): Promise<UserRow | null> {
    const r = await this.pool.query<UserRow>(
      `INSERT INTO users (email, name, password_hash, system_role) VALUES (lower($1), $2, $3, $4)
       ON CONFLICT (email) DO NOTHING RETURNING ${USER_COLS}`,
      [email, name, hash, role],
    );
    return r.rows[0] ?? null;
  }

  async userByEmail(email: string): Promise<UserRow | null> {
    const r = await this.pool.query<UserRow>(
      `SELECT ${USER_COLS} FROM users WHERE email = lower($1)`,
      [email],
    );
    return r.rows[0] ?? null;
  }

  async authState(userId: string): Promise<AuthState | null> {
    if (!isUuid(userId)) return null;
    const r = await this.pool.query<AuthState>(
      'SELECT id, email, name, system_role, token_version, disabled_at FROM users WHERE id = $1',
      [userId],
    );
    return r.rows[0] ?? null;
  }

  async markLogin(userId: string): Promise<void> {
    await this.pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
  }

  async renameSelf(userId: string, name: string): Promise<void> {
    await this.pool.query('UPDATE users SET name = $2 WHERE id = $1', [userId, name]);
  }

  /** The password hash alone, for verifying the current password on a change. */
  async passwordHash(userId: string): Promise<string | null> {
    const r = await this.pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId]);
    return r.rows[0]?.password_hash ?? null;
  }

  /** Sets a new password hash and signs the account out everywhere (the token version changes). Returns the fresh row for re-signing a token, or null if the account doesn't exist. */
  async setPassword(userId: string, hash: string): Promise<UserRow | null> {
    const r = await this.pool.query<UserRow>(
      `UPDATE users SET password_hash = $2, token_version = token_version + 1 WHERE id = $1 RETURNING ${USER_COLS}`,
      [userId, hash],
    );
    return r.rows[0] ?? null;
  }

  // ---- password reset --------------------------------------------------
  async createPasswordReset(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.pool.query('INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
      userId,
      tokenHash,
      expiresAt,
    ]);
  }

  /** Atomically claims an unused, unexpired token. A second use of the same link always fails. */
  async consumePasswordReset(tokenHash: string): Promise<string | null> {
    const r = await this.pool.query<{ user_id: string }>(
      `UPDATE password_reset_tokens SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING user_id`,
      [tokenHash],
    );
    return r.rows[0]?.user_id ?? null;
  }

  // ---- email verification ------------------------------------------------
  async createEmailVerification(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.pool.query('INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
      userId,
      tokenHash,
      expiresAt,
    ]);
  }

  /**
   * Atomically claims an unused, unexpired token and marks the account
   * verified in the same statement, so a verify link can only ever succeed
   * once. Returns the fresh user row (to sign them in right away) or null.
   */
  async consumeEmailVerification(tokenHash: string): Promise<UserRow | null> {
    const r = await this.pool.query<UserRow>(
      `WITH claimed AS (
         UPDATE email_verification_tokens SET used_at = now()
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
         RETURNING user_id
       )
       UPDATE users SET email_verified_at = COALESCE(email_verified_at, now())
         FROM claimed WHERE users.id = claimed.user_id
       RETURNING ${USER_COLS}`,
      [tokenHash],
    );
    return r.rows[0] ?? null;
  }

  // ---- folders -----------------------------------------------------------
  // Personal to the viewer: which folder a shared document sits in for them,
  // independent of how anyone else who can see it has filed it.

  async listFolders(userId: string): Promise<FolderRow[]> {
    const r = await this.pool.query<FolderRow>(
      `SELECT f.id, f.name, f.created_at, count(m.doc_id)::int AS doc_count
         FROM folders f
         LEFT JOIN document_members m ON m.folder_id = f.id
        WHERE f.user_id = $1
        GROUP BY f.id
        ORDER BY f.name`,
      [userId],
    );
    return r.rows;
  }

  async createFolder(userId: string, name: string): Promise<FolderRow> {
    const r = await this.pool.query<{ id: string; name: string; created_at: string }>(
      'INSERT INTO folders (user_id, name) VALUES ($1, $2) RETURNING id, name, created_at',
      [userId, name],
    );
    return { ...r.rows[0]!, doc_count: 0 };
  }

  async renameFolder(userId: string, folderId: string, name: string): Promise<boolean> {
    if (!isUuid(folderId)) return false;
    const r = await this.pool.query('UPDATE folders SET name = $3 WHERE id = $1 AND user_id = $2', [folderId, userId, name]);
    return (r.rowCount ?? 0) > 0;
  }

  /** Documents in it fall back to no folder (ON DELETE SET NULL). */
  async deleteFolder(userId: string, folderId: string): Promise<boolean> {
    if (!isUuid(folderId)) return false;
    const r = await this.pool.query('DELETE FROM folders WHERE id = $1 AND user_id = $2', [folderId, userId]);
    return (r.rowCount ?? 0) > 0;
  }

  /** Files (or unfiles) one of the caller's own documents. folderId must be one of their own folders, or null. */
  async setDocFolder(docId: string, userId: string, folderId: string | null): Promise<boolean> {
    if (folderId !== null && !isUuid(folderId)) return false;
    const r = await this.pool.query(
      `UPDATE document_members SET folder_id = $3
        WHERE doc_id = $1 AND user_id = $2
          AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = $3 AND user_id = $2))`,
      [docId, userId, folderId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Revoke every token the user holds. Returns the new version. */
  async bumpTokenVersion(userId: string): Promise<number> {
    const r = await this.pool.query<{ token_version: number }>(
      'UPDATE users SET token_version = token_version + 1 WHERE id = $1 RETURNING token_version',
      [userId],
    );
    return r.rows[0]?.token_version ?? 0;
  }

  async listUsers(limit: number, offset: number, q?: string): Promise<AdminUserRow[]> {
    const r = await this.pool.query<AdminUserRow>(
      `SELECT u.id, u.email, u.name, u.system_role, u.disabled_at, u.email_verified_at, u.last_login_at, u.created_at,
              (SELECT count(*)::int FROM documents d WHERE d.owner_id = u.id AND d.deleted_at IS NULL) AS docs_owned
         FROM users u
        WHERE $3::text IS NULL OR u.email ILIKE '%' || $3 || '%' OR u.name ILIKE '%' || $3 || '%'
        ORDER BY u.created_at
        LIMIT $1 OFFSET $2`,
      [limit, offset, q ?? null],
    );
    return r.rows;
  }

  /**
   * Change a user's system role or suspension. Refuses (returns 'last_admin')
   * if it would leave the workspace with no active admin; the check and the
   * update run in one transaction holding a lock, so two admins demoting each
   * other at once cannot both succeed.
   */
  async updateUser(
    userId: string,
    patch: { system_role?: SystemRole; disabled?: boolean },
  ): Promise<'ok' | 'not_found' | 'last_admin'> {
    if (!isUuid(userId)) return 'not_found';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(727275)');
      const cur = await client.query<{ system_role: SystemRole; disabled_at: string | null }>(
        'SELECT system_role, disabled_at FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const row = cur.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return 'not_found';
      }
      const willBeAdmin = (patch.system_role ?? row.system_role) === 'admin';
      const willBeActive = patch.disabled === undefined ? row.disabled_at === null : !patch.disabled;
      const isActiveAdmin = row.system_role === 'admin' && row.disabled_at === null;
      if (isActiveAdmin && !(willBeAdmin && willBeActive)) {
        const others = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM users WHERE system_role = 'admin' AND disabled_at IS NULL AND id <> $1",
          [userId],
        );
        if (others.rows[0]!.n === 0) {
          await client.query('ROLLBACK');
          return 'last_admin';
        }
      }
      await client.query(
        `UPDATE users SET
           system_role = COALESCE($2::system_role, system_role),
           disabled_at = CASE WHEN $3::boolean IS NULL THEN disabled_at
                              WHEN $3 THEN COALESCE(disabled_at, now()) ELSE NULL END,
           -- suspending or changing role signs the user out everywhere
           token_version = token_version + 1
         WHERE id = $1`,
        [userId, patch.system_role ?? null, patch.disabled ?? null],
      );
      await client.query('COMMIT');
      return 'ok';
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Deletes an account, and with it every document it OWNS: comments,
   * versions, sync history, members, the lot, exactly as a normal document
   * delete cascades. A document it only belongs to (shared with it, invited
   * to) is left completely alone for every other member; this only drops
   * that membership, the same as being removed from it. Refuses (returns
   * 'last_admin') under the same rule, and with the same advisory lock, as
   * updateUser, so deleting your own account can never leave the workspace
   * with no active admin.
   */
  async deleteAccount(userId: string): Promise<{ status: 'ok'; docIds: string[] } | { status: 'not_found' } | { status: 'last_admin' }> {
    if (!isUuid(userId)) return { status: 'not_found' };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(727275)');
      const cur = await client.query<{ email: string; system_role: SystemRole; disabled_at: string | null }>(
        'SELECT email, system_role, disabled_at FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const row = cur.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return { status: 'not_found' };
      }
      if (row.system_role === 'admin' && row.disabled_at === null) {
        const others = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM users WHERE system_role = 'admin' AND disabled_at IS NULL AND id <> $1",
          [userId],
        );
        if (others.rows[0]!.n === 0) {
          await client.query('ROLLBACK');
          return { status: 'last_admin' };
        }
      }
      const owned = await client.query<{ id: string }>('SELECT id FROM documents WHERE owner_id = $1', [userId]);
      // Logged before the row goes, with the email inline: the account won't
      // be there afterward for the usual actor_email join to find.
      await client.query(
        `INSERT INTO audit_log (doc_id, user_id, action, detail) VALUES (NULL, $1, 'account_deleted', $2::jsonb)`,
        [userId, JSON.stringify({ email: row.email, docs_deleted: owned.rows.length })],
      );
      await client.query('DELETE FROM documents WHERE owner_id = $1', [userId]);
      await client.query('DELETE FROM users WHERE id = $1', [userId]);
      await client.query('COMMIT');
      return { status: 'ok', docIds: owned.rows.map((r) => r.id) };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /** Hand a document to another member; the old owner stays on as an editor. */
  async transferOwnership(docId: string, fromUserId: string, toUserId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE documents SET owner_id = $2 WHERE id = $1', [docId, toUserId]);
      await client.query(
        `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, 'owner')
         ON CONFLICT (doc_id, user_id) DO UPDATE SET role = 'owner'`,
        [docId, toUserId],
      );
      await client.query("UPDATE document_members SET role = 'editor' WHERE doc_id = $1 AND user_id = $2", [docId, fromUserId]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * The workspace-wide feed behind the admin page. Unlike auditFor (gated on
   * doc.activity, so only someone who can already read the document sees
   * it), this reaches every document regardless of membership, so it must
   * never carry document content: `title` and `version` are user-authored
   * text, so they're stripped here before an admin ever sees them, however
   * the detail was logged. Everything else (who, when, which account, which
   * role) is membership and access information, not content.
   */
  async workspaceAudit(limit: number) {
    const r = await this.pool.query(
      `SELECT a.id, a.doc_id, a.action, (a.detail - 'title' - 'version') AS detail, a.created_at, u.email AS actor_email
         FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT $1`,
      [limit],
    );
    return r.rows;
  }

  async createDoc(ownerId: string, title: string): Promise<{ id: string }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const d = await client.query<{ id: string }>(
        'INSERT INTO documents (title, owner_id) VALUES ($1, $2) RETURNING id',
        [title, ownerId],
      );
      const id = d.rows[0]!.id;
      await client.query(
        "INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, 'owner')",
        [id, ownerId],
      );
      await client.query('COMMIT');
      return { id };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async listDocs(userId: string): Promise<DocSummary[]> {
    const r = await this.pool.query<DocSummary>(
      `SELECT d.id, d.title, m.role, u.name AS owner_name, d.updated_at, m.folder_id
         FROM document_members m
         JOIN documents d ON d.id = m.doc_id AND d.deleted_at IS NULL
         JOIN users u ON u.id = d.owner_id
        WHERE m.user_id = $1
        ORDER BY d.updated_at DESC
        LIMIT 200`,
      [userId],
    );
    return r.rows;
  }

  /** The user's role on a live (not deleted) document, or null. */
  async roleOf(docId: string, userId: string): Promise<Role | null> {
    if (!isUuid(docId)) return null;
    const r = await this.pool.query<{ role: Role }>(
      `SELECT m.role FROM document_members m
         JOIN documents d ON d.id = m.doc_id AND d.deleted_at IS NULL
        WHERE m.doc_id = $1 AND m.user_id = $2`,
      [docId, userId],
    );
    return r.rows[0]?.role ?? null;
  }

  async docMeta(docId: string): Promise<{ id: string; title: string; owner_id: string; updated_at: string } | null> {
    if (!isUuid(docId)) return null;
    const r = await this.pool.query(
      'SELECT id, title, owner_id, updated_at FROM documents WHERE id = $1 AND deleted_at IS NULL',
      [docId],
    );
    return r.rows[0] ?? null;
  }

  async renameDoc(docId: string, title: string): Promise<void> {
    await this.pool.query('UPDATE documents SET title = $2, updated_at = now() WHERE id = $1', [docId, title]);
  }

  async softDeleteDoc(docId: string): Promise<void> {
    await this.pool.query('UPDATE documents SET deleted_at = now() WHERE id = $1', [docId]);
  }

  async touchDoc(docId: string): Promise<void> {
    await this.pool.query('UPDATE documents SET updated_at = now() WHERE id = $1', [docId]);
  }

  async members(docId: string): Promise<MemberRow[]> {
    const r = await this.pool.query<MemberRow>(
      `SELECT m.user_id, u.email, u.name, m.role FROM document_members m
         JOIN users u ON u.id = m.user_id WHERE m.doc_id = $1
        ORDER BY (m.role = 'owner') DESC, u.name`,
      [docId],
    );
    return r.rows;
  }

  async setMember(docId: string, userId: string, role: Role): Promise<void> {
    await this.pool.query(
      `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [docId, userId, role],
    );
  }

  async removeMember(docId: string, userId: string): Promise<boolean> {
    const r = await this.pool.query('DELETE FROM document_members WHERE doc_id = $1 AND user_id = $2', [docId, userId]);
    return (r.rowCount ?? 0) > 0;
  }

  async listVersions(docId: string) {
    const r = await this.pool.query<{ id: string; name: string; created_at: string; created_by_name: string | null; bytes: number }>(
      `SELECT v.id, v.name, v.created_at, u.name AS created_by_name, octet_length(v.state) AS bytes
         FROM doc_versions v LEFT JOIN users u ON u.id = v.created_by
        WHERE v.doc_id = $1 ORDER BY v.created_at DESC LIMIT 100`,
      [docId],
    );
    return r.rows;
  }

  async createVersion(docId: string, name: string, state: Uint8Array, userId: string | null): Promise<{ id: string; created_at: string }> {
    const r = await this.pool.query<{ id: string; created_at: string }>(
      'INSERT INTO doc_versions (doc_id, name, state, created_by) VALUES ($1, $2, $3, $4) RETURNING id, created_at',
      [docId, name, Buffer.from(state), userId],
    );
    return r.rows[0]!;
  }

  async versionState(docId: string, versionId: string): Promise<{ name: string; state: Buffer } | null> {
    if (!isUuid(versionId)) return null;
    const r = await this.pool.query<{ name: string; state: Buffer }>(
      'SELECT name, state FROM doc_versions WHERE doc_id = $1 AND id = $2',
      [docId, versionId],
    );
    return r.rows[0] ?? null;
  }

  async audit(docId: string | null, userId: string | null, action: string, detail: Record<string, unknown> = {}): Promise<void> {
    await this.pool.query('INSERT INTO audit_log (doc_id, user_id, action, detail) VALUES ($1, $2, $3, $4)', [
      docId,
      userId,
      action,
      JSON.stringify(detail),
    ]);
  }

  async auditFor(docId: string) {
    const r = await this.pool.query(
      `SELECT a.action, a.detail, a.created_at, u.name AS user_name FROM audit_log a
         LEFT JOIN users u ON u.id = a.user_id WHERE a.doc_id = $1 ORDER BY a.created_at DESC LIMIT 50`,
      [docId],
    );
    return r.rows;
  }

  // ---- live sessions ---------------------------------------------------
  // A short, shareable code that grants editor or viewer access to a
  // document for as long as it's active \u2014 a Meet-style join link.

  async activeSession(docId: string): Promise<DocSessionRow | null> {
    const r = await this.pool.query<DocSessionRow>(
      `SELECT id, doc_id, code, access, created_by, created_at, ended_at
         FROM doc_sessions WHERE doc_id = $1 AND ended_at IS NULL`,
      [docId],
    );
    return r.rows[0] ?? null;
  }

  /** The live session for a code, joined to its (not deleted) document. Null once it's ended or never existed. */
  async sessionByCode(code: string): Promise<DocSessionRow | null> {
    const r = await this.pool.query<DocSessionRow>(
      `SELECT s.id, s.doc_id, s.code, s.access, s.created_by, s.created_at, s.ended_at
         FROM doc_sessions s JOIN documents d ON d.id = s.doc_id AND d.deleted_at IS NULL
        WHERE s.code = $1 AND s.ended_at IS NULL`,
      [code],
    );
    return r.rows[0] ?? null;
  }

  /** Ends whatever session is already active for this document (if any) and starts a new one. */
  async startSession(docId: string, createdBy: string, access: 'editor' | 'viewer', code: string): Promise<DocSessionRow> {
    await this.pool.query('UPDATE doc_sessions SET ended_at = now() WHERE doc_id = $1 AND ended_at IS NULL', [docId]);
    const r = await this.pool.query<DocSessionRow>(
      `INSERT INTO doc_sessions (doc_id, code, access, created_by) VALUES ($1, $2, $3, $4)
       RETURNING id, doc_id, code, access, created_by, created_at, ended_at`,
      [docId, code, access, createdBy],
    );
    return r.rows[0]!;
  }

  async setSessionAccess(sessionId: string, access: 'editor' | 'viewer'): Promise<void> {
    await this.pool.query('UPDATE doc_sessions SET access = $2 WHERE id = $1 AND ended_at IS NULL', [sessionId, access]);
  }

  /** Ends the session and returns the ids of users whose access it should take back (it's what granted them access in the first place). */
  async endSession(sessionId: string): Promise<string[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const joined = await client.query<{ user_id: string }>(
        'SELECT user_id FROM doc_session_joins WHERE session_id = $1 AND granted = true',
        [sessionId],
      );
      await client.query('UPDATE doc_sessions SET ended_at = now() WHERE id = $1 AND ended_at IS NULL', [sessionId]);
      await client.query('COMMIT');
      return joined.rows.map((r) => r.user_id);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /** `granted` says whether joining gave this user access they didn't already have. */
  async recordSessionJoin(sessionId: string, userId: string, granted: boolean): Promise<void> {
    await this.pool.query(
      `INSERT INTO doc_session_joins (session_id, user_id, granted) VALUES ($1, $2, $3)
       ON CONFLICT (session_id, user_id) DO UPDATE SET granted = doc_session_joins.granted OR EXCLUDED.granted`,
      [sessionId, userId, granted],
    );
  }

  // ---- comments ------------------------------------------------------------

  /** Every thread on a document with its replies, oldest first. Anchors come back as base64. */
  async listComments(docId: string): Promise<CommentThread[]> {
    const r = await this.pool.query<CommentThread>(
      `SELECT t.id, t.author_id, au.name AS author_name, encode(t.anchor_from, 'base64') AS anchor_from,
              encode(t.anchor_to, 'base64') AS anchor_to, t.quote, t.created_at, t.resolved_at,
              rb.name AS resolved_by_name,
              COALESCE(json_agg(json_build_object(
                'id', r.id, 'author_id', r.author_id, 'author_name', ru.name, 'body', r.body,
                'created_at', r.created_at, 'edited_at', r.edited_at) ORDER BY r.created_at, r.id)
                FILTER (WHERE r.id IS NOT NULL), '[]') AS replies
         FROM comment_threads t
         JOIN users au ON au.id = t.author_id
         LEFT JOIN users rb ON rb.id = t.resolved_by
         LEFT JOIN comment_replies r ON r.thread_id = t.id
         LEFT JOIN users ru ON ru.id = r.author_id
        WHERE t.doc_id = $1
        GROUP BY t.id, au.name, rb.name
        ORDER BY t.created_at, t.id
        LIMIT 500`,
      [docId],
    );
    return r.rows;
  }

  async createThread(
    docId: string,
    authorId: string,
    anchorFrom: Buffer,
    anchorTo: Buffer,
    quote: string,
    body: string,
  ): Promise<{ id: string }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const t = await client.query<{ id: string }>(
        `INSERT INTO comment_threads (doc_id, author_id, anchor_from, anchor_to, quote)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [docId, authorId, anchorFrom, anchorTo, quote],
      );
      const id = t.rows[0]!.id;
      await client.query('INSERT INTO comment_replies (thread_id, author_id, body) VALUES ($1, $2, $3)', [id, authorId, body]);
      await client.query('COMMIT');
      return { id };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /** A thread, only if it belongs to this document (so ids can't be used across documents). */
  async threadMeta(docId: string, threadId: string): Promise<{ author_id: string; resolved_at: string | null } | null> {
    if (!isUuid(threadId)) return null;
    const r = await this.pool.query<{ author_id: string; resolved_at: string | null }>(
      'SELECT author_id, resolved_at FROM comment_threads WHERE id = $1 AND doc_id = $2',
      [threadId, docId],
    );
    return r.rows[0] ?? null;
  }

  async addReply(threadId: string, authorId: string, body: string): Promise<{ id: string }> {
    const r = await this.pool.query<{ id: string }>(
      'INSERT INTO comment_replies (thread_id, author_id, body) VALUES ($1, $2, $3) RETURNING id',
      [threadId, authorId, body],
    );
    return r.rows[0]!;
  }

  async setThreadResolved(threadId: string, userId: string | null): Promise<void> {
    await this.pool.query(
      userId
        ? 'UPDATE comment_threads SET resolved_at = now(), resolved_by = $2 WHERE id = $1'
        : 'UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL WHERE id = $1',
      userId ? [threadId, userId] : [threadId],
    );
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.pool.query('DELETE FROM comment_threads WHERE id = $1', [threadId]);
  }

  /** A reply in this thread, and whether it is the comment that opened the thread. */
  async replyMeta(threadId: string, replyId: string): Promise<{ author_id: string; first: boolean } | null> {
    if (!isUuid(replyId)) return null;
    const r = await this.pool.query<{ author_id: string; first: boolean }>(
      `SELECT r.author_id,
              r.id = (SELECT id FROM comment_replies WHERE thread_id = $1 ORDER BY created_at, id LIMIT 1) AS first
         FROM comment_replies r WHERE r.id = $2 AND r.thread_id = $1`,
      [threadId, replyId],
    );
    return r.rows[0] ?? null;
  }

  async editReply(replyId: string, body: string): Promise<void> {
    await this.pool.query('UPDATE comment_replies SET body = $2, edited_at = now() WHERE id = $1', [replyId, body]);
  }

  async deleteReply(replyId: string): Promise<void> {
    await this.pool.query('DELETE FROM comment_replies WHERE id = $1', [replyId]);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(s: string): boolean {
  return UUID.test(s);
}
