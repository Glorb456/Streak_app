"""Multi-node sync: export/import merging, tombstones, conflicts, token auth.

These tests drive one real database through the same /api/sync/peer endpoints
two nodes would use on each other, hand-crafting the "remote" payloads. That
exercises every merge rule (insert, LWW update, skip, tombstone, conflict)
without needing a second postgres in the loop.
"""
import datetime as dt
import json
import uuid

import httpx
import pytest

from app import db
from app import sync as sync_module

TOKEN = "test-sync-token"


@pytest.fixture(autouse=True)
def sync_token(monkeypatch):
    monkeypatch.setattr(sync_module, "SYNC_TOKEN", TOKEN)


def hdr():
    return {"X-Sync-Token": TOKEN}


def export(client, since=""):
    r = client.get("/api/sync/peer/export", params={"since": since}, headers=hdr())
    assert r.status_code == 200
    return r.json()


def do_import(client, payload):
    r = client.post("/api/sync/peer/import", json=payload, headers=hdr())
    assert r.status_code == 200
    return r.json()


def make_task(client, description="write tests", due="2026-08-26"):
    r = client.post("/api/tasks", json={"description": description, "due_date": due})
    assert r.status_code == 200
    return r.json()


def now_iso(offset_seconds=0):
    return (
        dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=offset_seconds)
    ).isoformat()


# ------------------------------------------------------------------- auth

def test_peer_endpoints_refuse_a_missing_or_wrong_token(client):
    assert client.get("/api/sync/peer/export").status_code == 401
    assert (
        client.get("/api/sync/peer/export", headers={"X-Sync-Token": "nope"}).status_code
        == 401
    )


def test_peer_endpoints_are_disabled_entirely_without_a_configured_token(
    client, monkeypatch
):
    monkeypatch.setattr(sync_module, "SYNC_TOKEN", "")
    assert client.get("/api/sync/peer/export", headers=hdr()).status_code == 403


# ----------------------------------------------------------------- export

def test_export_carries_uids_and_timestamps(client):
    make_task(client)
    data = export(client)
    tasks = data["tables"]["tasks"]
    assert len(tasks) == 1
    assert uuid.UUID(tasks[0]["uid"])
    assert tasks[0]["updated_at"]
    assert tasks[0]["description"] == "write tests"
    # Seeded categories ride along with uids too.
    assert all(uuid.UUID(c["uid"]) for c in data["tables"]["categories"])


def test_export_since_filters_to_changes_after_the_watermark(client):
    make_task(client, "old")
    watermark = now_iso(60)  # everything so far is older than this
    assert export(client, since=watermark)["tables"]["tasks"] == []


def test_a_tasks_category_travels_by_uid_not_id(client):
    cats = client.get("/api/categories").json()
    r = client.post(
        "/api/tasks",
        json={"description": "x", "due_date": "2026-08-26", "category_id": cats[0]["id"]},
    )
    assert r.status_code == 200
    row = export(client)["tables"]["tasks"][0]
    assert "category_id" not in row
    assert row["category_uid"] in {c["uid"] for c in export(client)["tables"]["categories"]}


# ----------------------------------------------------------------- import

def test_an_unknown_uid_is_inserted(client):
    payload = {
        "since": None,
        "tables": {
            "tasks": [{
                "uid": str(uuid.uuid4()),
                "updated_at": now_iso(),
                "description": "from the backup",
                "notes": "",
                "due_date": "2026-08-27",
                "done": False,
                "created_at": now_iso(),
                "position": 0,
                "category_uid": None,
                "project_uid": None,
            }]
        },
    }
    res = do_import(client, payload)
    assert res["applied"] == 1 and res["conflicts"] == 0
    descs = [t["description"] for t in
             client.get("/api/tasks?start=2026-08-27&end=2026-08-27").json()]
    assert descs == ["from the backup"]


def _as_remote(task_row, **changes):
    row = dict(task_row)
    row.update(changes)
    return row


def test_a_newer_remote_version_wins_and_an_older_one_is_skipped(client):
    make_task(client, "local")
    row = export(client)["tables"]["tasks"][0]

    newer = _as_remote(row, description="newer remote", updated_at=now_iso(60))
    do_import(client, {"since": None, "tables": {"tasks": [newer]}})
    assert [t["description"] for t in
            client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()] \
        == ["newer remote"]

    older = _as_remote(row, description="stale remote", updated_at=now_iso(-3600))
    do_import(client, {"since": None, "tables": {"tasks": [older]}})
    assert [t["description"] for t in
            client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()] \
        == ["newer remote"]


def test_reimporting_the_same_row_is_a_no_op(client):
    make_task(client)
    data = export(client)
    res = do_import(client, {"since": None, "tables": data["tables"],
                             "completions": data["completions"],
                             "settings": data["settings"],
                             "deletions": data["deletions"]})
    assert res["conflicts"] == 0
    assert len(client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()) == 1


# ------------------------------------------------------------ deletions

def test_a_local_delete_is_exported_as_a_tombstone(client):
    t = make_task(client)
    client.delete(f"/api/tasks/{t['id']}")
    dels = export(client)["deletions"]
    assert any(d["tbl"] == "tasks" for d in dels)


def test_an_imported_deletion_removes_the_row(client):
    make_task(client)
    row = export(client)["tables"]["tasks"][0]
    do_import(client, {"since": None, "deletions": [
        {"tbl": "tasks", "uid": row["uid"], "deleted_at": now_iso(60)},
    ]})
    assert client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json() == []


def test_a_deleted_row_does_not_resurrect_from_an_older_edit(client):
    t = make_task(client)
    row = export(client)["tables"]["tasks"][0]
    client.delete(f"/api/tasks/{t['id']}")
    # The remote copy predates the delete: it must stay dead.
    do_import(client, {"since": None, "tables": {"tasks": [
        _as_remote(row, updated_at=now_iso(-3600)),
    ]}})
    assert client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json() == []


def test_an_edit_newer_than_the_delete_resurrects_and_flags_a_conflict(client):
    t = make_task(client)
    row = export(client)["tables"]["tasks"][0]
    client.delete(f"/api/tasks/{t['id']}")
    res = do_import(client, {"since": None, "tables": {"tasks": [
        _as_remote(row, description="edited elsewhere", updated_at=now_iso(3600)),
    ]}})
    assert res["conflicts"] == 1
    assert [x["description"] for x in
            client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()] \
        == ["edited elsewhere"]


# ------------------------------------------------------------ conflicts

def test_both_sides_changed_logs_a_conflict_and_the_newer_wins(client):
    make_task(client, "original")
    row = export(client)["tables"]["tasks"][0]
    since = now_iso()  # last agreement: now — both edits below come after it

    t = client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()[0]
    client.put(f"/api/tasks/{t['id']}", json={
        "description": "local edit", "notes": "", "category_id": None,
        "due_date": "2026-08-26", "done": False,
    })
    res = do_import(client, {"since": since, "tables": {"tasks": [
        _as_remote(row, description="remote edit", updated_at=now_iso(3600)),
    ]}})
    assert res["conflicts"] == 1

    conflicts = client.get("/api/sync/conflicts").json()
    assert len(conflicts) == 1
    assert conflicts[0]["kept"]["description"] == "remote edit"
    assert conflicts[0]["lost"]["description"] == "local edit"


def test_restoring_a_conflicts_losing_version_puts_it_back(client):
    test_both_sides_changed_logs_a_conflict_and_the_newer_wins(client)
    c = client.get("/api/sync/conflicts").json()[0]
    r = client.post(f"/api/sync/conflicts/{c['id']}/resolve", json={"restore": True})
    assert r.status_code == 200
    assert [t["description"] for t in
            client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()] \
        == ["local edit"]
    assert client.get("/api/sync/conflicts").json() == []


def test_keeping_the_winner_just_clears_the_conflict(client):
    test_both_sides_changed_logs_a_conflict_and_the_newer_wins(client)
    c = client.get("/api/sync/conflicts").json()[0]
    client.post(f"/api/sync/conflicts/{c['id']}/resolve", json={"restore": False})
    assert [t["description"] for t in
            client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()] \
        == ["remote edit"]
    assert client.get("/api/sync/conflicts").json() == []


# ----------------------------------------------------- settings + completions

def test_settings_merge_last_writer_wins(client):
    client.put("/api/settings", json={"key": "background_color", "value": "#111111"})
    do_import(client, {"since": None, "settings": [
        {"key": "background_color", "value": "#222222", "updated_at": now_iso(3600)},
    ]})
    assert client.get("/api/settings").json()["background_color"] == "#222222"
    do_import(client, {"since": None, "settings": [
        {"key": "background_color", "value": "#333333", "updated_at": now_iso(-3600)},
    ]})
    assert client.get("/api/settings").json()["background_color"] == "#222222"


def test_completions_travel_by_daily_task_uid(client):
    daily = client.get("/api/daily").json()
    client.put("/api/daily/completions", json={
        "daily_task_id": daily[0]["id"], "day": "2026-08-26", "completed": True,
    })
    exp = export(client)
    assert exp["completions"][0]["daily_task_uid"]

    # Flip it "remotely" with a newer timestamp: the merge applies it.
    comp = dict(exp["completions"][0])
    comp.update(completed=False, updated_at=now_iso(3600))
    do_import(client, {"since": None, "completions": [comp]})
    got = client.get("/api/daily/completions?start=2026-08-26&end=2026-08-26").json()
    assert got[0]["completed"] is False


def test_full_round_trip_export_import_converges(client):
    """An export applied to the same data changes nothing and flags nothing —
    the fixed point every sync cycle should sit at."""
    make_task(client)
    data = export(client)
    before = client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()
    res = do_import(client, {**data, "since": data["now"]})
    assert res["conflicts"] == 0
    after = client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()
    assert before == after


# ------------------------------------------- first sync of a node with data
#
# A standalone install (or a host turned backup, with "merge" chosen) meets
# the host holding its own copies of the seed rows under different uids.
# adopt_host_identities() runs before that node's first pull; these pin its
# "the host wins" rule and the streak protection.

def old_iso(days=30):
    return now_iso(-days * 86400)


def host_category(name, color, position=0):
    return {"uid": str(uuid.uuid4()), "updated_at": old_iso(),
            "name": name, "color": color, "position": position}


def host_daily(name, color, active=True, days_mask=127, position=0):
    return {"uid": str(uuid.uuid4()), "updated_at": old_iso(), "name": name,
            "color": color, "position": position, "active": active,
            "days_mask": days_mask}


def host_export(categories=(), daily=(), settings=()):
    return {
        "tables": {"categories": list(categories), "projects": [],
                   "daily_tasks": list(daily), "tasks": []},
        "completions": [], "settings": list(settings), "deletions": [],
        "now": now_iso(),
    }


def first_pull(client, payload):
    """What sync_cycle does on a node's first pull: adopt, then merge."""
    async def go():
        async with db.pool().acquire() as conn:
            stats = await sync_module.adopt_host_identities(conn, payload)
            res = await sync_module.import_changes(conn, {**payload, "since": None})
            return stats, res
    return client.portal.call(go)


def test_the_seed_fingerprint_matches_the_seed_file(client):
    cats = {(c["name"], c["color"]) for c in client.get("/api/categories").json()}
    daily = {(d["name"], d["color"]) for d in client.get("/api/daily").json()}
    assert cats == sync_module.SEED_CATEGORIES
    assert daily == sync_module.SEED_DAILY_TASKS


def test_first_sync_folds_same_named_rows_into_the_hosts_and_the_host_wins(client):
    cats = {c["name"]: c for c in client.get("/api/categories").json()}
    client.post("/api/tasks", json={"description": "local work", "due_date": "2026-08-26",
                                    "category_id": cats["Math"]["id"]})
    math = host_category(" math", "#ff0000")  # names match case- and space-blind
    exercise = host_daily("Exercise", "#000000", days_mask=31)
    stats, res = first_pull(client, host_export(
        categories=[math], daily=[exercise],
        settings=[{"key": "background_color", "value": "#abcdef", "updated_at": old_iso()}],
    ))

    assert res["conflicts"] == 0
    assert stats == {"adopted": 2, "dropped": 5, "backfilled": 0, "settings": 1}
    # One Math — the host's — and the untouched seed categories are gone.
    after = client.get("/api/categories").json()
    assert [(c["name"], c["color"]) for c in after] == [(" math", "#ff0000")]
    # The local task kept its category, which now travels under the host's uid.
    task = client.get("/api/tasks?start=2026-08-26&end=2026-08-26").json()[0]
    assert task["category_id"] == after[0]["id"]
    assert export(client)["tables"]["tasks"][0]["category_uid"] == math["uid"]
    daily = client.get("/api/daily").json()
    assert [(d["name"], d["days_mask"], d["uid"]) for d in daily] \
        == [("Exercise", 31, exercise["uid"])]
    # A stock setting stamped at install time does not beat the host's older one.
    assert client.get("/api/settings").json()["background_color"] == "#abcdef"


def test_first_sync_keeps_used_or_edited_rows_and_backfills_kept_daily_tasks(client):
    cats = {c["name"]: c for c in client.get("/api/categories").json()}
    daily = {d["name"]: d for d in client.get("/api/daily").json()}
    client.post("/api/tasks", json={"description": "lift", "due_date": "2026-08-26",
                                    "category_id": cats["Gym"]["id"]})
    client.put(f"/api/categories/{cats['History']['id']}",
               json={"name": "History", "color": "#123456"})
    today = dt.date.today()
    first_use = today - dt.timedelta(days=10)
    client.put("/api/daily/completions", json={
        "daily_task_id": daily["Read 30 min"]["id"],
        "day": first_use.isoformat(), "completed": True,
    })

    stats, _ = first_pull(client, host_export())

    assert sorted(c["name"] for c in client.get("/api/categories").json()) == ["Gym", "History"]
    assert [d["name"] for d in client.get("/api/daily").json()] == ["Read 30 min"]
    assert stats["backfilled"] == 1
    start = (today - dt.timedelta(days=14)).isoformat()
    got = {c["day"]: c["completed"] for c in client.get(
        f"/api/daily/completions?start={start}&end={today.isoformat()}").json()}
    # Before its first use it reads as done (it did not exist for the host
    # then); from the first use on, this node's real record stands.
    for back in (1, 2, 4):
        assert got[(first_use - dt.timedelta(days=back)).isoformat()] is True
    assert got[first_use.isoformat()] is True
    assert (first_use + dt.timedelta(days=1)).isoformat() not in got


def test_first_sync_renames_adopted_tasks_in_the_streak_viewer_setting(client):
    daily = {d["name"]: d for d in client.get("/api/daily").json()}
    client.put("/api/settings", json={
        "key": "streak_viewer_hidden", "value": json.dumps([daily["Exercise"]["uid"]]),
    })
    exercise = host_daily("Exercise", "#cde8d0")
    first_pull(client, host_export(daily=[exercise]))
    assert json.loads(client.get("/api/settings").json()["streak_viewer_hidden"]) \
        == [exercise["uid"]]


def test_adoption_is_idempotent(client):
    payload = host_export(categories=[host_category("Math", "#ff0000")])
    first_pull(client, payload)
    before = client.get("/api/categories").json()
    stats, _ = first_pull(client, payload)
    assert (stats["adopted"], stats["dropped"], stats["backfilled"]) == (0, 0, 0)
    assert client.get("/api/categories").json() == before


def test_sync_cycle_adopts_only_on_the_nodes_first_ever_pull(client, monkeypatch):
    math = host_category("Math", "#ff0000")
    host = host_export(categories=[math])
    pushed = []

    def handler(request):
        if request.url.path == "/api/sync/peer/export":
            return httpx.Response(200, json=host)
        if request.url.path == "/api/sync/peer/import":
            pushed.append(json.loads(request.content))
            return httpx.Response(200, json={"applied": 0, "conflicts": 0, "now": now_iso()})
        return httpx.Response(404)

    monkeypatch.setattr(sync_module, "SYNC_UPSTREAM", "http://host.test")
    monkeypatch.setattr(sync_module, "NOTES_INTERNAL_URL", "")
    monkeypatch.setattr(sync_module, "status", {})
    monkeypatch.setattr(sync_module, "_client", lambda: httpx.AsyncClient(
        transport=httpx.MockTransport(handler)))

    client.portal.call(sync_module.sync_cycle)
    assert [c["name"] for c in client.get("/api/categories").json()] == ["Math"]
    assert {c["uid"] for c in pushed[0]["tables"]["categories"]} == {math["uid"]}
    assert sync_module.status["first_sync"]["dropped"] == 6

    # After that first pull a same-named category is just a new row: the
    # adoption never runs again.
    client.post("/api/categories", json={"name": "Math", "color": "#00ff00"})
    client.portal.call(sync_module.sync_cycle)
    assert sorted(c["color"] for c in client.get("/api/categories").json()) \
        == ["#00ff00", "#ff0000"]
