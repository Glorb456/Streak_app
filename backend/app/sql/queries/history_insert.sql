INSERT INTO change_history (source, kind, changes)
VALUES ($1, $2, $3::jsonb)
RETURNING id;
