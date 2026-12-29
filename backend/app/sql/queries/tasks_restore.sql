-- Brings a deleted task back under its old local id (so open tabs and older
-- history entries still point at it) but with a fresh uid. To sync it is a new
-- row: the old uid's tombstone may already be on other nodes, and reviving that
-- uid would be flagged there as a conflict. A category or project deleted in
-- the meantime becomes none.
INSERT INTO tasks (id, description, notes, category_id, project_id, due_date, done, position, created_at)
VALUES ($1, $2, $3,
        (SELECT id FROM categories WHERE id = $4),
        (SELECT id FROM projects WHERE id = $5),
        $6, $7, $8, $9);
