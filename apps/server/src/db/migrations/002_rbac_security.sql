-- Workspace (system) roles, session revocation and account suspension.
DO $$ BEGIN
  CREATE TYPE system_role AS ENUM ('admin', 'member', 'guest');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE users ADD COLUMN IF NOT EXISTS system_role   system_role NOT NULL DEFAULT 'member';
-- Bumped to sign a user out everywhere: every token carries the version it was issued with.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version integer     NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at   timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

CREATE INDEX IF NOT EXISTS audit_log_time_idx ON audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS users_admin_idx ON users (system_role) WHERE system_role = 'admin';
