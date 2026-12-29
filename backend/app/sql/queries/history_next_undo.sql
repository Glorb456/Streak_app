-- $1 limits it to one source, $2 to one entry; NULL means any.
SELECT id, source, kind, changes
FROM change_history
WHERE undone_at IS NULL
  AND created_at > now() - interval '1 day'
  AND ($1::text IS NULL OR source = $1)
  AND ($2::bigint IS NULL OR id = $2)
ORDER BY id DESC
LIMIT 1;
