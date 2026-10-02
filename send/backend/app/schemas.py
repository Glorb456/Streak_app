from pydantic import BaseModel, Field

from . import store


class TextCreate(BaseModel):
    # Over store.TEXT_LIMIT characters it becomes a .txt file; this cap only
    # keeps one paste from being a disk-filling request.
    text: str = Field(..., max_length=store.MAX_TEXT_CHARS)


class RetentionUpdate(BaseModel):
    retention_days: int = Field(..., ge=1, le=store.MAX_RETENTION_DAYS)
