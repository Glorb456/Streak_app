-- Runs before each new entry. A new change discards whatever was waiting to be
-- redone, as in any editor.
DELETE FROM change_history
WHERE undone_at IS NOT NULL OR created_at < now() - interval '1 day';
