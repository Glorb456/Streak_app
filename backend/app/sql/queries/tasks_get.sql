-- Whole rows for the undo history, locked so what is recorded as "before" is
-- what the write that follows really replaces.
SELECT id, description, notes, category_id, project_id, due_date, done, position, created_at
FROM tasks
WHERE id = ANY($1::int[])
ORDER BY id
FOR UPDATE;
