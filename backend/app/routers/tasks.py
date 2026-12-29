import datetime as dt

import asyncpg
from fastapi import APIRouter, Depends, HTTPException

from .. import db, history
from ..schemas import Task, TaskCreate, TaskReorder, TaskUpdate

router = APIRouter(tags=["tasks"])


@router.get("/tasks", response_model=list[Task])
async def list_tasks(start: dt.date, end: dt.date):
    rows = await db.pool().fetch(db.sql("tasks_list_range"), start, end)
    return [dict(r) for r in rows]


@router.post("/tasks", response_model=Task)
async def create_task(body: TaskCreate, source: str = Depends(history.source)):
    try:
        async with history.transaction() as conn:
            row = await conn.fetchrow(
                db.sql("tasks_create"),
                body.description,
                body.notes,
                body.category_id,
                body.due_date,
            )
            await history.record_tasks(conn, source, "create", {}, [row["id"]])
    except asyncpg.ForeignKeyViolationError:
        raise HTTPException(400, "category not found")
    return dict(row)


# Declared before /tasks/{task_id}: routes are matched in definition order and
# {task_id} is an int, so the other order would match "reorder" against it first
# and answer this endpoint with a 422 instead.
@router.put("/tasks/reorder", response_model=list[Task])
async def reorder_tasks(body: TaskReorder, source: str = Depends(history.source)):
    """Rewrite one day's ordering, then hand back that day as it now stands.

    Ids for other days are ignored by the query rather than rejected, so this
    stays idempotent and a client whose list is one poll out of date cannot
    corrupt a day it wasn't looking at.
    """
    async with history.transaction() as conn:
        before = await history.snapshot(conn, body.ids)
        await conn.execute(db.sql("tasks_reorder"), body.due_date, body.ids)
        await history.record_tasks(conn, source, "reorder", before, list(before))
    rows = await db.pool().fetch(
        db.sql("tasks_list_range"), body.due_date, body.due_date
    )
    return [dict(r) for r in rows]


@router.put("/tasks/{task_id}", response_model=Task)
async def update_task(
    task_id: int, body: TaskUpdate, source: str = Depends(history.source)
):
    async with history.transaction() as conn:
        before = await history.snapshot(conn, [task_id])
        row = await conn.fetchrow(
            db.sql("tasks_update"),
            task_id,
            body.description,
            body.notes,
            body.category_id,
            body.due_date,
            body.done,
        )
        if row is None:
            raise HTTPException(404, "task not found")
        await history.record_tasks(conn, source, "update", before, [task_id])
    return dict(row)


@router.delete("/tasks/{task_id}")
async def delete_task(task_id: int, source: str = Depends(history.source)):
    async with history.transaction() as conn:
        before = await history.snapshot(conn, [task_id])
        await conn.execute(db.sql("tasks_delete"), task_id)
        change = await history.record_tasks(conn, source, "delete", before, [task_id])
    # `change` is what POST /undo?entry= takes; null if there was no such task.
    return {"ok": True, "change": change}
