"""Who gets in, and that all they can change is adding a task."""
import asyncio

import httpx2
import pytest

from app.main import PATH, RequireKey
from conftest import KEY, MCP, with_client

INIT = {
    "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "test", "version": "0"},
    },
}
ACCEPT = {"Accept": "application/json, text/event-stream"}


@pytest.mark.parametrize("headers", [
    {},
    {"X-API-Key": "wrong"},
    {"X-API-Key": ""},
    {"Authorization": "Bearer wrong"},
    {"Authorization": KEY},  # no scheme
    {"Authorization": f"Basic {KEY}"},
])
def test_refused_without_the_key(headers):
    assert httpx2.post(MCP, json=INIT, headers=ACCEPT | headers).status_code == 401


def test_key_in_the_url_is_not_accepted():
    r = httpx2.post(MCP, json=INIT, headers=ACCEPT, params={"token": KEY, "api_key": KEY})
    assert r.status_code == 401


@pytest.mark.parametrize("headers", [
    {"X-API-Key": KEY},
    {"Authorization": f"Bearer {KEY}"},
])
def test_accepted_with_the_key(headers):
    r = httpx2.post(MCP, json=INIT, headers=ACCEPT | headers)
    assert r.status_code == 200
    assert r.json()["result"]["serverInfo"]["name"] == "streak"


def test_no_key_configured_refuses_everything():
    async def never(scope, receive, send):
        raise AssertionError("reached the server")

    async def go(headers):
        transport = httpx2.ASGITransport(app=RequireKey(never, ""))
        async with httpx2.AsyncClient(transport=transport, base_url="http://t") as http:
            return (await http.post(PATH, headers=headers)).status_code

    assert asyncio.run(go({})) == 403
    assert asyncio.run(go({"X-API-Key": ""})) == 403


def test_only_create_task_is_marked_as_a_write():
    tools = with_client(lambda c: c.list_tools()).tools
    assert {t.name for t in tools} == {
        "get_overview", "list_tasks", "get_habits", "list_notes", "read_note", "search",
        "create_task",
    }
    for t in tools:
        reads = t.name != "create_task"
        assert t.annotations.read_only_hint is reads, t.name
        assert t.annotations.idempotent_hint is reads, t.name
        assert t.annotations.destructive_hint is False, t.name
        assert t.description and t.title
