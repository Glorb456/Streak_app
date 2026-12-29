from fastapi import APIRouter, Depends, HTTPException

from .. import db, history
from ..schemas import HistoryStep

router = APIRouter(tags=["history"])


async def _step(undo: bool, source: str, entry: int | None):
    word = "undo" if undo else "redo"
    try:
        async with history.transaction() as conn:
            done = await history.step(
                conn, undo, "claude" if source == "claude" else None, entry
            )
    except history.Stale as e:
        # It can't be applied any more, so the app steps over it: left on top,
        # it would block every older change. Claude's request must not cost the
        # user their own Ctrl+Z, so there it stays.
        if source == "app":
            await db.pool().execute(db.sql("history_drop"), e.entry)
        raise HTTPException(409, f"changed again since, so there is no way to {word} it")
    if done is None:
        raise HTTPException(404, f"nothing to {word}")
    return done


# `entry` picks one change by id (the Undo button on a "deleted" message means
# that delete, whatever has happened since). Without it: the latest.
@router.post("/undo", response_model=HistoryStep)
async def undo(entry: int | None = None, source: str = Depends(history.source)):
    return await _step(True, source, entry)


@router.post("/redo", response_model=HistoryStep)
async def redo(entry: int | None = None, source: str = Depends(history.source)):
    return await _step(False, source, entry)
