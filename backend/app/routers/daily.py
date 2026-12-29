import datetime as dt

from fastapi import APIRouter, Depends, HTTPException

from .. import db, history
from ..schemas import DailyCompletion, DailyTask, DailyTaskIn

router = APIRouter(tags=["daily"])

# How far back the streak walk looks, and therefore how far back a newly
# created daily task is backfilled. A streak longer than this cannot be
# counted in the first place, so there is nothing further back to protect.
STREAK_WINDOW_DAYS = 400


@router.get("/daily", response_model=list[DailyTask])
async def list_daily_tasks():
    rows = await db.pool().fetch(db.sql("daily_tasks_list"))
    return [dict(r) for r in rows]


# Declared before the /daily/{daily_id} routes so "completions" is not
# captured as a path parameter.
@router.get("/daily/completions", response_model=list[DailyCompletion])
async def list_completions(start: dt.date, end: dt.date):
    rows = await db.pool().fetch(db.sql("daily_completions_range"), start, end)
    return [dict(r) for r in rows]


@router.put("/daily/completions", response_model=DailyCompletion)
async def set_completion(body: DailyCompletion, source: str = Depends(history.source)):
    async with history.transaction() as conn:
        was = await conn.fetchrow(
            db.sql("daily_completions_get"), body.daily_task_id, body.day
        )
        if was is None:
            raise HTTPException(404, "daily task not found")
        row = await conn.fetchrow(
            db.sql("daily_completions_set"), body.daily_task_id, body.day, body.completed
        )
        await history.record(conn, source, "habit", [{
            "id": body.daily_task_id, "day": body.day.isoformat(),
            "before": was["completed"], "after": body.completed,
        }])
    return dict(row)


def _required_on(day: dt.date, masks: list[int]) -> int:
    """How many active daily tasks are scheduled on the given day."""
    bit = 1 << day.weekday()  # weekday(): Monday == 0, matching days_mask
    return sum(1 for m in masks if m & bit)


# Current streak: consecutive days on which every daily task scheduled for that
# day was completed. Today only counts once it's fully done — an unfinished
# today doesn't break yesterday's streak. The client sends its local date so
# the server timezone is irrelevant.
@router.get("/daily/streak")
async def get_streak(today: dt.date):
    rows = await db.pool().fetch(db.sql("daily_tasks_list"))
    masks = [r["days_mask"] for r in rows]
    # No active tasks, or every one parked at mask 0: nothing is ever required,
    # so there is no streak. This is also what keeps the walk below finite —
    # with the vacuous rule in satisfied(), an all-zero mask set would make
    # every day satisfied and run the loop until date underflow.
    if not any(masks):
        return {"streak": 0}

    start = today - dt.timedelta(days=STREAK_WINDOW_DAYS)
    counts = await db.pool().fetch(db.sql("daily_streak_counts"), start, today)
    done = {r["day"]: r["done"] for r in counts}

    def satisfied(day: dt.date) -> bool:
        required = _required_on(day, masks)
        # A day with nothing scheduled carries the streak through rather than
        # breaking it. Return False here for the opposite rule.
        if not required:
            return True
        return done.get(day, 0) >= required

    day = today
    if not satisfied(day):
        day -= dt.timedelta(days=1)
    streak = 0
    while day >= start and satisfied(day):
        streak += 1
        day -= dt.timedelta(days=1)
    return {"streak": streak}


# A new daily task is checked off on every scheduled day *before* the day it
# was created, so adding a habit never costs an existing streak — the streak
# walk judges past days against the schedules as they stand now, and an
# unbackfilled new task would read as missed on every one of them. Today is
# deliberately left untouched: you still have to actually do it today.
#
# `today` is the client's local date, for the same reason /daily/streak takes
# one — the server timezone must not decide which day a client is on. It stays
# optional so a client that predates this still creates tasks, just against the
# server's date.
@router.post("/daily", response_model=DailyTask)
async def create_daily_task(body: DailyTaskIn, today: dt.date | None = None):
    today = today or dt.date.today()
    # One transaction: a task that exists without its backfill is exactly the
    # broken streak this is here to prevent.
    async with db.pool().acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow(
                db.sql("daily_tasks_create"), body.name, body.color, body.days_mask
            )
            await conn.execute(
                db.sql("daily_completions_backfill"),
                row["id"],
                today - dt.timedelta(days=STREAK_WINDOW_DAYS),
                today - dt.timedelta(days=1),
            )
    return dict(row)


@router.put("/daily/{daily_id}", response_model=DailyTask)
async def update_daily_task(daily_id: int, body: DailyTaskIn):
    row = await db.pool().fetchrow(
        db.sql("daily_tasks_update"),
        daily_id,
        body.name,
        body.color,
        body.active,
        body.days_mask,
    )
    if row is None:
        raise HTTPException(404, "daily task not found")
    return dict(row)


@router.delete("/daily/{daily_id}")
async def delete_daily_task(daily_id: int):
    await db.pool().execute(db.sql("daily_tasks_delete"), daily_id)
    return {"ok": True}
