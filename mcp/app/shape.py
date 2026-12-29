"""Pure functions that turn API rows into what a model should read.

Names instead of ids (except a task's own, which the write tools take), weekday names instead of a bitmask, and empty fields left
out: every key returned here costs the reader tokens.
"""
import datetime as dt

DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")


def task(row: dict, categories: dict[int, str]) -> dict:
    out = {
        "id": row["id"], "date": row["due_date"],
        "task": row["description"], "done": row["done"],
    }
    if row["category_id"] in categories:
        out["category"] = categories[row["category_id"]]
    if row["notes"].strip():
        out["notes"] = row["notes"]
    return out


def scheduled(habit: dict, day: dt.date) -> bool:
    # Bit 0 is Monday, matching date.weekday(); see 001_schema.sql.
    return bool(habit["days_mask"] & (1 << day.weekday()))


def schedule(habit: dict) -> str | list[str]:
    days = [name for bit, name in enumerate(DAYS) if habit["days_mask"] & (1 << bit)]
    if len(days) == 7:
        return "every day"
    return days or "paused"


def habits_on(habits: list[dict], done: set[tuple[int, str]], day: dt.date) -> list[dict]:
    """The habits due on one day, and whether each was ticked off."""
    return [
        {"habit": h["name"], "done": (h["id"], day.isoformat()) in done}
        for h in habits
        if scheduled(h, day)
    ]


def habit_history(
    habit: dict, done: set[tuple[int, str]], start: dt.date, today: dt.date
) -> dict:
    """Due / done / missed over start..today. Today is never counted as missed."""
    due = completed = 0
    missed = []
    day = start
    while day <= today:
        if scheduled(habit, day):
            ticked = (habit["id"], day.isoformat()) in done
            if ticked or day < today:
                due += 1
            if ticked:
                completed += 1
            elif day < today:
                missed.append(day.isoformat())
        day += dt.timedelta(days=1)
    return {
        "habit": habit["name"],
        "schedule": schedule(habit),
        "days_due": due,
        "days_done": completed,
        "missed": missed,
    }


def excerpt(text: str, query: str, around: int = 120) -> str | None:
    """The text surrounding the first match, on one line; None if no match."""
    at = text.casefold().find(query.casefold())
    if at < 0:
        return None
    start, end = max(0, at - around), min(len(text), at + len(query) + around)
    return (
        ("…" if start else "")
        + " ".join(text[start:end].split())
        + ("…" if end < len(text) else "")
    )
