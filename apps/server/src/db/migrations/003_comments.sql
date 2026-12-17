-- Commenter role, and comment threads anchored to text.
ALTER TYPE doc_role ADD VALUE IF NOT EXISTS 'commenter' AFTER 'editor';

-- A thread is anchored to a range of text by two Yjs relative positions.
-- A relative position points at a character (by its CRDT id), not an offset,
-- so the anchor follows the text when other people type before it, and
-- collapses safely if the text is deleted.
CREATE TABLE IF NOT EXISTS comment_threads (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id      uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  anchor_from bytea NOT NULL,
  anchor_to   bytea NOT NULL,
  quote       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS comment_threads_doc_idx ON comment_threads (doc_id, created_at);

-- The first reply is the comment that opened the thread.
CREATE TABLE IF NOT EXISTS comment_replies (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id  uuid NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
  author_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at  timestamptz
);
CREATE INDEX IF NOT EXISTS comment_replies_thread_idx ON comment_replies (thread_id, created_at);
