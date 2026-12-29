"""Undo and redo: what comes back, whose changes, and when it is refused."""
import asyncio

import asyncpg
import pytest

from app import sync
from app.db import DATABASE_URL

D, D2 = "2026-07-15", "2026-07-16"
CLAUDE = {"X-Streak-Client": "claude"}


def new(client, description="task", headers=None, **over):
    body = {"description": description, "notes": "", "due_date": D} | over
    return client.post("/api/tasks", json=body, headers=headers).json()


def put(client, task, headers=None, **over):
    return client.put(f"/api/tasks/{task['id']}", json=task | over, headers=headers).json()


def day(client, d=D):
    return client.get(f"/api/tasks?start={d}&end={d}").json()


def names(client, d=D):
    return [t["description"] for t in day(client, d)]


def undo(client, status=200, headers=None, entry=None):
    r = client.post("/api/undo", headers=headers, params={"entry": entry} if entry else None)
    assert r.status_code == status, r.text
    return r.json()


def redo(client, status=200):
    r = client.post("/api/redo")
    assert r.status_code == status, r.text
    return r.json()


def run_sql(query, *args):
    async def go():
        conn = await asyncpg.connect(DATABASE_URL)
        try:
            return await conn.fetch(query, *args)
        finally:
            await conn.close()
    return asyncio.run(go())


def test_nothing_to_undo_or_redo(client):
    undo(client, 404)
    redo(client, 404)


def test_undo_walks_back_and_redo_walks_forward(client):
    cat = client.get("/api/categories").json()[0]["id"]
    t = new(client, "a", notes="n", category_id=cat)
    states = [day(client)]
    t = put(client, t, description="b", done=True)
    states.append(day(client))
    client.delete(f"/api/tasks/{t['id']}")
    states.append(day(client))

    r = undo(client)
    assert (r["kind"], r["source"], r["name"], r["task"]["id"]) == ("delete", "app", "b", t["id"])
    assert day(client) == states[1]
    undo(client)
    assert day(client) == states[0]
    assert undo(client)["task"] is None
    assert day(client) == []
    undo(client, 404)

    for expected in states:
        redo(client)
        assert day(client) == expected
    redo(client, 404)


def test_a_new_change_discards_redo(client):
    new(client, "a")
    undo(client)
    new(client, "b")
    redo(client, 404)
    assert names(client) == ["b"]


def test_undoing_a_move_restores_its_place(client):
    for n in ("c", "b", "a"):
        new(client, n)
    b = day(client)[1]
    put(client, b, due_date=D2)
    assert names(client, D2) == ["b"]
    undo(client)
    assert names(client) == ["a", "b", "c"]


def test_undo_a_reorder(client):
    for n in ("c", "b", "a"):
        new(client, n)
    ids = [t["id"] for t in day(client)]
    client.put("/api/tasks/reorder", json={"due_date": D, "ids": ids[::-1]})
    assert names(client) == ["c", "b", "a"]
    r = undo(client)
    assert (r["kind"], r["day"], r["task"]) == ("reorder", D, None)
    assert names(client) == ["a", "b", "c"]
    redo(client)
    assert names(client) == ["c", "b", "a"]


def test_undo_a_habit_tick(client):
    h = client.get("/api/daily").json()[0]
    client.put("/api/daily/completions", json={
        "daily_task_id": h["id"], "day": D, "completed": True,
    })
    r = undo(client)
    assert (r["kind"], r["name"], r["day"]) == ("habit", h["name"], D)
    assert not any(
        c["completed"] for c in client.get(f"/api/daily/completions?start={D}&end={D}").json()
    )
    redo(client)
    assert client.get(f"/api/daily/completions?start={D}&end={D}").json()[0]["completed"]


def test_a_save_that_changes_nothing_is_not_a_step(client):
    t = new(client, "a")
    t = put(client, t, description="b")
    put(client, t)
    undo(client)
    assert names(client) == ["a"]


def test_the_app_undoes_claude_but_claude_only_itself(client):
    new(client, "claude's", headers=CLAUDE)
    new(client, "mine")
    assert undo(client, headers=CLAUDE)["name"] == "claude's"
    assert names(client) == ["mine"]
    undo(client, 404, headers=CLAUDE)

    new(client, "claude's 2", headers=CLAUDE)
    assert undo(client)["source"] == "claude"
    assert names(client) == ["mine"]


def test_claude_cannot_undo_over_a_later_edit(client):
    t = new(client, "a")
    t = put(client, t, headers=CLAUDE, description="claude")
    put(client, t, description="mine")
    undo(client, 409, headers=CLAUDE)
    assert names(client) == ["mine"]
    # Refusing cost the user nothing: both steps are still there.
    undo(client)
    undo(client)
    assert names(client) == ["a"]


def test_an_unrelated_later_edit_survives(client):
    t = new(client, "a")
    t = put(client, t, headers=CLAUDE, done=True)
    put(client, t, notes="mine")
    undo(client, headers=CLAUDE)
    (row,) = day(client)
    assert (row["done"], row["notes"]) == (False, "mine")


def test_the_app_steps_over_what_cannot_be_undone(client):
    new(client, "older")
    t = new(client, "a")
    put(client, t, description="b")
    run_sql("UPDATE tasks SET description = 'synced' WHERE id = $1", t["id"])
    undo(client, 409)  # the edit
    undo(client, 409)  # the create: no longer the task that was created
    undo(client)
    assert names(client) == ["synced"]


def test_undo_one_entry_by_id(client):
    t = new(client, "gone")
    entry = client.delete(f"/api/tasks/{t['id']}").json()["change"]
    new(client, "later")
    assert undo(client, entry=entry)["name"] == "gone"
    assert sorted(names(client)) == ["gone", "later"]
    undo(client, 404, entry=entry)


def test_deleting_a_missing_task_is_not_a_step(client):
    assert client.delete("/api/tasks/999999").json() == {"ok": True, "change": None}
    undo(client, 404)


def test_restoring_a_task_whose_category_is_gone(client):
    cat = client.post("/api/categories", json={"name": "Temp"}).json()["id"]
    t = new(client, "a", category_id=cat)
    client.delete(f"/api/tasks/{t['id']}")
    client.delete(f"/api/categories/{cat}")
    undo(client)
    assert day(client)[0]["category_id"] is None


def test_changes_older_than_a_day_are_out_of_reach(client):
    new(client, "a")
    run_sql("UPDATE change_history SET created_at = now() - interval '25 hours'")
    undo(client, 404)
    assert names(client) == ["a"]


def test_a_restored_task_syncs_without_a_conflict(client, monkeypatch):
    monkeypatch.setattr(sync, "SYNC_TOKEN", "t")
    t = new(client, "a")
    client.delete(f"/api/tasks/{t['id']}")
    export = lambda: client.get("/api/sync/peer/export", headers={"X-Sync-Token": "t"}).json()
    peer = export()  # another node has the tombstone by now
    undo(client)
    # That node sends the tombstone back, as the push after a pull does.
    r = client.post(
        "/api/sync/peer/import", json=peer | {"since": "2000-01-01T00:00:00+00:00"},
        headers={"X-Sync-Token": "t"},
    )
    assert r.status_code == 200 and r.json()["conflicts"] == 0
    assert names(client) == ["a"]
    dead = {d["uid"] for d in export()["deletions"]}
    assert dead and dead.isdisjoint(x["uid"] for x in export()["tables"]["tasks"])


@pytest.mark.parametrize("taps", [5])
def test_quick_undos_take_one_step_each(client, taps):
    """Several requests at once must not all undo the same entry."""
    from concurrent.futures import ThreadPoolExecutor

    for i in range(taps + 2):
        new(client, str(i))
    with ThreadPoolExecutor(taps) as pool:
        ids = list(pool.map(lambda _: undo(client)["id"], range(taps)))
    assert len(set(ids)) == taps
    assert names(client) == ["1", "0"]
