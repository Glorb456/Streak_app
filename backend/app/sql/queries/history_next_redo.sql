-- The most recently undone first, so redo retraces undo. Parameters as in
-- history_next_undo.
SELECT id, source, kind, changes
FROM change_history
WHERE undone_at > now() - interval '1 day'
  AND ($1::text IS NULL OR source = $1)
  AND ($2::bigint IS NULL OR id = $2)
ORDER BY undone_at DESC, id DESC
LIMIT 1;
