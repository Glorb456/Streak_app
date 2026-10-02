"""Filesystem-backed store for Streak Send — a directory of items, no database.

    <root>/items/<id>/meta.json   what the chat shows: kind, time, text or name/size/type
    <root>/items/<id>/blob        the bytes of a file or image (a short text has none)
    <root>/.tmp/<id>/             an item still being written
    <root>/settings.json          {"retention_days": 7}

An item is built in .tmp/ and moved into items/ with one rename, so a reader
never sees half of one, and a crash mid-upload leaves only a .tmp entry that
the next boot sweeps. Ids start with the creation time in milliseconds, so the
directory listing is already the chat order and the retention sweep can judge
an item's age without opening it.

Nothing here leaves the machine it was sent to: the sync engine and the buddy
snapshots carry tasks and notes, never this directory. Clearing the history
therefore removes the only copy, and every item expires on its own after the
retention period.
"""
import json
import mimetypes
import os
import re
import secrets
import shutil
import time
import unicodedata
from pathlib import Path

ROOT = Path(os.environ.get("SEND_DIR", "/data"))
ITEMS_NAME = "items"
TMP_NAME = ".tmp"
SETTINGS_NAME = "settings.json"
META_FILE = "meta.json"
BLOB_FILE = "blob"

# Anything longer is turned into a downloadable .txt file instead of a bubble.
TEXT_LIMIT = 200
MAX_TEXT_CHARS = 5_000_000
# One file. nginx's client_max_body_size for /api/send/ sits just above this,
# so an oversized upload gets this store's readable 413 rather than nginx's page.
MAX_FILE_BYTES = 1024 ** 3
# The volume shares a disk with Postgres, and a full disk takes the task app
# down with it — so an upload that would leave less than this free is refused.
MIN_FREE_BYTES = 1024 ** 3
MAX_NAME = 120

DEFAULT_RETENTION_DAYS = 7
MAX_RETENTION_DAYS = 365
# An upload staged longer ago than this was abandoned (the process died under
# it); a live one is never anywhere near that old.
STALE_TMP_SECONDS = 24 * 3600

# The single chokepoint for ids coming off the wire: 13 digits of epoch
# milliseconds and 8 hex of randomness, nothing that could name a path.
ID_RE = re.compile(r"^[0-9]{13}[0-9a-f]{8}$")

# Shown inline in the chat. Decided by the bytes, never by the name or the
# type the client sent — otherwise "photo.png" could be an HTML page served
# back on this origin. SVG is deliberately absent for the same reason, and
# HEIC because only Safari can draw it. Everything else is a download.
IMAGE_MAGIC = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
)
SNIFF_BYTES = 16

# Characters no filesystem a download might land on accepts in a name.
UNSAFE_NAME_CHARS = re.compile(r'[\\/:*?"<>|]')

# Indirection so the tests can move the clock.
_now = time.time


class StoreError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


# ------------------------------------------------------------------ paths

def _items_dir() -> Path:
    d = ROOT / ITEMS_NAME
    d.mkdir(parents=True, exist_ok=True)
    return d


def _tmp_dir() -> Path:
    d = ROOT / TMP_NAME
    d.mkdir(parents=True, exist_ok=True)
    return d


def _new_id() -> str:
    return f"{int(_now() * 1000):013d}{secrets.token_hex(4)}"


def _id_time(item_id: str) -> float:
    return int(item_id[:13]) / 1000


def _item_dir(item_id: str) -> Path:
    if not ID_RE.match(item_id or ""):
        raise StoreError(404, "item not found")
    d = ROOT / ITEMS_NAME / item_id
    if not d.is_dir():
        raise StoreError(404, "item not found")
    return d


# ------------------------------------------------------------------ names

def _scrub(text: str) -> str:
    text = unicodedata.normalize("NFC", text)
    text = "".join(c for c in text if c.isprintable())
    return UNSAFE_NAME_CHARS.sub("", text).strip()


def clean_name(raw: str | None, fallback: str = "file") -> str:
    """A display/download name: the last path component, no control or
    filesystem-hostile characters, at most MAX_NAME long with the extension
    kept. It is only ever metadata — nothing on disk is named after it."""
    name = (raw or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = _scrub(name)
    if name in ("", ".", ".."):
        return fallback
    if len(name) > MAX_NAME:
        stem, ext = os.path.splitext(name)
        if len(ext) > 16:
            stem, ext = name, ""
        name = stem[: MAX_NAME - len(ext)].rstrip() + ext
    return name


def text_filename(text: str) -> str:
    """Name a long text after its opening words, so a list of them is told
    apart by more than the time: 'Meeting notes for Thursday the….txt'."""
    first = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
    stem = re.sub(r"\s+", " ", _scrub(first))
    if len(stem) > 40:
        # One character past the limit, so a word ending exactly on it stays.
        cut = stem[:41]
        stem = cut.rsplit(" ", 1)[0] if " " in cut else stem[:40]
    # No leading dot either: it would download as a hidden file.
    stem = stem.strip(" .")
    return f"{stem or 'message'}.txt"


def sniff_image(head: bytes) -> str | None:
    for magic, mime in IMAGE_MAGIC:
        if head.startswith(magic):
            return mime
    # RIFF and ISO-BMFF put their magic past a length field.
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp" and head[8:12] in (b"avif", b"avis"):
        return "image/avif"
    return None


# ------------------------------------------------------------------ items

def _read_meta(d: Path) -> dict | None:
    try:
        return json.loads((d / META_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _commit(staging: Path, meta: dict) -> dict:
    """Write the item's metadata and move it into the chat in one rename."""
    try:
        (staging / META_FILE).write_text(json.dumps(meta), encoding="utf-8")
        os.rename(staging, _items_dir() / meta["id"])
    except FileNotFoundError:
        # Clear history removed .tmp/ while this was still arriving; it was
        # asked to delete everything, and this was part of everything.
        raise StoreError(409, "history was cleared while this was being sent")
    return meta


def _stage() -> tuple[str, Path]:
    item_id = _new_id()
    staging = _tmp_dir() / item_id
    staging.mkdir()
    return item_id, staging


def add_text(text: str) -> dict:
    # Leading and trailing blank lines only: indentation on a pasted block of
    # code is content, not padding.
    text = text.strip("\r\n")
    if not text.strip():
        raise StoreError(400, "nothing to send")
    if len(text) > MAX_TEXT_CHARS:
        raise StoreError(413, "text is too long")
    item_id, staging = _stage()
    meta = {"id": item_id, "created_at": _id_time(item_id)}
    if len(text) <= TEXT_LIMIT:
        meta.update(kind="text", text=text)
    else:
        data = text.encode("utf-8")
        (staging / BLOB_FILE).write_bytes(data)
        meta.update(
            kind="file", name=text_filename(text), size=len(data),
            type="text/plain; charset=utf-8",
        )
    return _commit(staging, meta)


class Upload:
    """One file arriving as a stream of chunks.

    Streamed straight into its staging directory rather than spooled through
    a temporary file elsewhere: everything an upload writes stays inside ROOT,
    so Clear history and the retention sweep can account for all of it.
    """

    def __init__(self, name: str | None, length: int | None,
                 width: int | None = None, height: int | None = None):
        if length is not None and length > MAX_FILE_BYTES:
            raise StoreError(413, f"file is larger than {MAX_FILE_BYTES // 1024 ** 2} MB")
        _tmp_dir()
        if shutil.disk_usage(ROOT).free < (length or 0) + MIN_FREE_BYTES:
            raise StoreError(507, "not enough free disk space on the host")
        self.name = clean_name(name)
        self.width, self.height = width, height
        self.id, self.staging = _stage()
        self.fh = (self.staging / BLOB_FILE).open("wb")
        self.size = 0
        self.head = b""

    def write(self, chunk: bytes) -> None:
        if not chunk:
            return
        self.size += len(chunk)
        if self.size > MAX_FILE_BYTES:
            raise StoreError(413, f"file is larger than {MAX_FILE_BYTES // 1024 ** 2} MB")
        if len(self.head) < SNIFF_BYTES:
            self.head += chunk[: SNIFF_BYTES - len(self.head)]
        self.fh.write(chunk)

    def finish(self) -> dict:
        self.fh.close()
        if self.size == 0:
            self.abort()
            raise StoreError(400, "empty file")
        meta = {
            "id": self.id, "created_at": _id_time(self.id),
            "name": self.name, "size": self.size,
        }
        image = sniff_image(self.head)
        if image:
            meta.update(kind="image", type=image)
            # The client measures the picture before sending it, so the chat
            # can reserve its space before the bytes arrive and the list does
            # not jump as images load in above the bottom.
            if self.width and self.height:
                meta.update(width=self.width, height=self.height)
        else:
            guessed = mimetypes.guess_type(self.name)[0]
            meta.update(kind="file", type=guessed or "application/octet-stream")
        try:
            return _commit(self.staging, meta)
        except StoreError:
            self.abort()
            raise

    def abort(self) -> None:
        self.fh.close()
        shutil.rmtree(self.staging, ignore_errors=True)


def list_items() -> list[dict]:
    """Every item still within the retention period, oldest first."""
    prune()
    items = []
    for d in sorted(_items_dir().iterdir()):
        if not ID_RE.match(d.name):
            continue
        meta = _read_meta(d)
        if meta is not None:
            items.append(meta)
    return items


def item_file(item_id: str) -> tuple[Path, dict]:
    d = _item_dir(item_id)
    meta = _read_meta(d)
    blob = d / BLOB_FILE
    if meta is None or not blob.is_file():
        raise StoreError(404, "item has no file")
    return blob, meta


# --------------------------------------------------------------- deletion

def prune() -> int:
    """Delete every item older than the retention period. Returns how many.

    Also sweeps staging directories nothing has touched in a day — uploads a
    crash or a restart abandoned.
    """
    cutoff = _now() - get_settings()["retention_days"] * 86400
    removed = 0
    for d in _items_dir().iterdir():
        if ID_RE.match(d.name) and _id_time(d.name) < cutoff:
            shutil.rmtree(d, ignore_errors=True)
            removed += 1
    for d in _tmp_dir().iterdir():
        try:
            stale = d.stat().st_mtime < _now() - STALE_TMP_SECONDS
        except OSError:
            continue
        if stale:
            shutil.rmtree(d, ignore_errors=True) if d.is_dir() else d.unlink(missing_ok=True)
    return removed


def sweep_tmp() -> None:
    """At boot nothing can be mid-upload, so every staging entry is debris."""
    shutil.rmtree(ROOT / TMP_NAME, ignore_errors=True)


def clear() -> int:
    """Delete every item and every file the store holds, except the settings.

    The items directory is renamed out of the way first, so a list running
    alongside sees either the whole history or none of it, never half.
    Returns how many items were removed.
    """
    removed = 0
    items = ROOT / ITEMS_NAME
    if items.is_dir():
        doomed = ROOT / f".clearing-{secrets.token_hex(4)}"
        os.rename(items, doomed)
        removed = sum(1 for d in doomed.iterdir() if ID_RE.match(d.name))
    for p in ROOT.iterdir():
        if p.name == SETTINGS_NAME:
            continue
        if p.is_dir() and not p.is_symlink():
            shutil.rmtree(p)
        else:
            p.unlink(missing_ok=True)
    return removed


# --------------------------------------------------------------- settings

def get_settings() -> dict:
    days = DEFAULT_RETENTION_DAYS
    try:
        stored = json.loads((ROOT / SETTINGS_NAME).read_text(encoding="utf-8"))
        value = int(stored.get("retention_days", days))
        if 1 <= value <= MAX_RETENTION_DAYS:
            days = value
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    return {"retention_days": days}


def set_retention(days: int) -> dict:
    """Change how long items are kept. Shortening it deletes anything already
    past the new limit straight away rather than at the next sweep."""
    if not 1 <= days <= MAX_RETENTION_DAYS:
        raise StoreError(400, f"keep items between 1 and {MAX_RETENTION_DAYS} days")
    ROOT.mkdir(parents=True, exist_ok=True)
    tmp = ROOT / f".{SETTINGS_NAME}.tmp"
    tmp.write_text(json.dumps({"retention_days": days}), encoding="utf-8")
    os.replace(tmp, ROOT / SETTINGS_NAME)
    return {"retention_days": days, "removed": prune()}
