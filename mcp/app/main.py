"""The ASGI app: the MCP endpoint at /api/mcp, behind one pre-shared key.

oauth2-proxy lets this path through without a Google login (Claude's servers
have no Google cookie), so the key check here is the only thing between the
public Funnel URL and the user's tasks and notes.
"""
import hmac
import os

from mcp.server.transport_security import TransportSecuritySettings
from starlette.responses import JSONResponse

from .server import mcp

PATH = "/api/mcp"


def _presented(headers: dict[bytes, bytes]) -> bytes:
    """The key from X-API-Key, or from Authorization: Bearer.

    Claude's connector dialog can send either, so whichever is picked works.
    """
    if key := headers.get(b"x-api-key"):
        return key.strip()
    scheme, _, key = headers.get(b"authorization", b"").partition(b" ")
    return key.strip() if scheme.lower() == b"bearer" else b""


class RequireKey:
    """Same contract as the sync endpoints: 403 until a key is configured."""

    def __init__(self, app, key: str):
        self.app = app
        self.key = key.strip().encode()

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":  # lifespan
            return await self.app(scope, receive, send)
        if not self.key:
            refusal = JSONResponse({"detail": "MCP_TOKEN is not set on this node"}, 403)
        elif not hmac.compare_digest(_presented(dict(scope["headers"])), self.key):
            refusal = JSONResponse({"detail": "missing or wrong API key"}, 401)
        else:
            return await self.app(scope, receive, send)
        await refusal(scope, receive, send)


app = RequireKey(
    mcp.streamable_http_app(
        streamable_http_path=PATH,
        # One request, one JSON answer: nothing is kept between calls, so a
        # restart never strands a client and no proxy has to pass a stream.
        stateless_http=True,
        json_response=True,
        # The SDK's Host/Origin allowlist protects keyless servers on localhost
        # from a malicious web page. Every request here needs the key, and the
        # host name differs per path in (Funnel, LAN, tailnet).
        transport_security=TransportSecuritySettings(
            enable_dns_rebinding_protection=False
        ),
    ),
    os.environ.get("MCP_TOKEN", ""),
)
