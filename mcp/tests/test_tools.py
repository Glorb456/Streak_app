"""The tools, against real data in the real backends."""
import asyncio
import datetime as dt

import httpx2
import pytest
from mcp.server.mcpserver.exceptions import ToolError

from app import streak
from app.server import MAX_HITS, MAX_TASKS, PAGE_CHARS, today
from conftest import NOTES, TASKS

DAY = dt.timedelta(days=1)


def add_task(api, description, day, done=False, notes="", category_id=None):
    body = {
        "description": description, "notes": notes,
        "category_id": category_id, "due_date": day.isoformat(),
    }
    row = api.post(f"{TASKS}/tasks", json=body).json()
    if done:
        api.put(f"{TASKS}/tasks/{row['id']}", json=body | {"done": True})
    return row


def add_habit(api, name, mask=127, created=None):
    return api.post(
        f"{TASKS}/daily", json={"name": name, "days_mask": mask},
        params={"today": (created or today()).isoformat()},
    ).json()


def tick(api, habit, day, completed=True):
    api.put(f"{TASKS}/daily/completions", json={
        "daily_task_id": habit["id"], "day": day.isoformat(), "completed": completed,
    })


def add_page(api, section, title, content=None, kind="markdown"):
    s = api.post(f"{NOTES}/sections", json={"name": section}).json()
    p = api.post(f"{NOTES}/pages", json={
        "section_id": s["id"], "title": title, "kind": kind,
    }).json()
    if content is not None:
        p = api.put(f"{NOTES}/pages/{p['id']}", json={"content": content}).json()
    return p


def names(tasks):
    return [t["task"] for t in tasks]


# ---------------------------------------------------------------- overview

def test_overview_sorts_tasks_by_when_they_matter(api, call):
    now = today()
    add_task(api, "late", now - 40 * DAY)
    add_task(api, "late but done", now - DAY, done=True)
    add_task(api, "today open", now)
    add_task(api, "today done", now, done=True)
    add_task(api, "soon", now + 7 * DAY)
    add_task(api, "far off", now + 8 * DAY)

    o = call("get_overview")
    assert o["today"].startswith(now.isoformat())
    assert names(o["overdue"]) == ["late"]
    assert sorted(names(o["tasks_today"])) == ["today done", "today open"]
    assert names(o["next_7_days"]) == ["soon"]


def test_overview_habits_and_streak(api, call):
    now = today()
    stretch = add_habit(api, "Stretch")
    add_habit(api, "Read")
    add_habit(api, "Not today", mask=127 & ~(1 << now.weekday()))
    tick(api, stretch, now)

    o = call("get_overview")
    assert o["habits_today"] == [
        {"habit": "Stretch", "done": True}, {"habit": "Read", "done": False},
    ]
    # The number itself is the task API's business; this only must match it.
    expected = api.get(f"{TASKS}/daily/streak", params={"today": now.isoformat()}).json()
    assert o["streak_days"] == expected["streak"] > 0


def test_overview_says_when_overdue_is_cut(api, call):
    for i in range(MAX_HITS + 2):
        add_task(api, f"old {i}", today() - (i + 1) * DAY)
    o = call("get_overview")
    assert len(o["overdue"]) == MAX_HITS
    assert o["overdue_total"] == MAX_HITS + 2
    assert o["overdue"][0]["task"] == "old 0"  # the most recent one is kept


def test_overview_of_an_empty_app(call):
    o = call("get_overview")
    assert (o["streak_days"], o["tasks_today"], o["overdue"]) == (0, [], [])


# ------------------------------------------------------------------- tasks

def test_list_tasks_range_status_and_category(api, call):
    d = dt.date(2026, 3, 2)
    cat = api.post(f"{TASKS}/categories", json={"name": "Physics"}).json()
    try:
        lab = add_task(api, "lab", d, category_id=cat["id"], notes="- [ ] goggles")
        add_task(api, "essay", d, done=True)
        add_task(api, "outside", d + 2 * DAY)

        both = call("list_tasks", start="2026-03-02", end="2026-03-03")
        assert both["total"] == 2 and "truncated" not in both
        only_open = call("list_tasks", start="2026-03-02", end="2026-03-03", status="open")
        assert only_open["tasks"] == [{
            "id": lab["id"], "date": "2026-03-02", "task": "lab", "done": False,
            "category": "Physics", "notes": "- [ ] goggles",
        }]
        done = call("list_tasks", start="2026-03-02", end="2026-03-03", status="done")
        assert names(done["tasks"]) == ["essay"]
        physics = call("list_tasks", start="2026-03-01", end="2026-03-31", category="physics")
        assert names(physics["tasks"]) == ["lab"]
    finally:
        api.delete(f"{TASKS}/categories/{cat['id']}")


def test_list_tasks_explains_bad_arguments(call_error):
    assert "before" in call_error("list_tasks", start="2026-03-02", end="2026-03-01")
    assert "No such category" in call_error(
        "list_tasks", start="2026-03-01", end="2026-03-02", category="nope"
    )


def test_list_tasks_says_when_it_is_cut(api, call):
    d = dt.date(2026, 4, 1)
    for i in range(MAX_TASKS + 1):
        add_task(api, f"t{i}", d)
    r = call("list_tasks", start="2026-04-01", end="2026-04-01")
    assert (r["total"], len(r["tasks"])) == (MAX_TASKS + 1, MAX_TASKS)
    assert "truncated" in r


# ------------------------------------------------------------- create_task

def on_day(api, day):
    return api.get(f"{TASKS}/tasks", params={"start": day, "end": day}).json()


def test_create_task_saves_every_field(api, call):
    cat = api.post(f"{TASKS}/categories", json={"name": "Physics"}).json()
    try:
        add_task(api, "already there", dt.date(2026, 3, 2))
        r = call(
            "create_task", task="  Finish\n lab ", date="2026-03-02",
            notes="- [ ] graphs\n- [ ] error bars\n", category="physics",
        )
        rows = on_day(api, "2026-03-02")
        assert r == {"created": {
            "id": rows[0]["id"], "date": "2026-03-02", "task": "Finish lab", "done": False,
            "category": "Physics", "notes": "- [ ] graphs\n- [ ] error bars",
        }}
        assert [t["description"] for t in rows] == ["Finish lab", "already there"]
        assert rows[0]["category_id"] == cat["id"]
        assert rows[0]["notes"] == "- [ ] graphs\n- [ ] error bars"
    finally:
        api.delete(f"{TASKS}/categories/{cat['id']}")


def test_create_task_defaults_to_today(api, call):
    r = call("create_task", task="Buy milk")
    (row,) = on_day(api, today().isoformat())
    assert r == {"created": {
        "id": row["id"], "date": today().isoformat(), "task": "Buy milk", "done": False,
    }}
    assert names(call("get_overview")["tasks_today"]) == ["Buy milk"]


def test_create_task_adds_nothing_when_refused(api, call_error):
    assert "No such category" in call_error(
        "create_task", task="x", date="2026-03-02", category="nope"
    )
    assert "some text" in call_error("create_task", task=" \n ", date="2026-03-02")
    call_error("create_task", task="x" * 501, date="2026-03-02")
    call_error("create_task", task="x", date="next tuesday")
    assert api.get(
        f"{TASKS}/tasks", params={"start": "1970-01-01", "end": "9999-12-31"}
    ).json() == []


def test_unconfirmed_write_says_to_check_first(monkeypatch):
    async def lost(*args, **kwargs):
        raise httpx2.ReadTimeout("no answer")

    monkeypatch.setattr(httpx2.AsyncClient, "request", lost)
    with pytest.raises(ToolError, match="may still have been made"):
        asyncio.run(streak.create_task(today(), "x", "", None))


# ------------------------------------------------- update_task, delete_task

def test_update_task_changes_only_what_was_asked(api, call):
    cat = api.post(f"{TASKS}/categories", json={"name": "Physics"}).json()
    try:
        row = add_task(api, "lab", dt.date(2026, 3, 2), notes="- [ ] a", category_id=cat["id"])
        add_task(api, "other", dt.date(2026, 3, 2))
        was = {
            "id": row["id"], "date": "2026-03-02", "task": "lab", "done": False,
            "category": "Physics", "notes": "- [ ] a",
        }
        # The id Claude is given by a read is the one a write takes.
        (hit,) = call("search", query="lab")["tasks"]
        assert hit == was

        r = call("update_task", task_id=hit["id"], done=True)
        assert r == {"before": was, "after": was | {"done": True}}
        r = call("update_task", task_id=hit["id"], date="2026-03-05", task="lab 2")
        now = was | {"done": True, "date": "2026-03-05", "task": "lab 2"}
        assert r["after"] == now
        assert call("list_tasks", start="2026-03-05", end="2026-03-05")["tasks"] == [now]
        assert names(call("list_tasks", start="2026-03-02", end="2026-03-02")["tasks"]) == ["other"]
    finally:
        api.delete(f"{TASKS}/categories/{cat['id']}")


def test_update_task_can_reopen_and_clear(api, call):
    cat = api.post(f"{TASKS}/categories", json={"name": "Physics"}).json()
    try:
        d = dt.date(2026, 3, 2)
        row = add_task(api, "lab", d, done=True, notes="n", category_id=cat["id"])
        call("update_task", task_id=row["id"], done=False, notes="", category="")
        (saved,) = on_day(api, "2026-03-02")
        assert (saved["done"], saved["notes"], saved["category_id"]) == (False, "", None)
        call("update_task", task_id=row["id"], category="physics")
        assert on_day(api, "2026-03-02")[0]["category_id"] == cat["id"]
    finally:
        api.delete(f"{TASKS}/categories/{cat['id']}")


def test_refused_update_changes_nothing(api, call_error):
    row = add_task(api, "lab", dt.date(2026, 3, 2))
    before = on_day(api, "2026-03-02")
    assert "Say what to change" in call_error("update_task", task_id=row["id"])
    assert "some text" in call_error("update_task", task_id=row["id"], task=" ")
    assert "No such category" in call_error(
        "update_task", task_id=row["id"], done=True, category="nope"
    )
    assert on_day(api, "2026-03-02") == before


def test_delete_task_removes_only_that_one(api, call):
    row = add_task(api, "gone", dt.date(2026, 3, 2), notes="n")
    add_task(api, "stays", dt.date(2026, 3, 2))
    assert call("delete_task", task_id=row["id"]) == {"deleted": {
        "id": row["id"], "date": "2026-03-02", "task": "gone", "done": False, "notes": "n",
    }}
    assert [t["description"] for t in on_day(api, "2026-03-02")] == ["stays"]


def test_unknown_task_id_is_an_error(api, call_error):
    row = add_task(api, "gone", dt.date(2026, 3, 2))
    api.delete(f"{TASKS}/tasks/{row['id']}")
    assert "No task with that id" in call_error("update_task", task_id=row["id"], done=True)
    # The API itself answers ok here; Claude should hear that nothing happened.
    assert "No task with that id" in call_error("delete_task", task_id=row["id"])


# -------------------------------------------------------------------- undo

def test_undo_takes_back_claudes_changes_one_by_one(api, call):
    made = call("create_task", task="lab", date="2026-03-02")["created"]
    changed = call("update_task", task_id=made["id"], notes="n", done=True)["after"]
    call("delete_task", task_id=made["id"])

    assert call("undo") == {"undone": "delete", "task": "lab", "now": changed}
    assert call("undo") == {"undone": "update", "task": "lab", "now": made}
    assert call("undo") == {"undone": "create", "task": "lab", "now": "removed"}
    assert on_day(api, "2026-03-02") == []


def test_undo_leaves_the_users_changes_alone(api, call, call_error):
    made = call("create_task", task="lab", date="2026-03-02")["created"]
    add_task(api, "mine", dt.date(2026, 3, 2))
    assert call("undo")["task"] == "lab"
    assert names(call("list_tasks", start="2026-03-02", end="2026-03-02")["tasks"]) == ["mine"]

    made = call("create_task", task="lab", date="2026-03-02")["created"]
    row = next(t for t in on_day(api, "2026-03-02") if t["id"] == made["id"])
    api.put(f"{TASKS}/tasks/{made['id']}", json=row | {"notes": "mine too"})
    assert "changed again since" in call_error("undo")
    assert len(on_day(api, "2026-03-02")) == 2


def test_the_user_can_undo_what_claude_did(api, call):
    made = call("create_task", task="lab", date="2026-03-02")["created"]
    call("delete_task", task_id=made["id"])
    r = api.post(f"{TASKS}/undo").json()
    assert (r["source"], r["kind"]) == ("claude", "delete")
    assert [t["id"] for t in on_day(api, "2026-03-02")] == [made["id"]]


# ------------------------------------------------------------------ habits

def test_habit_history_counts_only_scheduled_days(api, call):
    now = today()
    yesterday = now - DAY
    every = add_habit(api, "Every day")
    add_habit(api, "Once a week", mask=1 << yesterday.weekday())
    add_habit(api, "Parked", mask=0)
    tick(api, every, yesterday, completed=False)

    r = call("get_habits", days=7)
    by_name = {h["habit"]: h for h in r["habits"]}
    # Six past days are due. Today isn't done yet, which is not a miss.
    assert by_name["Every day"] == {
        "habit": "Every day", "schedule": "every day",
        "days_due": 6, "days_done": 5, "missed": [yesterday.isoformat()],
    }
    assert by_name["Once a week"]["schedule"] == [f"{yesterday:%a}"]
    assert (by_name["Once a week"]["days_due"], by_name["Once a week"]["days_done"]) == (1, 1)
    assert by_name["Parked"]["schedule"] == "paused"
    assert by_name["Parked"]["days_due"] == 0


# ------------------------------------------------------------------- notes

def test_notes_list_then_read(api, call):
    add_page(api, "School", "Reading list", "# Books\n\nSome é text")
    sections = {s["section"]: s["pages"] for s in call("list_notes")["sections"]}
    (page,) = sections["School"]
    assert page["title"] == "Reading list" and "Books" in page["preview"]
    assert call("read_note", page_id=page["id"]) == {
        "title": "Reading list", "content": "# Books\n\nSome é text",
    }


def test_long_page_is_read_in_parts(api, call):
    text = "".join(chr(97 + i % 26) for i in range(PAGE_CHARS + 10))
    p = add_page(api, "Long", "Long page", text)
    first = call("read_note", page_id=p["id"])
    assert first["total_chars"] == len(text)
    rest = call("read_note", page_id=p["id"], offset=first["next_offset"])
    assert "next_offset" not in rest
    assert first["content"] + rest["content"] == text


def test_drawing_is_listed_but_has_no_text(api, call):
    p = add_page(api, "Art", "Sketch", kind="drawing")
    sections = {s["section"]: s["pages"] for s in call("list_notes")["sections"]}
    assert sections["Art"][0]["kind"] == "drawing"
    r = call("read_note", page_id=p["id"])
    assert "content" not in r and "drawn" in r["note"]


def test_read_note_rejects_ids_it_did_not_hand_out(call_error):
    for bad in ("../tree", "a/../../tree", "x?y=1", "%2e%2e", ""):
        assert "not a page id" in call_error("read_note", page_id=bad)
    assert "No such page" in call_error("read_note", page_id="bm9wZS5tZA")


# ------------------------------------------------------------------ search

def test_search_covers_tasks_and_page_bodies(api, call):
    add_task(api, "Buy a KAYAK", dt.date(2031, 1, 1))
    add_task(api, "Trip", dt.date(2020, 1, 1), notes="rent the kayak")
    add_task(api, "Unrelated", today())
    add_page(api, "Plans", "Summer", "x" * 500 + " a kayak somewhere " + "y" * 500)
    add_page(api, "Ideas", "Kayak names")
    add_page(api, "Other", "Nothing here", "text")

    r = call("search", query="kayak")
    assert names(r["tasks"]) == ["Buy a KAYAK", "Trip"]  # latest date first
    hits = {n["title"]: n for n in r["notes"]}
    assert set(hits) == {"Summer", "Kayak names"}
    assert "a kayak somewhere" in hits["Summer"]["excerpt"]
    assert len(hits["Summer"]["excerpt"]) < 300
    assert hits["Summer"]["section"] == "Plans"
    assert "truncated" not in r


def test_search_says_when_it_is_cut(api, call):
    for i in range(MAX_HITS + 1):
        add_task(api, f"zebra {i}", today() + i * DAY)
    r = call("search", query="zebra")
    assert len(r["tasks"]) == MAX_HITS and "truncated" in r


def test_search_needs_something_to_search_for(call_error):
    assert "2 characters" in call_error("search", query="   ")
