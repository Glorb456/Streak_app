"""Fixtures for the Streak Send API tests.

Like Streak Notes, the store is a directory rather than a database, so each
test gets a real empty one: what is under test is exactly which files exist
on disk afterwards — Clear history's whole promise is about that — and a
mocked filesystem would test nothing.
"""
import pytest
from fastapi.testclient import TestClient

from app import store
from app.main import app


@pytest.fixture(autouse=True)
def root(tmp_path, monkeypatch):
    root = tmp_path / "send"
    root.mkdir()
    monkeypatch.setattr(store, "ROOT", root)
    yield root


@pytest.fixture
def client(root):
    with TestClient(app) as c:
        yield c


class Clock:
    """A settable stand-in for time.time, so retention can be tested in
    days without waiting for any."""

    def __init__(self, start=1_790_000_000.0):
        self.t = start

    def __call__(self):
        return self.t

    def advance(self, days=0, seconds=0):
        self.t += days * 86400 + seconds


@pytest.fixture
def clock(monkeypatch):
    c = Clock()
    monkeypatch.setattr(store, "_now", c)
    return c


@pytest.fixture
def upload(client):
    def _upload(data: bytes, name="file.bin", **params):
        return client.post("/api/send/files", params={"name": name, **params}, content=data)
    return _upload


@pytest.fixture
def files_on_disk(root):
    """Every file under the store root, as relative paths."""
    return lambda: sorted(str(p.relative_to(root)) for p in root.rglob("*") if p.is_file())
