import asyncio
import logging
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI

from . import store
from .routers import send

log = logging.getLogger("streak-send")

# How often expired items are swept when nobody has the app open. Opening it
# sweeps too, so this only bounds how long an expired file outlives its
# retention period on a quiet day.
PRUNE_EVERY = 600


async def _pruner():
    while True:
        try:
            await asyncio.to_thread(store.prune)
        except Exception:
            log.exception("retention sweep failed")
        await asyncio.sleep(PRUNE_EVERY)


@asynccontextmanager
async def lifespan(app: FastAPI):
    store.ROOT.mkdir(parents=True, exist_ok=True)
    store.sweep_tmp()
    task = asyncio.create_task(_pruner())
    yield
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


app = FastAPI(title="Streak Send API", lifespan=lifespan)

app.include_router(send.router)


@app.get("/api/send/health")
async def health():
    return {"ok": True}
