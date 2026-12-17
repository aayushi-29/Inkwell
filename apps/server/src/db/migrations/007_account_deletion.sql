-- Deleting an account deletes the documents it owns outright (cascading to
-- their content, comments, versions and shares, same as any other document
-- delete), but must not be blocked by traces of that person left behind in
-- OTHER people's documents: a version they authored, an audit log entry, a
-- live call session they started. Those three foreign keys were left at the
-- default (reject the delete) when they were first added, so this widens
-- them: the trace survives with its author blanked out, rather than the
-- account becoming undeletable. A document's own history only ever needs
-- "someone did this once"; it does not need the person to still exist.
--
-- The constraint names below are looked up rather than assumed, since they
-- were never given explicit names when first created.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'doc_versions'::regclass AND confrelid = 'users'::regclass
     AND pg_get_constraintdef(oid) LIKE '%(created_by)%';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE doc_versions DROP CONSTRAINT %I', c);
  END IF;
END $$;
ALTER TABLE doc_versions
  ADD CONSTRAINT doc_versions_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'audit_log'::regclass AND confrelid = 'users'::regclass
     AND pg_get_constraintdef(oid) LIKE '%(user_id)%';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE audit_log DROP CONSTRAINT %I', c);
  END IF;
END $$;
ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

-- A live/ended call session is ephemeral metadata (who started a call, not
-- what was said in it), so it goes with its creator rather than blocking
-- deletion; doc_session_joins already cascades the same way.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'doc_sessions'::regclass AND confrelid = 'users'::regclass
     AND pg_get_constraintdef(oid) LIKE '%(created_by)%';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE doc_sessions DROP CONSTRAINT %I', c);
  END IF;
END $$;
ALTER TABLE doc_sessions
  ADD CONSTRAINT doc_sessions_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE;
