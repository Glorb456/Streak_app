-- No row for the daily task: it doesn't exist. No tick for the day: false.
SELECT d.name, COALESCE(c.completed, FALSE) AS completed
FROM daily_tasks d
LEFT JOIN daily_task_completions c ON c.daily_task_id = d.id AND c.day = $2
WHERE d.id = $1;
