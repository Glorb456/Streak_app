-- One recorded change (or undo) at a time, until the transaction ends. Without
-- it two quick undos would both pick the same newest entry.
SELECT pg_advisory_xact_lock(hashtext('streak.change_history'));
