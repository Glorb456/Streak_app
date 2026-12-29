-- What undo and redo work from: one row per change made through the API to a
-- task or a daily-task tick, with the rows as they stood before and after.
--
-- Per-node bookkeeping, never synced: it names rows by their local id, and an
-- undo is itself an ordinary edit, which is what travels. Only the routes write
-- here, so rows applied by a sync import are not something Ctrl+Z can reach.
-- Kept for a day (history_prune.sql).
CREATE TABLE IF NOT EXISTS change_history (
    id         BIGSERIAL PRIMARY KEY,
    source     TEXT NOT NULL,          -- 'app' or 'claude'
    kind       TEXT NOT NULL,          -- create | update | delete | reorder | habit
    changes    JSONB NOT NULL,         -- [{id, before, after, ...}], see history.py
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    undone_at  TIMESTAMPTZ             -- set = undone, and so available to redo
);
