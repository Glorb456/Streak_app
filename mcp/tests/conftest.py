"""Fixtures for the end-to-end suite (see docker-compose.test.yml).

Data goes in through the real task and notes APIs and comes back out through a
real MCP client. Every test starts with no tasks, no habits and no notes.
"""
import asyncio
import json
import time

import httpx2
import pytest
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

TASKS = "http://backend:8000/api"
NOTES = "http://notes-backend:8000/api/notes"
MCP = "http://mcp:8000/api/mcp"
KEY = "test-key"


@pytest.fixture(scope="session", autouse=True)
def services_up():
    for url in (f"{TASKS}/health", f"{NOTES}/health", MCP):
        for _ in range(120):
            try:
                httpx2.get(url)
                break
            except httpx2.HTTPError:
                time.sleep(0.5)
        else:
            raise RuntimeError(f"{url} never came up")


@pytest.fixture
def api():
    with httpx2.Client(timeout=10) as http:
        for t in http.get(f"{TASKS}/tasks", params={"start": "1970-01-01", "end": "9999-12-31"}).json():
            http.delete(f"{TASKS}/tasks/{t['id']}")
        for h in http.get(f"{TASKS}/daily").json():
            http.delete(f"{TASKS}/daily/{h['id']}")
        for s in http.get(f"{NOTES}/tree").json():
            for p in s["pages"]:
                http.delete(f"{NOTES}/pages/{p['id']}")
            if not s["sticky"]:
                http.delete(f"{NOTES}/sections/{s['id']}")
        yield http


def with_client(fn, headers=None):
    """Run fn(client) against the server over HTTP, the way Claude does."""

    async def go():
        async with httpx2.AsyncClient(
            headers=headers or {"X-API-Key": KEY}, timeout=30
        ) as http:
            async with Client(streamable_http_client(MCP, http_client=http)) as client:
                return await fn(client)

    return asyncio.run(go())


@pytest.fixture
def call(api):
    """call("tool", **args) -> the decoded JSON result."""

    def _call(name, **args):
        result = with_client(lambda c: c.call_tool(name, args))
        assert not result.is_error, result.content
        return json.loads(result.content[0].text)

    return _call


@pytest.fixture
def call_error(api):
    """Like call, for a tool that should fail: returns its message."""

    def _call(name, **args):
        result = with_client(lambda c: c.call_tool(name, args))
        assert result.is_error
        return result.content[0].text

    return _call
