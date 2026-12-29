"""Undo and redo for tasks and daily-task ticks.

The routes that change those record what they replaced (`record`), and `step`
takes the newest entry back, or puts it on again. It is one history for the
whole node: the app undoes the latest change whoever made it, Claude only its
own (the `source` filter).

An undo never overwrites something newer. If the fields it would put back have
changed since (a sync import, or the user editing what Claude is undoing), it
is refused as `Stale`.
"""
import contextlib
import datetime as dt
import json

from fastapi import Header

from . import db

TASK_FIELDS = ("description", "notes", "category_id", "due_date", "done", "position")


class Stale(Exception):
    """The row no longer is what this entry left behind."""


def source(x_streak_client: str = Header("app")) -> str:
    """Who is asking. The MCP server names itself; anything else is the app."""
    return "claude" if x_streak_client == "claude" else "app"


@contextlib.asynccontextmanager
async def transaction():
    """A connection on which a change and its history entry commit together."""
    async with db.pool().acquire() as conn:
        async with conn.transaction():
            await conn.execute(db.sql("history_lock"))
            yield conn


def _plain(row) -> dict:
    return {
        k: v.isoformat() if isinstance(v, (dt.date, dt.datetime)) else v
        for k, v in row.items()
    }


async def snapshot(conn, ids: list[int]) -> dict[int, dict]:
    """Tasks as they stand, by id. An id that doesn't exist is left out."""
    rows = await conn.fetch(db.sql("tasks_get"), ids)
    return {r["id"]: _plain(r) for r in rows}


async def record(conn, source: str, kind: str, changes: list[dict]) -> int | None:
    """Remember a change. One that changed nothing is not worth a Ctrl+Z: the
    task popup saves on every blur and again on close."""
    changes = [c for c in changes if c["before"] != c["after"]]
    if not changes:
        return None
    await conn.execute(db.sql("history_prune"))
    return await conn.fetchval(
        db.sql("history_insert"), source, kind, json.dumps(changes)
    )


async def record_tasks(
    conn, source: str, kind: str, before: dict[int, dict], ids: list[int]
) -> int | None:
    after = await snapshot(conn, ids)
    return await record(conn, source, kind, [
        {"id": i, "before": before.get(i), "after": after.get(i)} for i in ids
    ])


async def step(conn, undo: bool, source: str | None, entry: int | None) -> dict | None:
    """Undo or redo one entry; None if there is none. Raises Stale."""
    row = await conn.fetchrow(
        db.sql("history_next_undo" if undo else "history_next_redo"), source, entry
    )
    if row is None:
        return None
    old, new = ("after", "before") if undo else ("before", "after")
    out = {"id": row["id"], "kind": row["kind"], "source": row["source"],
           "name": "", "day": None, "task": None}
    try:
        for c in json.loads(row["changes"]):
            if row["kind"] == "habit":
                out["name"] = await _apply_habit(conn, c, c[old], c[new])
                out["day"] = c["day"]
            else:
                await _apply_task(conn, row["kind"], c["id"], c[old], c[new])
                shown = c["after"] or c["before"]
                out["day"] = shown["due_date"]
                if row["kind"] != "reorder":
                    out["name"] = shown["description"]
                    out["task"] = (await snapshot(conn, [c["id"]])).get(c["id"])
    except Stale as e:
        e.entry = row["id"]
        raise
    await conn.execute(db.sql("history_mark"), row["id"], undo)
    return out


async def _apply_habit(conn, change: dict, old: bool, new: bool) -> str:
    day = dt.date.fromisoformat(change["day"])
    now = await conn.fetchrow(db.sql("daily_completions_get"), change["id"], day)
    if now is None or now["completed"] != old:
        raise Stale
    await conn.execute(db.sql("daily_completions_set"), change["id"], day, new)
    return now["name"]


async def _apply_task(conn, kind: str, task_id: int, old: dict | None, new: dict | None) -> None:
    now = (await snapshot(conn, [task_id])).get(task_id)

    if kind == "reorder":
        # A task that has since left the day has no place in its order.
        if now is None or now["due_date"] != new["due_date"]:
            return
    elif (now is None) != (old is None):
        raise Stale
    elif now is not None:
        # Position is left out: later drags and inserts shift it, and that is
        # no reason to refuse.
        touched = [f for f in TASK_FIELDS if new is None or old[f] != new[f]]
        if any(now[f] != old[f] for f in touched if f != "position"):
            raise Stale

    if new is None:
        await conn.execute(db.sql("tasks_delete"), task_id)
    elif now is None:
        await conn.execute(
            db.sql("tasks_restore"), task_id, new["description"], new["notes"],
            new["category_id"], new["project_id"], dt.date.fromisoformat(new["due_date"]),
            new["done"], new["position"], dt.datetime.fromisoformat(new["created_at"]),
        )
    else:
        # Only what the change touched, so an unrelated later edit survives.
        row = now | {f: new[f] for f in TASK_FIELDS if old[f] != new[f]}
        await conn.execute(
            db.sql("tasks_revert"), task_id, row["description"], row["notes"],
            row["category_id"], dt.date.fromisoformat(row["due_date"]),
            row["done"], row["position"],
        )
