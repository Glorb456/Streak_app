"""Client for the two Streak APIs: reads, plus one write.

Everything this server knows comes through `_get`. The only thing it can change
goes through `create_task`, which can add a task and nothing else. There is
deliberately no general "send" helper, so no tool can edit or delete what is
already there. Going through the APIs rather than straight to Postgres also
means there is no database password here and no second copy of the streak rules
or the notebook's path checks.
"""
import asyncio
import datetime as dt
import os

import httpx2
from mcp.server.mcpserver.exceptions import ToolError

TASKS_URL = os.environ.get("TASKS_INTERNAL_URL", "http://backend:8000")
NOTES_URL = os.environ.get("NOTES_INTERNAL_URL", "http://notes-backend:8000")

# A search opens every page in the notebook; this many at a time.
PAGE_READS = 8


async def _get(url: str, params: dict | None = None, missing: str = "not found"):
    """GET one endpoint. Failures become messages the model can act on."""
    try:
        async with httpx2.AsyncClient(timeout=15) as http:
            r = await http.get(url, params=params)
    except httpx2.HTTPError as e:
        raise ToolError(f"Streak is not answering right now ({type(e).__name__}).")
    if r.status_code == 404:
        raise ToolError(missing)
    if r.status_code != 200:
        raise ToolError(f"Streak answered with an error (HTTP {r.status_code}).")
    return r.json()


async def tasks(start: dt.date, end: dt.date) -> list[dict]:
    return await _get(
        f"{TASKS_URL}/api/tasks", {"start": start.isoformat(), "end": end.isoformat()}
    )


async def create_task(
    day: dt.date, description: str, notes: str, category_id: int | None
) -> dict:
    """The only write. Never retried: a repeated POST would add a second task."""
    body = {
        "description": description, "notes": notes,
        "category_id": category_id, "due_date": day.isoformat(),
    }
    try:
        async with httpx2.AsyncClient(timeout=15) as http:
            r = await http.post(f"{TASKS_URL}/api/tasks", json=body)
    except httpx2.HTTPError as e:
        # A timeout can land after the row was committed.
        raise ToolError(
            f"Streak did not confirm the task ({type(e).__name__}). It may still "
            "have been added: check with list_tasks before trying again."
        )
    if r.status_code != 200:
        raise ToolError(f"Streak did not add the task (HTTP {r.status_code}).")
    return r.json()


async def categories() -> dict[int, str]:
    rows = await _get(f"{TASKS_URL}/api/categories")
    return {c["id"]: c["name"] for c in rows}


async def habits() -> list[dict]:
    return await _get(f"{TASKS_URL}/api/daily")


async def completions(start: dt.date, end: dt.date) -> set[tuple[int, str]]:
    """(daily task id, ISO day) for every habit ticked off in the range."""
    rows = await _get(
        f"{TASKS_URL}/api/daily/completions",
        {"start": start.isoformat(), "end": end.isoformat()},
    )
    return {(c["daily_task_id"], c["day"]) for c in rows if c["completed"]}


async def streak(today: dt.date) -> int:
    r = await _get(f"{TASKS_URL}/api/daily/streak", {"today": today.isoformat()})
    return r["streak"]


async def notebook() -> list[dict]:
    return await _get(f"{NOTES_URL}/api/notes/tree")


async def page(page_id: str) -> dict:
    # Ids are base64url, so anything else is refused here rather than being
    # spliced into a path where "../" would reach a different endpoint.
    if not page_id or not all(c.isascii() and (c.isalnum() or c in "-_=") for c in page_id):
        raise ToolError("That is not a page id. Use an id from list_notes or search.")
    return await _get(
        f"{NOTES_URL}/api/notes/pages/{page_id}",
        missing="No such page. Renaming a page changes its id, so call list_notes again.",
    )


async def pages(page_ids: list[str]) -> list[dict | None]:
    """Several pages at once; None for one that vanished since the listing."""
    gate = asyncio.Semaphore(PAGE_READS)

    async def one(page_id: str) -> dict | None:
        async with gate:
            try:
                return await page(page_id)
            except ToolError:
                return None

    return await asyncio.gather(*(one(p) for p in page_ids))
