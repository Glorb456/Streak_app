UPDATE change_history
SET undone_at = CASE WHEN $2::boolean THEN clock_timestamp() END
WHERE id = $1;
