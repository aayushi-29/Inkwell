-- Live, Meet-style collaboration sessions. A session is a short, shareable
-- code for one document: anyone signed in who has the code can join and get
-- editor or viewer access for as long as the session is active. The owner
-- who started it ("the host") can change the access level or end it, which
-- revokes access for everyone who joined only through it.

CREATE TABLE IF NOT EXISTS doc_sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  code       text NOT NULL,
  access     doc_role NOT NULL CHECK (access IN ('editor', 'viewer')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at   timestamptz
);
-- A code only has to be unique while its session is active: an ended
-- session's code can be reused by a later one.
CREATE UNIQUE INDEX IF NOT EXISTS doc_sessions_active_code ON doc_sessions (code) WHERE ended_at IS NULL;
-- At most one live session per document.
CREATE UNIQUE INDEX IF NOT EXISTS doc_sessions_one_active ON doc_sessions (doc_id) WHERE ended_at IS NULL;

-- Who joined a session, and whether joining actually granted them access
-- (true), as opposed to them already having at least as much access before
-- (false, e.g. the host invited them earlier). Ending the session only
-- revokes the ones it actually granted.
CREATE TABLE IF NOT EXISTS doc_session_joins (
  session_id uuid NOT NULL REFERENCES doc_sessions(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted    boolean NOT NULL,
  joined_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, user_id)
);
