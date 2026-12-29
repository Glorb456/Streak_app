-- Unlike tasks_update this sets position too: undoing a move puts the task
-- back where it was in its day, not at the top.
UPDATE tasks
SET description = $2,
    notes       = $3,
    category_id = (SELECT id FROM categories WHERE id = $4),
    due_date    = $5,
    done        = $6,
    position    = $7
WHERE id = $1;
