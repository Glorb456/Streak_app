from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from .. import store
from ..schemas import RetentionUpdate, TextCreate

router = APIRouter(prefix="/api/send", tags=["send"])

# Served bytes are never rendered as a page on this origin: nosniff stops a
# browser second-guessing the type, and sandbox strips script from anything
# opened directly. A download's type comes from its name, so without these a
# file called x.html would be one click from running here.
FILE_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
}


def _run(fn, *args):
    """Translate the store's StoreError into the matching HTTP response, so
    every rule (limits, ids, disk space) stays in store.py."""
    try:
        return fn(*args)
    except store.StoreError as e:
        raise HTTPException(e.status, e.detail)


def _dimension(value: str | None) -> int | None:
    """An image side length as the client measured it, or None. Only a layout
    hint, so anything implausible is dropped rather than refused."""
    try:
        n = int(value) if value else 0
    except ValueError:
        return None
    return n if 0 < n <= 100_000 else None


# Plain `def` routes run in the threadpool, so a long directory scan or a big
# rmtree never stalls the upload streaming on the event loop.

@router.get("/items")
def list_items():
    return {
        "items": _run(store.list_items),
        "retention_days": store.get_settings()["retention_days"],
    }


@router.delete("/items")
def clear_items():
    return {"removed": _run(store.clear)}


@router.post("/text")
def send_text(body: TextCreate):
    return _run(store.add_text, body.text)


@router.post("/files")
async def send_file(request: Request, name: str = "", w: str | None = None, h: str | None = None):
    """Take one file as the raw request body, streamed straight to disk.

    Raw rather than multipart: nothing has to be parsed or spooled to a temp
    file outside the store first, the size limit is enforced while the bytes
    arrive, and the client's XHR can report progress on the body itself. The
    name rides in the query string because a header can't carry UTF-8.
    """
    # Known up front for every browser upload, which lets an oversized file
    # or a full disk be refused before a byte of it is sent.
    raw_length = request.headers.get("content-length")
    try:
        length = int(raw_length) if raw_length else None
    except ValueError:
        raise HTTPException(400, "bad content-length")
    upload = _run(store.Upload, name, length, _dimension(w), _dimension(h))
    try:
        async for chunk in request.stream():
            upload.write(chunk)
        return upload.finish()
    except store.StoreError as e:
        upload.abort()
        raise HTTPException(e.status, e.detail)
    except BaseException:
        # A dropped connection mid-upload: nothing half-sent stays on disk.
        upload.abort()
        raise


@router.get("/items/{item_id}/file")
def get_file(item_id: str, inline: bool = False):
    path, meta = _run(store.item_file, item_id)
    # Only a sniffed image is ever shown in the page; everything else —
    # including the .txt a long message became — is a download.
    show = inline and meta.get("kind") == "image"
    headers = dict(FILE_HEADERS)
    # An id never names different bytes, so an image the chat has drawn once
    # need not cross the network again. Downloads are kept out of caches:
    # they were saved on purpose, and that copy is the user's to keep.
    headers["Cache-Control"] = (
        "private, max-age=604800, immutable" if show else "private, no-store"
    )
    return FileResponse(
        path,
        media_type=meta.get("type") or "application/octet-stream",
        filename=meta.get("name") or "file",
        content_disposition_type="inline" if show else "attachment",
        headers=headers,
    )


@router.get("/settings")
def get_settings():
    return store.get_settings()


@router.put("/settings")
def update_settings(body: RetentionUpdate):
    return _run(store.set_retention, body.retention_days)
