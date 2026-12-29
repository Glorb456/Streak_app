# Streak MCP server

Lets Claude read your Streak data from the host (tasks, daily habits and the
streak, and the notebook) and add, edit and delete calendar tasks. It works with
Claude Duet and any other Claude app
that takes a custom connector (claude.ai, the desktop and phone apps, Claude
Code).

```
Claude's servers ──https──> Tailscale Funnel ──> oauth2-proxy ──> nginx ──> mcp ───────> backend ──> Postgres
                                              (no Google login             │       └─> notes-backend ──> notebook
                                               on /api/mcp only)     checks MCP_TOKEN
```

It reads the live data on every call. Nothing is copied, cached or stored.

## What Claude can do

| Tool | Returns |
| - | - |
| `get_overview` | Today's tasks and habits, the streak, unfinished older tasks, the next 7 days |
| `list_tasks` | Tasks between two dates, optionally by status or category |
| `get_habits` | Each habit's schedule, and how often it was done or missed |
| `list_notes` | Notebook sections and pages, with previews |
| `read_note` | One page in full |
| `search` | Tasks and pages containing some text |
| `create_task` | Adds one task, with optional day (default today), notes and category; returns it as saved |
| `update_task` | Changes one task's text, day, notes, category or done state; returns it before and after |
| `delete_task` | Deletes one task; returns it as it was |
| `undo` | Takes back the last change Claude made with the three tools above; repeat to go further back |

The last four are the only tools that change anything, and they only reach
calendar tasks: habits, categories, settings and notes are read-only here.
Changes sync to your other nodes like any made in the app, and can be undone for
a day: Claude can undo its own, never yours, and Ctrl+Z
in the app undoes either. Consider keeping edits and deletes on "ask first" in
Claude's connector settings all the same.
Hand-drawn pages are listed but have no text to
read. Streak Send is not exposed.

## Turn it on

Do this on the **host**, the node the others sync to.

1. Add to `.env`, next to `docker-compose.yml`:

   ```bash
   COMPOSE_PROFILES=mcp
   MCP_TOKEN=          # paste the output of: openssl rand -hex 32
   MCP_TIMEZONE=America/New_York
   ```

2. Rebuild. This briefly restarts the app:

   ```bash
   docker compose up -d --build frontend oauth2-proxy mcp
   ```

3. Check it from outside. `401` means it is up and refusing strangers. `502`
   means the `mcp` container isn't running, and `403` means `MCP_TOKEN` is empty.

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' https://<your-funnel-host>/api/mcp
   ```

4. In Claude, go to **Customize > Connectors**, then **Add > Add custom
   connector**:
   - **URL**: `https://<your-funnel-host>/api/mcp` (no trailing slash)
   - **Sign-in**: **API key**, with the `MCP_TOKEN` value, sent as
     **Authorization: Bearer** or **x-api-key**. If there is no API key option,
     choose **No sign-in** and add a request header `x-api-key` with the token.

   Connectors belong to your Claude account.

For Claude Code, on any machine that can reach the host:

```bash
claude mcp add --transport http streak https://<your-funnel-host>/api/mcp \
    --header "X-API-Key: <MCP_TOKEN>"
```

## Security

- **The key is the only lock.** Google login can't cover this path, because
  Claude's servers can't sign in as you. Anyone with the key can read every task
  and note, and add, change or delete tasks, so use a long random one and keep it out of the URL.
- **To revoke it**, change `MCP_TOKEN` and run `docker compose up -d mcp`. Claude
  doesn't let you edit a connector's key, so remove the connector and add it
  again.
- **What Claude reads leaves your machine.** Anything a tool returns is sent to
  Anthropic as part of the conversation.
- To turn it off, remove `COMPOSE_PROFILES=mcp` from `.env` and run
  `docker compose rm -sf mcp`. (With the profile gone, a plain `up -d` leaves the
  running container alone.)

## Limits

- Only the host is reachable. If it is down, Claude can't read anything; it does
  not fail over to a backup.
- A host managed by the companion app has its `.env` rewritten on install,
  update and role change, which drops these lines. Add them again afterwards.

## Tests

```bash
cd mcp
docker compose -f docker-compose.test.yml up --build \
    --abort-on-container-exit --exit-code-from mcp-tests
```

These run the real server against the real task and notes backends.
