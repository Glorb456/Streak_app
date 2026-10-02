"""Multi-node sync: export/import merging, and the background engine.

Topology is a star. Every node runs this same stack; the *host* is the hub and
runs no sync loop of its own. Each *backup* node (same owner, fast interval)
and each buddy *mirror* node (other machine, slow interval) runs the engine
loop here, which every cycle:

    1. pulls the host's changes since its last pull and merges them in,
    2. pushes its own changes since its last push to the host,
    3. does the same for the notes notebook, file by file.

Rows are addressed by `uid` (never by serial id, which stays node-local) and
merged last-writer-wins on `updated_at`. When both sides changed a row since
the last sync, the newer version wins immediately — the app never blocks on a
conflict — and the losing version is stored in sync_conflicts for the
bare-bones resolver in the web UI.

Timestamps are compared across machines, so nodes should run NTP (any stock
OS does). Watermarks are taken with a few seconds of slack and re-applied
rows are skipped on equal timestamps, so the overlap costs nothing.

House-style note: the app's own queries each live in app/sql/queries/*.sql.
The sync queries are instead generated from SYNCED_TABLES below — they are
one uniform statement per table, and keeping them table-driven is what
guarantees a future column can't be forgotten in one of eight files.
"""
import asyncio
import base64
import datetime as dt
import json
import logging
import os
import uuid as uuidlib

from . import db

log = logging.getLogger("streak.sync")

def _int_env(name: str, default: int) -> int:
    # Compose passes unset optionals through as empty strings; treat those
    # (and any other junk) as "use the default" rather than failing to boot.
    try:
        return int(os.environ.get(name, "") or default)
    except ValueError:
        return default


SYNC_ROLE = os.environ.get("SYNC_ROLE", "")           # host | backup | mirror | ""
SYNC_TOKEN = os.environ.get("SYNC_TOKEN", "")
SYNC_UPSTREAM = os.environ.get("SYNC_UPSTREAM", "").rstrip("/")
SYNC_INTERVAL = _int_env("SYNC_INTERVAL", 600 if SYNC_ROLE == "mirror" else 30)
NOTES_INTERNAL_URL = os.environ.get("NOTES_INTERNAL_URL", "").rstrip("/")

# Optional encrypted buddy snapshots (host role): see blob_job below.
BUDDY_BLOB_URL = os.environ.get("BUDDY_BLOB_URL", "").rstrip("/")
BUDDY_BLOB_KEY = os.environ.get("BUDDY_BLOB_KEY", "")
BUDDY_BLOB_TOKEN = os.environ.get("BUDDY_BLOB_TOKEN", "")
BLOB_INTERVAL = _int_env("BLOB_INTERVAL", 6 * 3600)
BLOB_DIR = os.environ.get("BLOB_DIR", "/blobs")
BLOB_KEEP = _int_env("BLOB_KEEP", 14)

# Watermark slack: a transaction that committed while an export was running
# can carry an updated_at a little older than the export's now(). Handing the
# watermark back slightly in the past re-sends that window next cycle, and
# equal-timestamp rows are skipped on apply, so the overlap is free.
SLACK = dt.timedelta(seconds=10)

# ------------------------------------------------------------ table registry

# (name, {field: kind}, {fk_column: referenced_table}) in dependency order —
# parents before children so an import can resolve FK uids as it goes.
# kind: 's' str, 'i' int, 'b' bool, 'd' date, 't' timestamptz.
SYNCED_TABLES = [
    ("categories",  {"name": "s", "color": "s", "position": "i"}, {}),
    ("projects",    {"name": "s", "created_at": "t"}, {"category_id": "categories"}),
    ("daily_tasks", {"name": "s", "color": "s", "position": "i",
                     "active": "b", "days_mask": "i"}, {}),
    ("tasks",       {"description": "s", "notes": "s", "due_date": "d",
                     "done": "b", "created_at": "t", "position": "i"},
                    {"category_id": "categories", "project_id": "projects"}),
]


def _enc(v):
    if isinstance(v, (dt.datetime, dt.date)):
        return v.isoformat()
    if isinstance(v, uuidlib.UUID):
        return str(v)
    return v


def _dec(kind, v):
    if v is None:
        return None
    if kind == "d":
        return dt.date.fromisoformat(v)
    if kind == "t":
        return dt.datetime.fromisoformat(v)
    return v


def _ts(v):
    return dt.datetime.fromisoformat(v) if isinstance(v, str) else v


# ------------------------------------------------------------------- export

async def export_changes(conn, since: dt.datetime | None) -> dict:
    """Everything changed since `since` (None = everything), JSON-safe."""
    out = {"tables": {}, "completions": [], "settings": [], "deletions": []}
    for name, fields, fks in SYNCED_TABLES:
        cols = ", ".join(f"t.{f}" for f in fields)
        fkcols = "".join(
            f", (SELECT r.uid FROM {ref} r WHERE r.id = t.{col}) AS {col[:-3]}_uid"
            for col, ref in fks.items()
        )
        rows = await conn.fetch(
            f"SELECT t.uid, t.updated_at, {cols}{fkcols} FROM {name} t "
            f"WHERE $1::timestamptz IS NULL OR t.updated_at > $1",
            since,
        )
        out["tables"][name] = [{k: _enc(v) for k, v in r.items()} for r in rows]

    rows = await conn.fetch(
        "SELECT d.uid AS daily_task_uid, c.day, c.completed, c.updated_at "
        "FROM daily_task_completions c JOIN daily_tasks d ON d.id = c.daily_task_id "
        "WHERE $1::timestamptz IS NULL OR c.updated_at > $1",
        since,
    )
    out["completions"] = [{k: _enc(v) for k, v in r.items()} for r in rows]

    rows = await conn.fetch(
        "SELECT key, value, updated_at FROM settings "
        "WHERE $1::timestamptz IS NULL OR updated_at > $1",
        since,
    )
    out["settings"] = [{k: _enc(v) for k, v in r.items()} for r in rows]

    rows = await conn.fetch(
        "SELECT tbl, uid, deleted_at FROM sync_deletions "
        "WHERE $1::timestamptz IS NULL OR deleted_at > $1",
        since,
    )
    out["deletions"] = [{k: _enc(v) for k, v in r.items()} for r in rows]

    now = await conn.fetchval("SELECT now()")
    out["now"] = _enc(now - SLACK)
    return out


# ------------------------------------------------------------------- import

async def _conflict(conn, tbl, uid, kept, lost, peer):
    await conn.execute(
        "INSERT INTO sync_conflicts (tbl, uid, kept, lost, peer) "
        "VALUES ($1, $2, $3, $4, $5)",
        tbl, str(uid), json.dumps(kept, default=_enc), json.dumps(lost, default=_enc), peer,
    )


async def import_changes(conn, payload: dict, peer: str = "") -> dict:
    """Merge a peer's export into this node's database.

    `payload["since"]` is the sender's watermark — the last moment the two
    databases were known to agree — and is what tells an ordinary overwrite
    (only one side changed) apart from a conflict (both sides changed).
    Runs in one transaction with streak.sync on, so applied rows keep the
    peer's timestamps instead of being re-stamped and echoing forever.
    """
    since = _ts(payload.get("since")) if payload.get("since") else None
    applied = conflicts = 0

    def both_changed(local_updated):
        return since is not None and local_updated > since

    async with conn.transaction():
        await conn.execute("SET LOCAL streak.sync = 'on'")

        for name, fields, fks in SYNCED_TABLES:
            for row in payload.get("tables", {}).get(name, []):
                uid = row["uid"]
                incoming_at = _ts(row["updated_at"])
                incoming = {f: row.get(f) for f in fields}

                tomb = await conn.fetchrow(
                    "SELECT deleted_at FROM sync_deletions WHERE tbl=$1 AND uid=$2",
                    name, uuidlib.UUID(uid),
                )
                local = await conn.fetchrow(
                    f"SELECT * FROM {name} WHERE uid = $1", uuidlib.UUID(uid)
                )

                if local is None:
                    if tomb and tomb["deleted_at"] >= incoming_at:
                        continue  # deleted here after that edit: stays deleted
                    cols = ["uid", "updated_at", *fields, *fks]
                    vals = [uuidlib.UUID(uid), incoming_at,
                            *(_dec(fields[f], row.get(f)) for f in fields)]
                    ph = [f"${i+1}" for i in range(len(vals))]
                    for col, ref in fks.items():
                        vals.append(row.get(f"{col[:-3]}_uid"))
                        ph.append(f"(SELECT id FROM {ref} WHERE uid = ${len(vals)}::uuid)")
                    await conn.execute(
                        f"INSERT INTO {name} ({', '.join(cols)}) VALUES ({', '.join(ph)})",
                        *vals,
                    )
                    applied += 1
                    if tomb:  # edit newer than the local delete: resurrected
                        await _conflict(conn, name, uid, incoming,
                                        {"deleted_at": _enc(tomb["deleted_at"])}, peer)
                        conflicts += 1
                    continue

                local_at = local["updated_at"]
                local_ser = {f: _enc(local[f]) for f in fields}
                if incoming_at <= local_at:
                    # Local copy is as new or newer. Equal timestamps mean the
                    # same edit came back around; skip silently.
                    if incoming_at < local_at and local_ser != {f: _enc(_dec(fields[f], incoming[f])) for f in fields} \
                            and both_changed(incoming_at):
                        await _conflict(conn, name, uid, local_ser, incoming, peer)
                        conflicts += 1
                    continue

                sets, vals = [], []
                vals.append(incoming_at)
                sets.append(f"updated_at = ${len(vals)}")
                for f in fields:
                    vals.append(_dec(fields[f], row.get(f)))
                    sets.append(f"{f} = ${len(vals)}")
                for col, ref in fks.items():
                    vals.append(row.get(f"{col[:-3]}_uid"))
                    sets.append(f"{col} = (SELECT id FROM {ref} WHERE uid = ${len(vals)}::uuid)")
                vals.append(uuidlib.UUID(uid))
                await conn.execute(
                    f"UPDATE {name} SET {', '.join(sets)} WHERE uid = ${len(vals)}", *vals
                )
                applied += 1
                if both_changed(local_at) and local_ser != incoming:
                    await _conflict(conn, name, uid, incoming, local_ser, peer)
                    conflicts += 1

        for row in payload.get("completions", []):
            incoming_at = _ts(row["updated_at"])
            day = _dec("d", row["day"])
            parent = await conn.fetchval(
                "SELECT id FROM daily_tasks WHERE uid = $1",
                uuidlib.UUID(row["daily_task_uid"]),
            )
            if parent is None:
                continue  # parent daily task genuinely absent on this node
            local = await conn.fetchrow(
                "SELECT completed, updated_at FROM daily_task_completions "
                "WHERE daily_task_id = $1 AND day = $2", parent, day,
            )
            if local is not None and incoming_at <= local["updated_at"]:
                continue
            await conn.execute(
                "INSERT INTO daily_task_completions (daily_task_id, day, completed, updated_at) "
                "VALUES ($1, $2, $3, $4) "
                "ON CONFLICT (daily_task_id, day) "
                "DO UPDATE SET completed = $3, updated_at = $4",
                parent, day, row["completed"], incoming_at,
            )
            applied += 1

        for row in payload.get("settings", []):
            incoming_at = _ts(row["updated_at"])
            local = await conn.fetchrow(
                "SELECT value, updated_at FROM settings WHERE key = $1", row["key"]
            )
            if local is not None and incoming_at <= local["updated_at"]:
                continue
            if local is not None and both_changed(local["updated_at"]) \
                    and local["value"] != row["value"]:
                await _conflict(conn, "settings", row["key"],
                                {"value": row["value"]}, {"value": local["value"]}, peer)
                conflicts += 1
            await conn.execute(
                "INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, $3) "
                "ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3",
                row["key"], row["value"], incoming_at,
            )
            applied += 1

        for row in payload.get("deletions", []):
            tbl, uid = row["tbl"], uuidlib.UUID(row["uid"])
            deleted_at = _ts(row["deleted_at"])
            if tbl not in {t[0] for t in SYNCED_TABLES}:
                continue
            local = await conn.fetchrow(f"SELECT * FROM {tbl} WHERE uid = $1", uid)
            if local is not None:
                if local["updated_at"] > deleted_at:
                    # Edited here after it was deleted there: the edit wins,
                    # the delete is surfaced as a conflict.
                    fields = next(f for n, f, _ in SYNCED_TABLES if n == tbl)
                    await _conflict(conn, tbl, str(uid),
                                    {f: _enc(local[f]) for f in fields},
                                    {"deleted_at": _enc(deleted_at)}, peer)
                    conflicts += 1
                    continue
                await conn.execute(f"DELETE FROM {tbl} WHERE uid = $1", uid)
                applied += 1
            await conn.execute(
                "INSERT INTO sync_deletions (tbl, uid, deleted_at) VALUES ($1, $2, $3) "
                "ON CONFLICT (tbl, uid) DO UPDATE "
                "SET deleted_at = GREATEST(sync_deletions.deleted_at, $3)",
                tbl, uid, deleted_at,
            )

    now = await conn.fetchval("SELECT now()")
    return {"applied": applied, "conflicts": conflicts, "now": _enc(now - SLACK)}


# ----------------------------------------------------------------- conflicts

RESTORE_ORDER = [t[0] for t in SYNCED_TABLES]


async def restore_conflict(conn, conflict_id: int) -> bool:
    """Put a conflict's losing version back (as a fresh, propagating edit)."""
    row = await conn.fetchrow("SELECT * FROM sync_conflicts WHERE id = $1", conflict_id)
    if row is None:
        return False
    tbl, uid, lost = row["tbl"], row["uid"], json.loads(row["lost"])

    if tbl == "settings":
        await conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now()) "
            "ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()",
            uid, lost["value"],
        )
    elif tbl in RESTORE_ORDER and "deleted_at" not in lost:
        fields = next(f for n, f, _ in SYNCED_TABLES if n == tbl)
        exists = await conn.fetchval(
            f"SELECT 1 FROM {tbl} WHERE uid = $1", uuidlib.UUID(uid)
        )
        vals = [_dec(fields[f], lost.get(f)) for f in fields]
        if exists:
            sets = ", ".join(f"{f} = ${i+1}" for i, f in enumerate(fields))
            await conn.execute(
                f"UPDATE {tbl} SET {sets}, updated_at = now() "
                f"WHERE uid = ${len(vals)+1}", *vals, uuidlib.UUID(uid),
            )
        else:
            cols = ", ".join(["uid", *fields])
            ph = ", ".join(f"${i+1}" for i in range(len(vals) + 1))
            await conn.execute(
                f"INSERT INTO {tbl} ({cols}) VALUES ({ph})",
                uuidlib.UUID(uid), *vals,
            )
            # A restore of a deleted row must also retire the tombstone, or
            # the delete would win again on the next merge.
            await conn.execute(
                "DELETE FROM sync_deletions WHERE tbl = $1 AND uid = $2",
                tbl, uuidlib.UUID(uid),
            )
    elif "deleted_at" in lost:
        # The lost side was a deletion: re-apply it, now as a fresh delete.
        await conn.execute(f"DELETE FROM {tbl} WHERE uid = $1", uuidlib.UUID(uid))

    await conn.execute(
        "UPDATE sync_conflicts SET resolved = TRUE WHERE id = $1", conflict_id
    )
    return True


# ---------------------------------------------------------------- first sync
#
# A backup normally starts empty (db.py skips the seed for it) and simply
# receives the host's rows. But a node that already holds data — a standalone
# companion install, or a host being turned into someone's backup, with "merge"
# chosen — meets the host holding its own copies of the same things under
# different uids. Left alone, the first merge would push all of them across:
# every seed category twice on the host, stock settings stamped at install time
# beating the host's older real ones, and a seed daily task with no completions
# reading as missed on every past day, which wipes out the host's streak.
# adopt_host_identities() runs once, before this node's first-ever pull, to
# prevent that. Its rule is "the host wins": a local category or daily task
# with the same name as a host row takes that row's uid (so the two are one row
# from then on) and is stamped older than anything, so the pull that follows
# overwrites it with the host's version; the same goes for every setting the
# host has. Everything else local is kept and pushed as usual.

# What 002_seed.sql creates, as (name, colour). A local row still exactly like
# this, never used, and with no namesake on the host is dropped rather than
# pushed: it is a stock example, and pushing it would bring back seed rows the
# host deleted long ago. test_sync.py pins these against the seed file.
SEED_CATEGORIES = {
    ("Math", "#4caf50"), ("History", "#42a5f5"), ("Science", "#3f51b5"),
    ("Gym", "#ab47bc"), ("Personal", "#8e1c1c"),
}
SEED_DAILY_TASKS = {("Exercise", "#cde8d0"), ("Read 30 min", "#cfe3f7")}

# Older than anything a host can hold, so the host's version always wins.
_EPOCH = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)


async def is_first_sync(conn) -> bool:
    """True until this node has completed a pull from any upstream."""
    return not await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM sync_peers WHERE last_pull IS NOT NULL)"
    )


def _norm(name) -> str:
    return (name or "").strip().casefold()


async def adopt_host_identities(conn, host: dict, today: dt.date | None = None) -> dict:
    """Ready a node that already holds data for its first merge with a host.

    `host` is the host's full export (the first pull asks for everything).
    Runs before import_changes() applies that same payload. Idempotent: rows
    already carrying a host uid are left alone, so a retried first cycle is
    harmless. A node with an empty database (a fresh backup) changes nothing.
    """
    from .routers.daily import STREAK_WINDOW_DAYS

    today = today or dt.date.today()
    tables = host.get("tables", {})
    stats = {"adopted": 0, "dropped": 0, "backfilled": 0, "settings": 0}
    remap: dict[str, str] = {}  # old local daily-task uid -> host uid

    async with conn.transaction():
        # Under the sync flag the touch trigger leaves our updated_at alone
        # and the delete trigger records no tombstone for a dropped seed row
        # (the host never knew its uid, so there is nothing to propagate).
        await conn.execute("SET LOCAL streak.sync = 'on'")

        for name, prefer_same_active in (("categories", False), ("daily_tasks", True)):
            host_rows = sorted(tables.get(name, []), key=lambda r: r.get("position") or 0)
            host_uids = {r["uid"] for r in host_rows}
            cols = "id, uid, name, color" + (", active, days_mask" if name == "daily_tasks" else "")
            local_rows = await conn.fetch(f"SELECT {cols} FROM {name} ORDER BY position, id")
            present = {str(r["uid"]) for r in local_rows}
            free: dict[str, list] = {}
            for r in host_rows:
                if r["uid"] not in present:
                    free.setdefault(_norm(r["name"]), []).append(r)

            for row in local_rows:
                if str(row["uid"]) in host_uids:
                    continue  # already the host's row
                candidates = free.get(_norm(row["name"]), [])
                match = None
                if prefer_same_active:
                    match = next((c for c in candidates if c.get("active") == row["active"]), None)
                if match is None and candidates:
                    match = candidates[0]
                if match is not None:
                    candidates.remove(match)
                    await conn.execute(
                        f"UPDATE {name} SET uid = $1, updated_at = $2 WHERE id = $3",
                        uuidlib.UUID(match["uid"]), _EPOCH, row["id"],
                    )
                    if name == "daily_tasks":
                        remap[str(row["uid"])] = match["uid"]
                    stats["adopted"] += 1
                    continue

                if name == "categories":
                    pristine = (row["name"], row["color"]) in SEED_CATEGORIES and not await conn.fetchval(
                        "SELECT EXISTS (SELECT 1 FROM tasks WHERE category_id = $1) "
                        "OR EXISTS (SELECT 1 FROM projects WHERE category_id = $1)",
                        row["id"],
                    )
                else:
                    pristine = (
                        (row["name"], row["color"]) in SEED_DAILY_TASKS
                        and row["active"] and row["days_mask"] == 127
                        and not await conn.fetchval(
                            "SELECT EXISTS (SELECT 1 FROM daily_task_completions "
                            "WHERE daily_task_id = $1)", row["id"],
                        )
                    )
                if pristine:
                    await conn.execute(f"DELETE FROM {name} WHERE id = $1", row["id"])
                    stats["dropped"] += 1
                    continue

                if name == "daily_tasks":
                    # Joining the host is, from the host's side, creating this
                    # task — so give it the same backfill a create gets: done on
                    # every scheduled day before it was first used here (or
                    # before today, if it never was). Days since then keep this
                    # node's real record. Kept inside the streak window; a
                    # task created through the API is already covered and this
                    # adds nothing for it.
                    first_day = await conn.fetchval(
                        "SELECT min(day) FROM daily_task_completions WHERE daily_task_id = $1",
                        row["id"],
                    )
                    end = (first_day or today) - dt.timedelta(days=1)
                    start = max(end - dt.timedelta(days=STREAK_WINDOW_DAYS - 1),
                                today - dt.timedelta(days=STREAK_WINDOW_DAYS))
                    if start <= end:
                        await conn.execute(db.sql("daily_completions_backfill"),
                                           row["id"], start, end)
                        stats["backfilled"] += 1

        host_keys = [s["key"] for s in host.get("settings", [])]
        if host_keys:
            res = await conn.execute(
                "UPDATE settings SET updated_at = $1 WHERE key = ANY($2::text[])",
                _EPOCH, host_keys,
            )
            stats["settings"] = int(res.split()[-1])

        # The one setting that names rows by uid. If the host has its own it
        # wins anyway; if not, ours is about to be pushed and must name the
        # adopted tasks by their new uids.
        if remap and "streak_viewer_hidden" not in host_keys:
            value = await conn.fetchval(
                "SELECT value FROM settings WHERE key = 'streak_viewer_hidden'"
            )
            try:
                hidden = json.loads(value) if value else None
            except ValueError:
                hidden = None
            if isinstance(hidden, list):
                await conn.execute(
                    "UPDATE settings SET value = $1 WHERE key = 'streak_viewer_hidden'",
                    json.dumps([remap.get(u, u) for u in hidden]),
                )

    return stats


# ------------------------------------------------------------------- engine

status: dict = {
    "role": SYNC_ROLE,
    "upstream": SYNC_UPSTREAM,
    "interval": SYNC_INTERVAL,
    "last_ok": None,
    "last_error": None,
    "upstream_reachable": None,
}
_wake = asyncio.Event()


def request_sync_now():
    _wake.set()


def _client():
    import httpx  # imported lazily: not needed on plain single-node installs

    return httpx.AsyncClient(
        headers={"X-Sync-Token": SYNC_TOKEN}, timeout=60, follow_redirects=False
    )


async def _get_peer(conn, peer):
    row = await conn.fetchrow("SELECT * FROM sync_peers WHERE peer = $1", peer)
    if row is None:
        await conn.execute("INSERT INTO sync_peers (peer) VALUES ($1)", peer)
        return {"last_pull": None, "last_push": None}
    return dict(row)


async def sync_cycle():
    """One pull+push round with the upstream node, tasks DB then notes."""
    async with db.pool().acquire() as conn:
        first = await is_first_sync(conn)
        marks = await _get_peer(conn, SYNC_UPSTREAM)

        async with _client() as http:
            if first and NOTES_INTERNAL_URL:
                from . import notesync

                # "The host wins" for the notebook's ordering/colour sidecar
                # too: ours is almost certainly the newer file, and as the
                # newer one it would replace the host's section order and
                # colours wholesale. (Pages need nothing — a page on both
                # sides keeps a "(conflict …)" copy, so none is lost.) Done
                # first, so a notes container that isn't up yet fails the
                # cycle before anything is pulled and the retry still counts
                # as the first sync.
                await notesync.yield_meta(http, f"{NOTES_INTERNAL_URL}/api/notes/sync")

            # Pull: host's changes since our last pull, merged in locally.
            r = await http.get(
                f"{SYNC_UPSTREAM}/api/sync/peer/export",
                params={"since": _enc(marks["last_pull"]) or ""},
            )
            r.raise_for_status()
            payload = r.json()
            if first:
                # last_pull is necessarily empty here, so this is the host's
                # full export — exactly what the adoption needs to see.
                stats = await adopt_host_identities(conn, payload)
                status["first_sync"] = {
                    **stats, "at": dt.datetime.now(dt.timezone.utc).isoformat(),
                }
            payload["since"] = _enc(marks["last_pull"])
            await import_changes(conn, payload, peer=SYNC_UPSTREAM)
            await conn.execute(
                "UPDATE sync_peers SET last_pull = $2 WHERE peer = $1",
                SYNC_UPSTREAM, _ts(payload["now"]),
            )

            # Push: our changes since our last push. The watermark is taken
            # from the database clock *before* the export so nothing written
            # mid-cycle can fall between the cracks.
            t0 = await conn.fetchval("SELECT now()") - SLACK
            out = await export_changes(conn, marks["last_push"])
            out["since"] = _enc(marks["last_push"])
            r = await http.post(f"{SYNC_UPSTREAM}/api/sync/peer/import", json=out)
            r.raise_for_status()
            await conn.execute(
                "UPDATE sync_peers SET last_push = $2 WHERE peer = $1",
                SYNC_UPSTREAM, t0,
            )

            if NOTES_INTERNAL_URL:
                from . import notesync

                await notesync.sync_notes(
                    http,
                    local=f"{NOTES_INTERNAL_URL}/api/notes/sync",
                    remote=f"{SYNC_UPSTREAM}/api/notes/sync",
                )


async def engine_loop():
    log.info("sync engine: role=%s upstream=%s every %ss",
             SYNC_ROLE, SYNC_UPSTREAM, SYNC_INTERVAL)
    while True:
        try:
            await sync_cycle()
            status["last_ok"] = dt.datetime.now(dt.timezone.utc).isoformat()
            status["last_error"] = None
            status["upstream_reachable"] = True
        except Exception as e:  # network down is a normal state, not a crash
            status["last_error"] = f"{type(e).__name__}: {e}"
            status["upstream_reachable"] = False
            log.warning("sync cycle failed: %s", e)
        _wake.clear()
        try:
            await asyncio.wait_for(_wake.wait(), timeout=SYNC_INTERVAL)
        except asyncio.TimeoutError:
            pass


# --------------------------------------------- encrypted buddy snapshots

def _blob_cipher():
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    import hashlib

    return AESGCM(hashlib.sha256(BUDDY_BLOB_KEY.encode()).digest())


async def build_snapshot() -> bytes:
    """Full dataset (tasks DB export + every notes file) as one gzip blob."""
    import gzip

    async with db.pool().acquire() as conn:
        data = await export_changes(conn, None)
    snap = {"format": "streak.snapshot", "version": 1, "tasks": data, "notes": []}
    if NOTES_INTERNAL_URL:
        async with _client() as http:
            base = f"{NOTES_INTERNAL_URL}/api/notes/sync"
            r = await http.get(f"{base}/manifest")
            r.raise_for_status()
            for f in r.json()["files"]:
                fr = await http.get(f"{base}/file", params={"path": f["path"]})
                fr.raise_for_status()
                snap["notes"].append({
                    "path": f["path"], "mtime": f["mtime"],
                    "data": base64.b64encode(fr.content).decode(),
                })
    return gzip.compress(json.dumps(snap).encode())


def encrypt_blob(plain: bytes) -> bytes:
    nonce = os.urandom(12)
    return nonce + _blob_cipher().encrypt(nonce, plain, b"streak.blob.v1")


def decrypt_blob(blob: bytes) -> bytes:
    return _blob_cipher().decrypt(blob[:12], blob[12:], b"streak.blob.v1")


async def blob_job():
    """Host role: periodically push an encrypted snapshot to the buddy.

    The buddy stores ciphertext only — without BUDDY_BLOB_KEY the blob is
    opaque to them. Recovery: scripts/restore_blob.py against a fresh stack.
    """
    import httpx

    log.info("blob job: pushing encrypted snapshots to %s every %ss",
             BUDDY_BLOB_URL, BLOB_INTERVAL)
    while True:
        try:
            blob = encrypt_blob(await build_snapshot())
            name = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S")
            async with httpx.AsyncClient(
                headers={"X-Sync-Token": BUDDY_BLOB_TOKEN or SYNC_TOKEN}, timeout=300
            ) as http:
                r = await http.post(
                    f"{BUDDY_BLOB_URL}/api/sync/peer/blob",
                    content=blob,
                    headers={"X-Blob-Name": name,
                             "Content-Type": "application/octet-stream"},
                )
                r.raise_for_status()
            status["last_blob"] = dt.datetime.now(dt.timezone.utc).isoformat()
        except Exception as e:
            status["last_blob_error"] = f"{type(e).__name__}: {e}"
            log.warning("blob push failed: %s", e)
        await asyncio.sleep(BLOB_INTERVAL)


def start_background_tasks() -> list[asyncio.Task]:
    """Called from the app lifespan; returns tasks to cancel on shutdown."""
    tasks = []
    if SYNC_ROLE in ("backup", "mirror") and SYNC_UPSTREAM and SYNC_TOKEN:
        tasks.append(asyncio.create_task(engine_loop()))
    if SYNC_ROLE == "host" and BUDDY_BLOB_URL and BUDDY_BLOB_KEY:
        tasks.append(asyncio.create_task(blob_job()))
    return tasks
