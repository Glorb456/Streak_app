# Streak Send

A chat window with nobody else in it, for moving text and files between your
own devices: type on the phone, open it on the desktop, and the other way
round. It is a panel inside the task app, opened from the green half of the
dock at the bottom of the screen. It sits behind the same Google login and
shares nothing else with the task app: it has its own API and its own
storage, and no database.

```
send/
  backend/              FastAPI over a directory of files, in the streak_send volume
frontend/src/send/      the panel: SendPanel.jsx, SendHeader.jsx, Composer.jsx,
                        Message.jsx, chat.js (pure, tested), api.js, send.css
```

Until 2026-11 Send was a third app with its own `send-frontend` container at
`/send/`. That address now redirects to `/?send`, which opens the task app
with the panel open (so does **Launch Streak Send** in Streak Notes).

The panel is mounted with the task app and stays mounted while closed: the
chat loads with the page, and a draft or an upload in flight survives closing
it. It polls only while open, and refreshes the moment it is opened. On a
phone it fills the screen above the dock; on a desktop it is a 380 px message
window hung above the dock in the bottom-right corner, which an outside click
leaves open (× or Escape inside it closes it).

## What it does

- **Text up to 200 characters is a bubble.** Links in it are clickable.
- **Longer text becomes a `.txt` file**, named after its opening words, and
  shows as that file with a download icon. The composer says so once you go
  past 200. Characters are counted the way Python counts them (code points),
  so 200 emoji are still a bubble.
- **Images are drawn in the chat** (PNG, JPEG, GIF, WebP, AVIF). Tapping one
  opens it full size, where it can be saved. The bytes decide what an image
  is; the name and the type the browser sent are ignored. A file called
  `photo.png` that is really HTML is a download. SVG is always a download,
  because it can carry script. HEIC is too, because only Safari can draw it
  (an iPhone's photo picker normally converts to JPEG anyway).
- **Any other file is its name and a download icon.** The whole name is
  shown, wrapped if needed, because a truncated name can hide the extension.
  Downloads keep their original name, UTF-8 included.
- **Sending:** the + button (several files at once is fine), paste a
  screenshot into the message box, or drop files on the panel.
  Files upload one at a time in the order they were picked, each with a
  progress bar. Enter sends on a desktop (Shift+Enter for a new line). On a
  phone, Return is a new line and the arrow sends.
- **It stays current.** While the panel is open the list polls every 5 s, so
  something sent from the phone shows up on the desktop within a few seconds.

The gear menu holds the other controls: **Clear history** (asks first) and
**Change clear time**.

## Storage and deletion

```
/data/                     the streak_send named volume
  items/<id>/meta.json     kind, time, and the text or name/size/type
  items/<id>/blob          the file's bytes (a short text has none)
  .tmp/<id>/               an item still arriving
  settings.json            {"retention_days": 7}
```

- **Ids begin with the creation time** in milliseconds, so the directory
  listing is already in chat order, and the retention sweep can judge an
  item's age without opening it.
- **An item is built in `.tmp/` and renamed into `items/`**, so nobody ever
  sees half of one. Anything left in `.tmp/` by a crash is swept at boot, and
  any staging entry older than a day is swept as well.
- **Retention:** 7 days by default, 1–365 via Change clear time. Expired
  items are deleted from disk (not just hidden) when the list is read and
  every 10 minutes in the background. Shortening the clear time deletes what
  is already past the new limit at once, and the app says how many items
  that is before saving.
- **Clear history** deletes every item and every staged upload. Only
  `settings.json` is left, so the clear time survives.
- **There are no other copies.** Send is not part of the multi-node sync or
  the encrypted buddy snapshots, so it lives only on the machine it was sent
  to. Uploads stream through nginx unbuffered (`proxy_request_buffering
  off`) and downloads with `proxy_max_temp_file_size 0`, so nginx never
  writes a copy to its own temp files. The backend streams the body straight
  into the volume rather than through a spooled temp file. One exception
  lives outside the host: a browser may keep an image it has displayed in its
  cache (`private, max-age=604800`). File downloads are `no-store`.
- The volume is a named volume, not a bind mount like the notebook. These are
  short-lived files rather than documents to browse, and a named volume needs
  no directory in the checkout and no matching uid. To look inside it:
  `docker compose exec send-backend ls -R /data`.

On a backup node or a buddy mirror, Send starts empty and holds only what is
sent while that node is the one being used. The mirror runs it only because
the shared nginx config routes to it.

## Limits

- One file: 1 GiB (`MAX_FILE_BYTES`). nginx's `client_max_body_size` for
  `/api/send/` is 1025m, just above that, so an oversized file gets the
  store's readable message instead of nginx's error page.
- Free disk: an upload that would leave the host with less than 1 GiB free is
  refused with a 507 (`MIN_FREE_BYTES`). The volume shares a disk with
  Postgres, and a full disk would take the task app down too.
- One text message: 5 million characters.
- File names are cut to 120 characters, keeping the extension. Path parts,
  control characters and `\ / : * ? " < > |` are stripped. The name is
  metadata only; on disk the file is always `blob`.

## Security notes

- Served files carry `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: sandbox`. Everything except a sniffed image is
  `Content-Disposition: attachment`, even when the client asks for inline,
  so an uploaded HTML file can never run on this origin.
- Ids from the wire must match `^[0-9]{13}[0-9a-f]{8}$`. That check is the
  only way a request can name something on disk.
- Like the other two apps, `:3000` on the LAN is unauthenticated on purpose,
  so anyone on the wifi can read and send here. The Funnel path is behind
  Google.

## API

All under `/api/send`, behind oauth2-proxy like the rest of `/api`.

| Method | Path | |
|---|---|---|
| GET | `/items` | `{items: [...], retention_days}`, oldest first; sweeps expired items first |
| DELETE | `/items` | Clear history → `{removed}` |
| POST | `/text` | `{text}` → the item (`kind: text`, or `kind: file` over 200 characters) |
| POST | `/files?name=&w=&h=` | the raw file as the body → the item. `w`/`h` are optional image dimensions measured by the client, so the bubble is sized before the image loads |
| GET | `/items/{id}/file[?inline=1]` | the bytes; inline only for an image |
| GET / PUT | `/settings` | `{retention_days}`; PUT answers `{retention_days, removed}` |
| GET | `/health` | `{ok: true}` |

Uploads are a raw body rather than multipart. Nothing has to be parsed or
spooled first, the size limit is enforced while the bytes arrive, and the
client's XHR can report progress on the body itself.

## Tests

```bash
# Backend — 39 tests against a real tmp directory
cd send && docker compose -f docker-compose.test.yml up --build \
    --abort-on-container-exit --exit-code-from backend-tests

# Frontend — 23 tests (day separators, timestamps, link detection, image
# sizing, the 200-character rule), part of the task frontend's suite
docker run --rm -v "$PWD/frontend":/app -w /app node:20-alpine npx vitest run src/send
```

The panel keeps everything it can test in `frontend/src/send/chat.js`, which
is pure: no DOM, no network.
