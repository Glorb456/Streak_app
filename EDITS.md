# Streak — edits (applied)

All edits from the test pass have been applied and are covered by tests.
Status: **35 passed** (backend) · **27 passed** (frontend), 0 xfail.

## Running the tests

```bash
# Backend (spins up a throwaway Postgres, no local python needed)
cd streak_app
docker compose -f docker-compose.test.yml up --build \
    --abort-on-container-exit --exit-code-from backend-tests

# Frontend (pure logic: dates + streak tint)
docker run --rm -v "$PWD/frontend":/app -v /app/node_modules \
    -w /app node:20-alpine sh -c "npm install && npm test"
```

---

## Bug fixes

1. **`PUT /categories/{id}` on a missing id → 404** (was 500 via `dict(None)`).
   `routers/categories.py` now null-checks and raises `HTTPException(404)`.
   Guarded by `test_categories.py::test_update_missing_returns_404`.

2. **`PUT /daily/{id}` on a missing id → 404** (was 500). Same fix in
   `routers/daily.py`. Guarded by `test_daily.py::test_update_missing_returns_404`.

3. **Completion for a non-existent daily task → 404** (was 500). `routers/daily.py`
   catches `asyncpg.ForeignKeyViolationError`. Guarded by
   `test_daily.py::test_completion_for_missing_daily_task_is_4xx`.

6. **Task create with a bad `category_id` → 400** (was 500). Same FK handling in
   `routers/tasks.py`. Guarded by `test_tasks.py::test_create_with_bad_category_is_4xx`.
   (Categories have no FK, so `POST /categories` needed no change.)

## Feature / hygiene edits

4. **A soft-deleted daily task can be reactivated.** `DailyTaskIn` gained
   `active: bool = True`; `daily_tasks_update.sql` now sets `active`; the
   update route passes it through. Guarded by
   `test_daily.py::test_soft_deleted_task_can_be_reactivated`.

5. **Completions of inactive daily tasks are no longer served.**
   `daily_completions_range.sql` joins `daily_tasks` and filters `d.active`.
   Guarded by `test_daily.py::test_completions_of_soft_deleted_task_are_excluded`.

7. **`/api/settings` no longer leaks the internal `seeded` flag.**
   `routers/settings.py` filters `INTERNAL_KEYS`. Guarded by
   `test_seed.py::test_seed_settings`.

8. **`dayTint` extracted to a pure, testable helper.** Moved from the closure in
   `components/Calendar.jsx` to `src/streaks.js` (Calendar now imports it).
   Covered by `src/streaks.test.js`: all-done→green, today-never-red, and the
   1/3 · 2/3 · >2/3 red thresholds.

---

## Test assets added this pass
- `docker-compose.test.yml`, `backend/pytest.ini`, `backend/tests/*`
- `frontend/src/dates.test.js`, `frontend/src/streaks.test.js`
- `vitest` dev-dep + `test` script in `frontend/package.json`

Backend tests run against a **real** Postgres (the app's behaviour lives in the
`.sql` files), resetting to a freshly-seeded baseline before each test so they
are order-independent.

---

# Feature pass — icon, hide-done, weekday schedules, delete fix, notes expansion

Status: **52 passed** (backend) · **48 passed** (frontend), 0 xfail.

## 1. App icon: favicon + iOS home-screen web app

`frontend/public/streak.png` was wired up only as a raw 1024×1024 favicon, so
browsers rescaled a 100 KB image for a 16px slot and iOS gave a home-screen
bookmark a page screenshot instead of an icon.

- **`frontend/scripts/make_icons.py`** (new) generates the icon set with Pillow;
  ImageMagick is not installed on the host. Note **`Image.LANCZOS`, not
  `Image.Resampling.LANCZOS`** — the enum does not exist in Pillow 9.0.1.
  Outputs are **committed on purpose**: `frontend/Dockerfile` copies `public/`
  wholesale, so `vite build` stays a pure copy and no build step is added. The
  script is not copied into the image.
- Outputs: `public/icons/icon-{16,32,48,152,167,180,192,512}.png`,
  `icon-{192,512}-maskable.png` (artwork inset to the 80% safe zone so Android
  can circle-crop it), plus `public/favicon.ico` and `public/apple-touch-icon.png`
  at the root, where iOS probes directly. Re-saving also drops the source's
  stray Photoshop EXIF block.
- The source is opaque RGB (white artwork on black), which is what Apple wants:
  iOS composites transparency onto black and applies its own rounded-rect mask,
  so the icons are deliberately full-bleed squares with no pre-rounding.
- **`frontend/public/manifest.webmanifest`** (new) — `display: standalone`,
  `#191919` theme/background, all four icons. `orientation` deliberately
  omitted so iPad isn't locked to portrait.
- **`frontend/index.html`** — icon/apple-touch/manifest links and the Apple
  standalone metas. `crossorigin="use-credentials"` on the manifest link is
  **load-bearing**: manifests are fetched with credentials omitted by default,
  so behind oauth2-proxy an anonymous request 302s to Google and iOS silently
  falls back to a plain bookmark named after `<title>`.
- **`frontend/nginx.conf`** — nginx's bundled `mime.types` has no `.webmanifest`
  entry, so the manifest was served as `application/octet-stream`. An exact-match
  location sets `default_type application/manifest+json` (which wins precisely
  because the extension is unknown).
- **`docker-compose.yml`** — `--skip-auth-route` for the manifest, `/icons/`,
  `favicon.ico` and `apple-touch-icon.png`. iOS fetches the home-screen icon
  from contexts (share sheet, springboard) that don't carry the session cookie.
  Verified the app root still 302s and `/api` still 401s.
- **`styles.css`** — `viewport-fit=cover` plus `black-translucent` draws content
  under the notch, so `.app` picks up `env(safe-area-inset-*)` padding (`0px`
  off iOS, so desktop is unaffected), and `html, body` get an explicit dark
  background — `.app` carries its colour inline, so iOS rubber-band overscroll
  was exposing white.
- **`App.jsx`** syncs the `theme-color` meta to `settings.background_color`,
  which the static manifest can't know about.

### Known iOS behaviour, documented rather than fixed
- An installed home-screen app has a **cookie jar separate from Safari**, so the
  first launch after install needs one Google login inside the app. With
  `--cookie-expire=720h` and refresh off, expect a re-login roughly monthly.
- The OAuth hop navigates off-scope to `accounts.google.com`. iOS 16.4+ handles
  this in an in-app browser that returns on the callback; older iOS can strand
  the session in Safari. Fallback: log in once in Safari at the Funnel URL, then
  re-add to the home screen.
- **Install from the Funnel URL, not `:3000`** — the LAN path bypasses auth and
  the install would then only work at home.
- **No service worker, deliberately.** Add-to-Home-Screen doesn't need one and it
  would fight both the 5 s poll and oauth2-proxy's 302s. Don't add
  `vite-plugin-pwa` later.

## 2. Hide-completed toggle

New `hide_completed` setting (`'1'`/`'0'` — the key/value store is string-only,
so no migration), toggled from a button beside Sync.

- **`App.jsx`** filters once into `visibleTasks` and passes it to both `Calendar`
  and `DayTaskList`, which is what makes one change cover desktop and mobile and
  automatically corrects `Calendar.jsx`'s week-height calculation. The task open
  in the modal is exempt, or checking it off yanks the card out from under the
  modal. Save is optimistic, matching `toggleDaily`.
- Sync and the toggle are wrapped in `.topbar-left` so `.topbar` keeps three
  flex children and the month nav stays centred.
- On mobile both buttons drop to their glyph, and `.month-nav` padding is
  tightened to buy back exactly the width the toggle costs — at 320px the row
  needs 308px, the same as before the toggle existed. (It already overflowed a
  320px viewport by 20px; that is unchanged, and ≥360px is clear.)
- Only calendar tasks are hidden. The daily bar always shows every habit so the
  streak stays readable.

## 3. Recurring daily tasks by day of week

`daily_tasks.days_mask INT NOT NULL DEFAULT 127` — bit 0 = Monday … bit 6 =
Sunday, matching `DAY_NAMES`, the Monday-first week and Python's
`date.weekday()`, so no index translation is ever needed. Added via
`ADD COLUMN IF NOT EXISTS` in `001_schema.sql` (which re-runs every boot), so
existing rows default to every-day and behaviour is unchanged until a toggle is
touched. Verified on the live database: 65 tasks and 119 completions intact.

- `daily_tasks_{list,create,update}.sql` carry the column; `DailyTask` /
  `DailyTaskIn` gain it, with `Field(127, ge=0, le=127)`. A mask of `0` is
  allowed and **parks** a task — due on no day, required by no streak.
- **`daily_streak_counts.sql` is now schedule-aware.** It previously counted any
  completion of an active task; since the endpoint only compares counts, a
  completion recorded on a day a task wasn't scheduled would stand in for a
  *different* task that genuinely was due. Guarded by
  `test_streak.py::test_completion_on_an_unscheduled_day_does_not_count`.
  Note `EXTRACT` returns `numeric` on PG14+, so the `::int` cast is required.
- **`get_streak` rewritten**: the required count now varies per day, so it reads
  the active tasks' masks instead of one global total. **A day with nothing
  scheduled carries the streak through** rather than breaking it — that is the
  one-line `if not required: return True`, pinned by
  `test_day_with_nothing_scheduled_does_not_break_streak`.
- **Two guards that did not exist before.** The old loop was implicitly bounded
  because `total >= 1`; with the vacuous rule, every task parked at mask 0 makes
  every day satisfied and the backward walk runs to date underflow. `if not
  any(masks)` is the load-bearing early return and `day >= start` bounds the walk
  to the 400-day window actually fetched. Regression test:
  `test_all_tasks_parked_means_zero` — it hangs rather than fails without them.
- `daily_tasks_count_active.sql` deleted; it went dead with the rewrite.
- **`dates.js`** gains `weekdayIndex`, `scheduledOn` and `EVERY_DAY`. Tasks with
  no mask count as every-day, which is why all nine existing `streaks.test.js`
  cases still pass untouched. Uses `??` and never `||` — `0` is a real value.
- **`dayTint`** scores only the tasks scheduled that day and returns `null` when
  none are. Consequence: an unscheduled day is **untinted** while still counting
  toward the streak, so a neutral gap can sit inside a green run. Neutral is
  deliberate — green would over-claim "you did everything".
- **`DailyBar`** filters by weekday *before* the 5-card cap (moved out of
  `App.jsx`), so a light day still fills the bar. With >5 tasks the bar now shows
  the first 5 *scheduled* rather than the first 5 by position; the settings title
  says so. A day with nothing due renders a muted "Nothing scheduled" chip
  instead of vanishing, which would jump the calendar.
- **`SettingsMenu`** gains a 7-button M/T/W/T/F/S/S row per task. `updateDaily`
  must send `days_mask` on **every** edit — PUT replaces the whole record, so an
  omitted mask silently resets the schedule to 127. Pinned by
  `test_update_without_days_mask_resets_to_every_day`.

## 4. Bug fix: deleting a task threw a client-side error

**Cause.** Clicking Delete fired two competing requests at the same row:
`mousedown` moved focus off the auto-focused `.desc-input` (or a notes
textarea) → `focusout` → `applyLive()` → `PUT /api/tasks/{id}`; then `click` →
`removeTask` → `DELETE /api/tasks/{id}`. When the DELETE committed first the PUT
matched zero rows, `tasks.py` returned 404, and `liveUpdateTask`'s catch popped
a blocking `alert("Saving failed: PUT /tasks/N -> 404")` right after the task
correctly disappeared. Intermittent, because the PUT usually won by a few ms.
This turned visible rather than silent when PUT-on-missing-row was hardened from
500 to 404 in the previous pass (bug fixes 1-2 above); nothing then taught the
client to stop writing to a row it was simultaneously deleting.

- **The fix**: `onMouseDown={(e) => e.preventDefault()}` on the Delete button —
  the pattern already used in `NotesEditor.jsx` — so no blur-save ever fires.
- **Defence in depth**: a `deleting` ref makes `applyLive` a no-op once a delete
  starts, covering keyboard activation.
- **A second, separate bug**: `removeTask` had no `try/catch`, unlike every
  sibling in `App.jsx`. A failed delete (offline, backend down) produced an
  unhandled rejection — no message, and `setModal(null)` never ran, so the modal
  stuck open. It now alerts and keeps the modal open so it's clear the task
  survived.
- **Latent hazard closed**: `req` in `api.js` called `res.json()`
  unconditionally. Every handler returns a body today, but switching one to
  `204` would break all three delete calls with "Unexpected end of JSON input".

Verified end-to-end: with the description dirtied and focused, Delete now emits
a lone `DELETE` with no trailing `PUT` and zero 404s in the backend log.

## 5. Notes expand on focus, two-stage dismissal

Notes were capped at 220px with `overflow-y: auto` — a small scrolling window
inside a larger one. Focusing them now expands them into the tab panel's space.

- `.modal.notes-expanded .notes-editor` drops the cap and uses `flex: 0 1 auto`:
  `flex-basis: auto` sizes the box to its content, `flex-grow: 0` stops short
  notes ballooning, and `flex-shrink: 1` lets it yield once the modal hits
  `max-height` — unblocked because `min-height` is an explicit `96px` rather than
  `auto`. The existing `overflow-y: auto` then produces a scrollbar *only* at
  that point. `.cat-grid`/`.mini-cal` hide while focused; the tab row stays so
  returning to the picker is one click. `overflow-y` must stay on
  `.notes-editor` — `position: sticky` resolves against the nearest scrolling
  ancestor, so the toolbar would otherwise slide over the description input.
- `.modal` also gained `max-height: 82dvh` so it tracks the shrinking viewport
  on mobile.
- **Two-stage backdrop dismissal** keys off `document.activeElement`, not React
  state: `mousedown` fires *before* `focusout`, so during a backdrop click the
  state hasn't caught up but the DOM is already authoritative. First click blurs
  the notes and returns; the second closes. A backdrop click while the
  *description* is focused closes immediately — the rule is specific to notes.
- **The reflow trap (this one is subtle).** Collapsing the notes moves `.tabs`
  and `.modal-actions` up by ~280px, so a `mousedown` on Close would shift the
  button out from under the pointer and `mouseup` would land elsewhere —
  **no `click` event at all**. Close, Delete, Cancel, Save and both tab buttons
  therefore carry `onMouseDown={(e) => e.preventDefault()}`, and blur explicitly
  where dismissal is also wanted. If one of these buttons ever turns flaky, it
  is a missing `preventDefault`, not a state bug.
- **`NotesEditor`** now containment-checks `relatedTarget` on focusin/focusout.
  These bubble, so the old bare `onBlur` fired `applyLive()` on every hop
  between two lines — one redundant PUT per line change. Its `pendingFocus`
  effect also became `useLayoutEffect`: merging the last line unmounts the
  focused textarea, and with `useEffect` the focus gap spans a paint, causing a
  visible collapse-and-re-expand flicker.

## Test assets added this pass
- `backend/tests/test_daily.py` — 7 `days_mask` cases, including the
  full-replace trap.
- `backend/tests/test_streak.py` — 4 schedule cases, including the
  infinite-loop regression test.
- `frontend/src/dates.test.js` — `weekdayIndex` and `scheduledOn`.
- `frontend/src/streaks.test.js` — `dayTint` under weekday schedules.

**Features 4 and 5 are not covered by the suites.** The frontend tests are
pure-logic by design (no jsdom, no testing-library — adding them would break the
"zero deps beyond react" property), and both features are interaction
behaviours. They were verified against the running app with an ad-hoc Playwright
script (38 checks: focus expansion, two-stage dismissal, the reflow trap,
hide-done on desktop and mobile, weekday filtering, and delete-without-alert).
That script is not committed; re-verify by hand using the checks in this section
if the modal is touched again.

---

# Layout pass — iOS focus zoom, wide two-column task modal

## 6. iOS zoomed the page in every time the notes were tapped

Tapping a notes line in the home-screen web app blew the viewport up until the
page was roughly the size of one note line, with a pinch as the only way back.

**It was never a focus-management bug.** Mobile Safari zooms in whenever a
focused text field computes to **under 16px**, scaling the viewport until that
field fills the width, and it does not zoom back out on blur. `.notes-line
textarea` was `14px`. This is also why it only started with the line-based
editor: the old notes were one tall `<textarea>` about as wide as the modal, so
"zoom until the field fills the width" was nearly a no-op. Each line is now its
own one-row `<textarea>`, so the same rule had something tiny to zoom to — which
is exactly the "screen becomes the size of the notes field" symptom.

So keeping the notes visually focused without focusing them would not have
helped, and could not work anyway: the field has to hold focus to receive
typing. The fix is the font size.

- New `@media (pointer: coarse), (hover: none)` block at the end of
  `styles.css` puts every text-entry control at `16px`. `hover: none` rides
  along because the two queries disagree on a tablet with a trackpad attached;
  a desktop matches neither and keeps the smaller type.
- **The other offender was `.panel-row input` at `13px`** — the streak-emoji,
  category-name and daily-task-name fields in the settings dropdown all zoomed
  the same way. Swept the whole app: **21 text-control instances across 8 app
  states, 0 now under 16px.**
- The bare `input`/`textarea`/`select` selectors are the net for anything added
  later; the class selectors exist only to out-specify the smaller rules above
  and depend on being later in the file.
- Deliberately **not** `maximum-scale=1` / `user-scalable=no` in `index.html`:
  that suppresses the same symptom by disabling intentional pinch-zoom too.

## 7. Desktop: notes beside the pickers, not on top of them

The modal was `520px` wide on any screen, so a desktop window was mostly
backdrop, and feature 5 above had focused notes *hide* the category/calendar
picker — a reasonable trade at phone width, pure loss at desktop width.

At `>=820px` the modal is `min(1040px, 94vw)` / `90dvh` and splits in two:
notes fill the left column, **both** pickers stack in a `380px` column on the
right, and the tab row is dropped because there is nothing left to switch.

- **`display: contents` on the three new wrappers** (`.modal-body`,
  `.modal-notes`, `.modal-picker`) is what keeps this from touching phones. Off
  the wide layout the wrappers leave the box tree entirely, so `.modal` is once
  again the *direct* flex parent of `.notes-editor`, `.tabs` and the panels —
  which both the feature-5 expansion sizing and the 12px modal gap depend on.
  The narrow layout is therefore unchanged, not re-implemented.
- **Both panels are always mounted now**, with `tab` only setting a `shown`
  class that `.cat-grid:not(.shown)` acts on. Conditional rendering would have
  thrown the tab state away on every resize across the breakpoint.
- `.modal .modal-notes .notes-editor` drops the `220px` cap and takes the column
  height in *both* focus states. It beats `.modal.notes-expanded .notes-editor`
  on source order, not weight — keep it last in the file.
- **The feature-5 reflow trap does not apply here, and that is load-bearing**:
  because the notes no longer resize on focus, nothing moves out from under the
  pointer. The picker buttons still got `onMouseDown={keepFocus}`, for a
  different reason — they now sit beside *live* notes, and blurring would fire
  an `applyLive()` PUT immediately followed by the button's own. Same save,
  twice.

## Verification

`npm test` still passes 48/48, but these are interaction and layout behaviours
and the frontend suite is pure-logic by design (see the note above). Verified
against the running app with an ad-hoc Playwright script — **44 checks**:

- iPhone 13: `pointer: coarse` matches, every modal and settings-panel field
  >=16px, plus the 21-control/8-state sweep.
- iPhone 13 regressions: tab row present, one panel at a time, notes still
  expand on focus and still hide both pickers, two-stage backdrop dismissal,
  and Close still fires with the notes focused (the reflow trap).
- 1440x900: modal 1040px wide and 715px tall, both pickers visible and to the
  right of the notes, notes column 588px tall, **zero movement of the pickers
  when the notes take focus**, a mini-day click that keeps notes focus and still
  persists, and a note edit that round-trips to the backend.
- 700x900: single-column fallback returns, and the tab selection survives a
  resize up to two columns and back down.
- Desktop keeps its `14px` notes — the touch guard does not leak.

That script is not committed; re-verify by hand from this list if the modal or
any text field is touched again.

---

# Ordering pass — manual task order within a day

## 8. Schema: `tasks.position`

`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS position INT NOT NULL DEFAULT 0`,
added to `init/001_schema.sql` alongside the existing `days_mask` migration, so
it applies on the next startup and is a no-op after that. `tasks_list_range`
now orders by `due_date, position, id`.

**The `id` tiebreaker is the whole migration story.** Every row that predates
the column sits at the `0` default, so an existing database falls straight back
to creation order — exactly the order it displayed before. Covered by
`test_rows_without_a_position_keep_id_order`, which reaches past the API to
`UPDATE tasks SET position = 0`, since no endpoint can produce that state.

**Signed, and not a dense 0..n counter.** A new task takes
`MIN(position) - 1` for its day (`tasks_create.sql`), which puts it on top
without renumbering the day — one statement, so it cannot half-apply. Days that
are never dragged just drift negative, which nothing cares about. Only
`tasks_reorder` normalises a day back to `0..n-1`.

## 9. `PUT /api/tasks/reorder`

Takes `{due_date, ids}` and rewrites that day from the array order via
`unnest($2::int[]) WITH ORDINALITY`, then returns the day as it now stands.

- **Whole-day, not per-task**, so a reorder is one statement and a half-applied
  ordering is not a state the API can produce.
- **`WHERE ... AND t.due_date = $1` is a guard, not a filter.** Ids for another
  day — or for no task at all — match nothing and are skipped, so a tab that is
  one poll out of date can only ever renumber the day it was looking at. Two
  tests cover this directly.
- **Declared before `/tasks/{task_id}`.** Routes match in definition order and
  `{task_id}` is an `int`, so the other order would match `"reorder"` against it
  and answer with a 422. If this endpoint ever starts 422-ing, that is why.
- Moving a task to another day (`tasks_update`) drops it at the top of the new
  day, the same place a new task lands. Both sides of the `CASE` read the
  pre-update snapshot, so `due_date` there is the *old* value.

## 10. Drag to reorder — `useDragOrder`

`src/useDragOrder.js`, ~140 lines, no new dependencies (the "zero deps beyond
react" property still holds).

- **Pointer events, not HTML5 drag-and-drop**, which has never fired on iOS
  Safari — the platform this was asked for. One code path covers mouse, touch
  and pen.
- **The list is never reordered in the DOM mid-drag.** Geometry is frozen at
  `pointerdown` and each row is offset with a transform written straight to the
  node. That does two things: the rects the drop index is derived from can't
  shift underneath the pointer, and React never re-renders during a drag, so a
  sync can't interrupt one. Transforms are cleared and the new order committed
  in the same `pointerup`; React 18 flushes that before paint, so the rows never
  flash back through the old order.
- **Target slot is computed by counting**, not hit-testing — how many other
  frozen rows sit above the dragged row's centre. That stays defined when the
  pointer runs off either end of the list.
- **5px threshold** before a press becomes a drag, so tap-to-edit and
  double-click-to-edit survive a wobble; `wasDragged()` then swallows the click
  that `pointerup` still emits, which would otherwise open the task just dropped.
- `pointercancel` unwinds cleanly — it is the *normal* exit when the browser
  claims the gesture for a scroll, not an error path.
- **The 5 s poll is paused during a drag**, for the same reason an open modal
  pauses it: a refresh landing mid-drag would swap the rows out from under the
  pointer.

### Where the drag surface is
- **Mobile** (`DayTaskList`): a ☰ handle, rightmost in the row and outside the
  category chip. `touch-action: none` on it is load-bearing — without it Safari
  claims the gesture as a scroll and `pointermove` never arrives.
- **Desktop** (`Calendar`): the whole card. It only renders above 640px, where
  the pointer is a mouse and edit is a *double* click, so there is no competing
  gesture — and no ☰, keeping the desktop UI as it was. Each day gets its own
  `DayCards` component because the hook can't be called from inside the day loop.
- **`display: none` on `.drag-handle` at base**, not just outside the phone
  query, so it stays hidden if `.day-list` is ever shown wider.

### The bug the tests missed and the screenshot caught
The handle's three bars rendered at **width 0**: Chrome's UA stylesheet sets
`align-items: flex-start` on `<button>`, so the zero-width spans never
stretched. `isVisible()` passed the whole time because the *button* had a box.
Fixed with an explicit `align-items: stretch`, and the test now asserts the bars
themselves have real width and a painted colour.

## 11. `#00c0ab` on the first task of today

`firstTaskIdOn(visibleTasks, todayIso())` in `tasks.js`, recomputed every
render — nothing is stored on the task, so the colour follows a drag, a delete,
a new task or a date change with no extra bookkeeping.

- Derived from the **visible** list, so `hide done` retiring the top task
  promotes the next one rather than stranding the colour on a hidden row.
- The rule lives **last in `styles.css`** on purpose: `.task-card.first-today`
  and `.task-card.done` have equal weight, so source order is what puts the
  highlight over the grey completed background. A completed first task keeps its
  strikethrough and filled circle but wears the teal — being today's next thing
  is the more useful signal. Flip the two rules if that judgement is wrong.

## 12. `hide done` and partial reorders

A drag only rearranges rows the user can see, but the endpoint renumbers a whole
day — so a bare visible list would leave hidden done tasks on stale positions
that resurface when `hide done` goes off. `applyVisibleOrder` deals the visible
ids back into the slots the visible tasks held and leaves everything else where
it was, and the *whole* day is what gets sent.

## Verification

- **Backend: 64 passed** (was 51), 13 new in `test_tasks.py` covering
  top-insertion, per-day scoping, reorder idempotency, the stale-id guard,
  position survival across an ordinary update, the cross-day move, and the
  migration-compat claim.
- **Frontend: 73 passed** (was 48), 25 new in `src/tasks.test.js` for
  `orderTasks` / `moveItem` / `applyVisibleOrder` / `firstTaskIdOn`.
- **Ad-hoc Playwright, 35 checks** — the drag itself is an interaction, so it is
  not in the pure-logic suite: mouse drag on the desktop calendar, a *real*
  touch drag on mobile via CDP `Input.dispatchTouchEvent`, the 3px wobble that
  must not reorder, no leftover transforms after a drop, tap- and
  double-click-to-edit still working afterwards, the handle's geometry and bars,
  the teal moving on drag and on delete, exactly one highlighted row, and a
  reorder under `hide done` leaving the hidden task in its middle slot.
  Re-verify by hand from this list if the drag or the ordering is touched again.

---

## Multi-node sync: backups, failover, buddy backup (2026-08-26)

Redundancy pass: every machine now runs this same stack with a role from
`.env` (`host` / `backup` / `mirror`), merging two-way so the app keeps
working through a host outage and reconciles afterwards. **Backend: 82
passed** (20 new in `tests/test_sync.py`) · **Notes: 78 passed** (11 new in
`tests/test_filesync.py`) · **Frontend: 73 passed**, builds clean. Verified
live with two full stacks: seed/pull convergence, both directions, notes
files, an outage with queued writes, a forced two-sided edit conflict, its
restore propagating back, deletion tombstones, and token auth.

- **Schema** (`backend/app/sql/init/003_sync.sql`): every replicated row
  gains a global `uid` + `updated_at` (kept honest by a touch trigger that a
  sync import bypasses via `SET LOCAL streak.sync`), hard deletes are
  recorded in `sync_deletions`, merge losers in `sync_conflicts`, per-peer
  watermarks in `sync_peers`. Backup/mirror nodes skip the seed (`db.py`) so
  seeded rows arrive from the host under the host's uids.
- **Sync core** (`backend/app/sync.py`, `routers/sync.py`): export/import by
  uid, last-writer-wins with conflict logging when both sides changed since
  the watermark; FKs travel as `*_uid`, serial ids never leave a node. The
  engine loop (backup: ~30 s, mirror: ~10 min) pulls then pushes against the
  host. Machine routes live under `/api/sync/peer/*` behind a pre-shared
  `X-Sync-Token` (the only routes oauth2-proxy skips); status/conflicts stay
  behind Google.
- **Notes sync** (`backend/app/notesync.py`, `notes/.../routers/sync.py`):
  rsync-shaped — manifest with sha256 + mtimes (writes preserve mtime),
  tombstones recorded on delete *and rename* (renamed targets get an
  explicitly-later mtime; file clocks are coarser than `time.time()`),
  concurrent edits keep the loser as a "(conflict …)" copy.
- **Frontend**: `failover.js` walks the configured origin chain (Settings →
  Backups & failover; cached in localStorage) top-down and stops at the first
  live node; `public/sw.js` is a shell-only, network-first service worker so
  the PWA can open while its origin is down (never touches /api, /oauth2,
  /notes); ⚠ badge + `ConflictsModal.jsx` is the bare-bones resolver.
- **Buddy backup**: `docker-compose.mirror.yml` runs a friend's full stack
  beside your own, locked to *their* Google allowlist (host serves, can't
  log in); mirrors only from the owner's host. Alternative encrypted mode:
  the host pushes AES-256-GCM snapshots to `/api/sync/peer/blob` (buddy
  stores ciphertext only), restored by `scripts/restore_blob.py`.
- **Windows companion** (`companion/`): Electron tray app that clones/updates
  the stack from GitHub (daily + on demand), manages Docker, shows the web
  app in a native window, and installs buddy mirrors from two pasted files.

---

## 2026-09-06 pass: bug fixes + five features

### Bug fixes

1. **Failed task save no longer disappears silently.** `App.jsx`'s `saveTask`
   had no error handling: with the server unreachable, Save rejected as an
   unhandled promise, the modal stayed open and nothing said why. It now
   alerts, resyncs, and keeps the modal (and the typed text) open.
2. **Double-submit guard on task creation.** Enter-then-click (or a doubled
   Enter) could POST the same new task twice; `TaskModal.jsx` now ignores
   saves while one is in flight.
3. **Notes app: rename failures are surfaced.** `renamePage` in
   `notes/frontend/src/App.jsx` swallowed errors (e.g. a 409 filename
   collision); it now shows the banner and refreshes the tree.

### Features

1. **Enter saves a new task** (`TaskModal.jsx`): Enter in the description
   field of a new task saves and closes; on an existing task it commits the
   live edit (blur).
2. **Today is blue in the reschedule mini-calendar** (`TaskModal.jsx`,
   `.mini-day.today`); the dark-red selected due date still wins when both.
3. **First-run tour** (`components/Onboarding.jsx`): four short cards on
   first open (per-browser, `localStorage` `streak.onboarded.v1`),
   reopenable via Settings → "Show intro tour".
4. **Cyberpunk skin** (Settings → "Cyberpunk skin", setting
   `cyberpunk_skin='1'` so it follows the account): scoped `.app.cyberpunk`
   overrides — near-black grid ground, signal-red accents, cyan for
   today/next-task, angular clipped buttons, mono uppercase chrome. The
   sticky-notes pad deliberately keeps its leather-and-paper look.
5. **Note-page icon** (`components/NoteIcon.jsx`): a small Notion-style page
   glyph after the task text on calendar cards and the mobile day list when
   the task's notes field has non-whitespace content.

Verified: frontend vitest 73/73 passed; both frontends build clean. Backend
untouched.

## 2026-09-06 pass: drawing input overhaul (Streak Notes)

### Fixes

1. **Palm rejection rebuilt** (`notes/frontend/src/components/DrawingPage.jsx`):
   the single `gestureRef` meant a palm touching down mid-stroke *replaced* the
   active pen gesture — the stroke's ink vanished uncommitted and the palm
   started panning the page. Finger pans now live in their own `panRef`, so a
   touch can never steal the pen's gesture. A touch is rejected outright (for
   its whole lifetime) when the pen is down, when the pen was active within
   600 ms (the pause between characters is when a writing hand shifts), when
   its contact patch is palm-sized (>34 CSS px), or when it isn't the first
   touch. A pen-down cancels any palm-started pan — the pen always wins.
2. **Toolbar no longer "highlights redo" while handwriting**: touch
   pointer-downs on the stage are now `preventDefault`ed (rejected palms
   included), so they can't synthesize mouse/click/focus events on the toolbar
   behind the hand; toolbar buttons prevent default on pointerdown so a tap
   never leaves one focused (`DrawToolbar.jsx`); the toolbar is
   `user-select: none` so a stray double-tap can't text-select the ⟳ glyph;
   and `.tool:hover` only applies under `@media (hover: hover)` so the
   highlight can't stick on touch (`styles.css`).
3. **No more Copy / Look Up popping near the title**: with the toolbar
   unselectable, stray palm double-taps moved up to the next selectable text —
   the topbar's page title and the rename input. The topbar is now
   `user-select: none` / `-webkit-touch-callout: none` (chrome, not content),
   and the drawing page's `.md-title` input applies the same palm test as the
   canvas on touch pointer-downs (pen recently active, palm-sized patch, or a
   stroke in flight ⇒ `preventDefault`), so a resting hand can't focus it —
   a deliberate pencil or fingertip tap still renames.

### Behaviour

1. **Streak Notes opens on the first non-sticky section**
   (`notes/frontend/src/App.jsx`): the app-owned Sticky Notes section is
   skipped when picking a default section (on load and after a section
   delete), unless it's the only section.

Verified: notes frontend vitest 98/98 passed; build clean. Backend and task
app untouched.

## 2026-09-08 pass: Linux companion (Ubuntu / Debian / Mint)

### Companion (`companion/`)

1. **Cross-platform main process** (`main.js`): the Windows-only assumptions
   are gone. Install-folder default is `C:\Streak` on Windows and `~/Streak`
   elsewhere; the settings page reads it from `config:get` instead of
   hardcoding. The Docker check now runs `docker info` + `docker compose
   version` and reports *why* Docker isn't usable — not installed, daemon
   stopped, user not in the `docker` group (the classic Linux first-run
   failure), or compose v2 plugin missing — with the exact command to fix
   it, per platform.
2. **Reachable without a tray.** GNOME hides tray icons unless the
   AppIndicator extension is on (Ubuntu ships it; stock Debian GNOME doesn't),
   so the app window now has a **Companion** menu bar (hidden until Alt) with
   the same items as the tray menu, tray creation is wrapped in try/catch, and
   the app is single-instance (`requestSingleInstanceLock`): relaunching from
   the app grid raises the existing window instead of adding a second tray
   icon and update timer. The tray and menu share one `controlItems()` list.
3. **Linux login autostart**: a Settings checkbox (Linux only) writes/removes
   `~/.config/autostart/streak-companion.desktop`, launching the companion
   with the new `--hidden` flag (stack up + tray, no window). `Exec` points
   at the AppImage, the installed binary or `electron .` depending on how
   it's running. Not offered on Windows, where Docker Desktop's own
   start-at-sign-in covers it.
4. **Packaging** (`package.json`): `dist:linux` builds a `.deb` (Ubuntu /
   Debian / Mint — the targets this is built for) and an AppImage.
   `build/icons/` holds a 16–512 px hicolor set generated from
   `build/icon.png`; `build/linux-after-install.sh` is electron-builder's
   stock postinst plus a fix for Ubuntu 24.04+ / Mint 22+: their AppArmor
   restriction on unprivileged user namespaces breaks Chromium's namespace
   sandbox, and the stock script's `unshare` probe runs as root so it never
   notices — when `apparmor_restrict_unprivileged_userns=1` the setuid
   `chrome-sandbox` is used instead. `.deb` recommends `git`. Version bumped
   to 1.1.0; `homepage` added (fpm refuses to build a deb without one).
5. **GitHub workflow** (`companion-release.yml`, now "Build Streak
   Companion"): a `linux` job on ubuntu-latest beside the Windows one, both
   uploading run artifacts (`streak-companion-windows`,
   `streak-companion-linux`); a `release` job gathers both into a single
   GitHub Release on `companion-v*` tags.
6. **Docs**: `companion/README.md` rewritten for both platforms — a Linux
   requirements section with a Docker-Engine-from-Docker's-apt-repo recipe
   that works unchanged on Ubuntu, Debian and Mint (Mint has no repo of its
   own; the script maps it to its Ubuntu base via `UBUNTU_CODENAME`, LMDE to
   Debian), the `docker` group step, Tailscale, why no auto-login trick is
   needed on Linux (Docker Engine starts at boot; every container is
   `restart: unless-stopped`), per-platform download/install table, source
   build commands, and a *Linux notes* section (GNOME tray, AppImage sandbox
   on 24.04, file locations, permission-denied fix). Main README's
   backups section now says Windows *and* Linux.

Verified: `.deb` + AppImage built with electron-builder 25.1.8 / Electron
33.4.11 in a `node:20` container (host has no node); deb inspected — control
metadata, 7 icon sizes, postinst with the AppArmor fallback, desktop entry;
packaged binary booted under Xvfb. Not tested on a real Ubuntu 24.04 desktop
session (this machine is 22.04, kernel 5.15) — the AppArmor path is from the
documented Chromium/Electron behaviour there, not observed.

---

## 2026-09-19 pass: Notion-style task modal

The open-task modal kept its shape — title row, notes, picker column, action
row — but the two pieces that read least like a document were rebuilt.

1. **Title** (`.desc-input`): 26 px / 30 px on wide screens, bold, still
   left-aligned (not centred), placeholder now "Untitled". The underline is
   `transparent` until the field is focused, so a resting modal reads as a
   page rather than a form. The iOS 16 px focus-zoom guard had `.desc-input`
   in its blanket 16 px list, which would now *shrink* the title on touch
   devices; it was pulled out and given `.modal-header .desc-input { 26px }`
   in the same block, specific enough to beat the bare `input` selector. The
   header check circle grew to 22 px to sit beside the bigger type
   (`:not(.checked)` on the ring colour so the done state keeps its green).
2. **Category is a dropdown** (`CategorySelect` in `TaskModal.jsx`): the 4×n
   grid of square colour tiles is gone. The category and the deadline are now
   Notion property rows — icon + label on the left, value on the right — and
   the category value is a chip that opens a searchable menu (filter field,
   "Select a category", coloured option chips with a ✓ on the current one, and
   a "Clear category" footer). Enter picks the first match.
   The menu closes on an outside mousedown **in the capture phase, with
   `stopPropagation()`**: React's listeners sit on the app root, below
   `document`, so the same click can't also reach the backdrop and close the
   whole modal. Escape closes it and returns focus to the trigger. On open it
   calls `scrollIntoView({ block: 'nearest' })`, which does nothing unless the
   surrounding column clipped it.
3. **Tabs removed**: with the category down to one row there is nothing to tab
   between, so the properties and the mini calendar are both always on screen
   in either layout, and the `tab` state, `.tabs`, `.cat-grid`, `.cat-tile`
   and the `:not(.shown)` hiding rule went with them. Expanded notes now hide
   `.modal-props` + `.mini-cal` (was `.cat-grid` + `.mini-cal`). The cyberpunk
   skin follows: square menu, monospace uppercase property labels, red hover,
   and its `.desc-input` underline moved to `:focus`.

Verified: `npm run build` and the 73 frontend unit tests pass in
`node:20-alpine`; the modal was rendered from the real stylesheet in headless
Firefox at 1200 px and 420 px, menu open and closed, plain and cyberpunk.

---

## 2026-09-19 pass: sync status menu

Prompted by a change that "didn't show up": the live containers had been
running the 2026-09-06 frontend image for thirteen days, and nothing in the
app could say so. The sync button now carries the answer.

1. **Split control** (`SyncMenu.jsx`): the Sync button still syncs on click;
   a caret beside it opens a status panel. Both halves are tinted by the
   connection state, so the topbar shows trouble before the panel is opened.
2. **State machine** (`syncstate.js`, tested in `syncstate.test.js`):
   `offline` → `cached` → `stale`/`down` → `connecting` → `ok`, worst first.
   `cached` — "Cached by browser, unable to connect" — is the one that needed
   new plumbing: `public/sw.js` now drops a timestamped `/__served-from-cache`
   marker in its shell cache whenever it answers a *navigation* from that
   cache, and `shellcache.js` reads the marker once at boot and consumes it,
   so it can only ever describe the current page load. `App.jsx` tracks
   `lastSyncAt` / `syncError` off the existing 5 s poll to drive the rest.
3. **Panel contents**: state headline and explanation, last update, whether
   the page came from the server or the browser cache, auto-refresh state,
   last error; then the peer-sync block for a node with a `SYNC_ROLE` (role,
   upstream host, upstream reachability, last peer sync, last peer error) or
   "single node — peer sync is off"; a shortcut into the ⚠ conflict resolver;
   the build stamp; and `Sync now`, which also pokes `POST /sync/now` on a
   node that has a sync role.
4. **Build stamp + update check**: `vite.config.js` defines `__BUILD_ID__`
   (build timestamp), shown in the panel footer. While the panel is open it
   fetches `/` with `cache: 'no-store'` and compares the hashed entry bundle
   named there with the one this tab is running (`import.meta.url`); a
   mismatch offers "The server has a newer build than this tab — reload",
   which deletes the shell cache and reloads. That is exactly the state this
   pass started from, now visible from inside the app.

Also corrected in `CLAUDE.md`: the live deployment does **not** run from a
different checkout. Its compose labels point at this directory; the project
is just named `streak_app`. Source edits are invisible until
`docker compose up -d --build frontend`.

Verified: 88 frontend unit tests pass (15 new); the panel was rendered from
the real stylesheet in headless Firefox in both the healthy and the
cached-and-offline state; the rebuilt container serves the new bundle, the
new `sw.js` and a build stamp matching the image.

## 2026-09-23 pass: CLAUDE.md swept against the code

Documentation only — no app code changed. Every claim in `CLAUDE.md` was
checked against the source, and the gaps a later agent would trip over were
filled in.

**Corrections**

1. **"Everything runs behind one nginx + oauth2-proxy" was misleading.**
   `frontend` publishes `3000:80` on every interface and that path bypasses
   oauth2-proxy entirely; oauth2-proxy binds `127.0.0.1:4180` and only fronts
   the Tailscale Funnel path. Now stated explicitly as two access paths, one
   authenticated.
2. **"The only unauthenticated routes are `/api/sync/peer/*`" was wrong.**
   oauth2-proxy also skips `/api/notes/sync/`, `manifest.webmanifest`,
   `/icons/`, `favicon.ico` and `apple-touch-icon.png`.
3. **Frontend test description was incomplete** — `syncstate.test.js` was
   missing, and the notes frontend's own 98-test suite (markdown parser plus
   the whole drawing engine) was not mentioned at all, only its build.
4. **The `npm install` caveat for `notes/frontend` is stale**: both
   `node_modules` trees currently carry their dev deps, so `npx vitest run`
   and `npm run build` work as-is. Kept as a fallback rather than a step.
5. **The notes backend test command needs `cd notes` first** (its build
   context is `./backend`); "same pattern" was not enough to run it.
6. **Settings keys were listed as two examples.** The real set is
   `background_color`, `cyberpunk_skin`, `failover_origins`,
   `hide_completed`, `streak_emoji`, plus internal `seeded` filtered out of
   `GET /settings`.

**Added**

- Encrypted buddy snapshots (`blob_job`, AES-256-GCM, `BLOB_KEEP`,
  `scripts/restore_blob.py`) — previously undocumented entirely.
- `docker-compose.mirror.yml` (project `streak_mirror`, port 3100).
- That `SYNCED_TABLES` covers four tables only; completions, settings and
  deletions have hand-written export/import blocks, and `sync_conflicts` /
  `sync_peers` never sync.
- The 10 s watermark `SLACK`, the NTP assumption, and why backup/mirror nodes
  skip the seed.
- Streak endpoint specifics: 400-day walk, unscheduled days carry the streak,
  and `daily_streak_counts.sql` excluding off-schedule completions.
- `tasks_reorder.sql`'s `due_date` guard, the `seeded`-flag seeding gate, and
  `GET /api/health`'s role in failover.
- Frontend: the 401-reload rule in `api.js`, `syncstate.js` as the tested
  state machine, the `__BUILD_ID__` / entry-asset comparison, the failover
  chain's strict ordering and `no-cors` probe, and the `streak-notes.tools.v1`
  localStorage key.
- Notes app: ids as base64url paths, etag-as-content-hash, the three-attempt
  409 merge loop, the rename/tombstone mtime ordering, the sticky section's
  403s and markdown-only rule, the size limits, magic-byte image sniffing,
  and a map of the five `draw/` modules.
- Test baselines, all re-run and green on this pass: backend **82**, notes
  backend **78**, task frontend **88**, notes frontend **98**.

---

## 2026-09-23 pass: mobile horizontal overflow

Two regressions from the 2026-09-19 pass, both showing up on a phone as the
same symptom — the layout shunted sideways with a bar of dead space down the
right edge. Measured in headless Firefox at 320/360/390 px against the real
stylesheet, before and after.

1. **The category dropdown was wider than the room it had.** `.prop-menu` was
   `left: 0; width: max(100%, 250px)` inside `.prop-value`, which is only what
   the 104 px label leaves — ~230 px at 390 px. So it hung 22 px past the
   modal. That alone would just be ugly, except `.modal` sets `overflow-y:
   auto`, and an overflow-y that isn't `visible` makes overflow-x compute to
   `auto` too: the modal quietly became a horizontal scroller. The menu's
   `scrollIntoView({ block: 'nearest' })` then scrolled it, because `inline`
   defaults to `'nearest'` as well — 36 px sideways, clipping the title, the
   notes and the Delete button, and the scroll stayed put after the menu
   closed. Now the menu hangs off the value's *right* edge with
   `max-width: min(320px, calc(100% + 112px))`, so it can grow leftwards
   across the label but never past the row; and the open-nudge is a hand-
   written vertical-only scroll (`scrollParent()` walks for the real scroller,
   since `display: contents` moves it between breakpoints).
2. **The sync caret pushed the topbar past the viewport.** `.topbar` is one
   non-wrapping row of content-sized buttons with no `min-width: 0`, so it
   refused to be narrower than its contents: a fixed 374 px. Adding the 25 px
   caret took it over the line — at 360 px the *document* measured 390 px
   wide, i.e. 30 px of horizontal page scroll with the avatar off the edge
   (it was 5 px before the caret, 70 px at 320 px). The groups now shrink,
   `.settings` opts out so the avatar stays round, and `.month-title` is the
   shock absorber: `min-width: 0` plus `nowrap`/`ellipsis`. To keep it from
   actually ellipsising, the mobile row also tightens its gaps and the caret's
   padding, and the month name renders abbreviated below 640 px (`.month-long`
   / `.month-short`, one shown at a time) — "Sep 2026" instead of a clipped
   "Septemb…". The cyberpunk skin sets the same title in spaced-out uppercase,
   so it gets a slightly smaller size there to fit the same slot.

After: the document is exactly viewport-wide at 320, 360 and 390 px, and the
open menu sits inside the modal with `scrollLeft` at 0 in both skins and both
modal layouts.

Verified: 88 frontend unit tests pass, `npm run build` is clean, and the
topbar and the open category menu were rendered from the real stylesheet in
headless Firefox at 320/360/390/1200 px, plain and cyberpunk.

---

# Sticky-notes pass — unreadable notes under the skin, and one launcher bar (2026-09-23)

## 1. Black blocks behind every quick note (bug)

With the cyberpunk skin on — which this deployment has (`cyberpunk_skin = '1'`)
— every line of a sticky note sat on a near-black panel, under the pad's own
dark ink on yellow paper. Unreadable, and not phone-specific; it was just as
broken on desktop.

`.cyberpunk .notes-editor { background: #0d0d11 }` was the culprit. The sticky
pad reuses the task modal's `NotesEditor` and undresses it with
`.sticky-editor { background: transparent }` — a single class, which the skin's
two-class rule outweighs. The skin's own header comment says the pad keeps its
leather-and-paper look on purpose, so the rule now steps around it:
`.cyberpunk .notes-editor:not(.sticky-editor)`.

Checked the rest of the skin for the same leak: `.cyberpunk .check-circle.checked`
is outweighed by `.sticky-editor .notes-line.check .check-circle.checked`
(4 classes to 3), and every other colour inside the pad is set explicitly, so
this was the only one.

## 2. The floating icon becomes a launcher bar

The drag-anywhere sticky-note FAB is gone. In its place, one `.sticky-launch`
button — yellow paper, the note icon, "Quick notes", a `+` — rendered in
**ordinary document flow** directly after `DayTaskList`:

- **Phone (≤640px):** a full-width bar under today's tasks.
- **641px and up:** the *same element*, `position: fixed` in the bottom-right
  corner at `calc(24px + env(safe-area-inset-*))`. One element in two layouts,
  so there is no second copy to keep in step.

Consequences, all in `StickyNotes.jsx`:

- Dropped: pointer-drag handlers, `clampPos`/`cornerPos`/`readPos`, and the
  `streak.sticky.pos.v1` localStorage key (the position is no longer the
  user's to choose). Removed from the key list in `CLAUDE.md`.
- The pad is anchored off the launcher's measured rect instead of the icon's
  stored coordinates. Measured in a **layout** effect so the pad is never
  painted in the fallback corner first. No scroll listener: only the desktop
  layout reads the anchor, and there the launcher is `position: fixed`.
- On a phone the pad is pinned to the bottom of the viewport rather than hung
  off the launcher — the launcher scrolls with the page there, so anchoring to
  it would fling the pad off-screen on the first scroll.
- **A tap outside now closes the pad.** This is load-bearing, not polish: the
  old floating icon sat *above* the pad and doubled as the close button, and a
  phone-sized pad covers the launcher. The launcher itself is excluded from the
  handler, or its own click would close and immediately reopen.
- `Onboarding.jsx` step 4 described "the floating notepad icon"; it now
  describes where the bar actually is in each layout.

## Verification

- `vitest run` (task frontend): **88 passed**, unchanged — nothing here has a
  unit test; `StickyNotes.jsx` exports only `titleOf`/`stamp`, neither touched.
- `npm run build` (task frontend): clean.
- Not rebuilt into the running `streak_app` stack — the live deployment still
  serves the previous bundle until `docker compose up -d --build frontend`.

---

# 2026-09-23 — Streak Notes: palm rejection, and pages that open when you make them

Three reports, all from an iPad: the Pencil "randomly highlights action icons"
while writing, the notebook opens on Quick notes, and a new page does not
become the page you are looking at.

## 1. Palm rejection off the canvas

The old guard was in two hand-written copies, one on the stage and one on the
page title, and nothing at all on the toolbar — which is where the reported
symptom was coming from. A resting hand landing on the bar picked a pencil or
fired undo, and iOS left the button lit afterwards.

Two things were wrong beyond the missing coverage:

- **The wrong event.** Both copies called `preventDefault()` on `pointerdown`.
  That does not stop the `click`, the focus, or the simulated `:hover` iOS
  synthesises from a touch — only cancelling `touchstart` does. The old guard
  was "preventing" events that were never the ones causing the highlight.
- **The wrong scope.** A React `onPointerDown` cannot stop a sibling's
  `onClick`: React's listeners all sit at the app root, so anything attached
  inside the tree is already too late.

Now: `notes/frontend/src/draw/palm.js` holds the decision as one pure
predicate, and `DrawingPage` installs it in both places that need it.

- **The canvas** keeps its own `pointerdown` test, now calling `isPalm()`.
- **Everything else** — toolbar, title, top bar, sidebar — is covered by
  native **capture-phase listeners on `document`**, which run before anything
  React would dispatch. They cancel `touchstart`, remember the refused
  `Touch.identifier`, and cancel that touch's `touchend` too, so a click
  Safari synthesises on release is matched to the touch that caused it rather
  than guessed at from a time window.

What counts as a hand:

- The pen tip is down, anywhere on the page.
- The pen tip was down recently — 700 ms on the canvas, 1200 ms on the chrome.
  The chrome waits longer because a refused pan is repeated and a stray undo
  is not. "Recently" now means **contact**, not sight: the old code stamped
  the clock on every pen `pointermove`, and a Pencil streams those the whole
  time it hovers, so merely holding the pen over the page would have locked
  touch out indefinitely. `e.buttons` gates it.
- The contact patch is wider than 34 CSS px, read from `Touch.radiusX/radiusY`.
  The old code read `PointerEvent.width/height`, which iOS pins at 1 — the
  size test had never once fired on the device it was written for.
- A gesture already has an owner, so this is a second contact.

Two asymmetries fall out of the event order:

- The Pencil raises touch events too, so stylus touches are skipped outright.
  Without that the gate reads its own pen `pointerdown` as "pen is down" and
  refuses every toolbar tap made with the pen — the fix would have broken the
  toolbar for the pen while fixing it for the palm.
- `pointerdown` fires *before* `touchstart`, so on the canvas the stage has
  already accepted a touch as a finger pan by the time iOS reports its width.
  A pan that turns out to be palm-sized is now retracted and the scroll put
  back, at most one frame late.

Belt and braces in CSS: `-webkit-tap-highlight-color: transparent` on the
toolbar and the title, so anything that does slip past at least does not flash
a grey box. `.tool.on` is the real feedback and survives it.

A stuck `penDown` would deaden every button on the page, so a pointer released
outside the window (`blur`) clears it.

## 2. A new page now opens, maximized

This was one bug wearing two hats, and the same bug behind the rename that
"bounced to the top of the section".

`App.jsx` runs a repair effect on every tree change that puts the selection
back on something that exists. Every mutation set the selection **and then**
refreshed the tree — two ticks, and in the render between them the id the
repair was judging did not exist yet, so it faithfully repaired it back to
whatever had been selected before. A created page was selected for one frame
and then dropped.

- The rule moved to `notes/frontend/src/selection.js` as a pure function, with
  tests.
- Every mutation now goes through one `mutate()` helper that runs the call,
  fetches the tree, and commits the tree and the selection in the **same
  synchronous block** so React batches them into a single render. That covers
  create, delete and rename for both sections and pages; `run()` is gone.
- Deleting a page no longer flashes the error banner: the old ordering could
  briefly re-select the page that had just been deleted and 404 fetching it.
- A new page also collapses the sidebar. It is made to be written in, and on
  an iPad the two lists cost a drawing about a third of the canvas. A new
  *section* keeps the sidebar — an empty section's next step is the `+ Page`
  button beside it.

## 3. Quick notes as the default

Already correct in source (`sections.find((s) => !s.sticky)`), so this one was
a live-deployment lag, not a code fix — the running container still serves the
bundle from before that change. It is now covered by a test in
`selection.test.js` so it cannot regress, and the rule keys off the server's
`sticky` flag rather than the section's name.

Also fixed the New page menu, which still described hand-drawn pages as a
"Blank canvas — placeholder for now".

## Verification

- `vitest run` (notes frontend): **117 passed** (was 98) — 11 new for
  `palm.js`, 8 for `selection.js`.
- `vitest run` (task frontend): **88 passed**, unchanged.
- Notes backend: **78 passed**, unchanged — nothing server-side moved.
- `npm run build`: clean for both frontends.
- Not rebuilt into the running `streak_app` stack. The palm fix cannot be
  tested from a browser until `docker compose up -d --build frontend`, and
  a tab already open keeps its old bundle until reloaded.

# 2026-09-23 — Escape closes the task modal

Escape inside a task view now does exactly what the primary button does:
**Close** for an existing task (`applyLive()` then dismiss, since edits to an
existing task are already live) and **Save** for a new one, so a half-typed new
task is committed rather than thrown away. Failure behaves the same too — the
save handler leaves the modal open on an error, so nothing is silently lost.

One `useEffect` in `TaskModal.jsx`, listening on `document` in the **bubble**
phase. That phase is the whole trick: the category dropdown's own Escape
handler is a *capture*-phase listener on `document` that calls
`stopPropagation()`, so while that menu is open Escape closes the menu only and
never reaches the modal. `e.defaultPrevented` is skipped for the same reason —
anything that has already claimed the key keeps it. The effect has no
dependency array on purpose: `save`/`close` close over every field of the form,
and re-binding one listener per render is cheaper than reasoning about a stale
closure.

## Verification

- `vitest run` (task frontend): **88 passed**, unchanged.
- `npm run build` (task frontend): clean.
- Not rebuilt into the running `streak_app` stack — needs
  `docker compose up -d --build frontend`, and an open tab keeps its old bundle
  until reloaded.

# 2026-09-23 — A new daily task no longer eats the streak

Adding a daily habit used to reset the streak counter to at most 1. The streak
walk judges each past day against the schedules **as they stand now**
(`_required_on` runs over the current `days_mask` list), so a task created
today was counted as required — and missed — on every day behind it, and the
run ended at the first one.

`POST /api/daily` now checks the new task off on every day it *would* have been
due before the day it was created. `daily_completions_backfill.sql` does it in
one statement: `generate_series` over the window, cross-joined to the row that
was just inserted and filtered by that row's own `days_mask` with the same
ISODOW expression `daily_streak_counts.sql` uses. Reading the mask from the row
rather than taking it as a parameter is deliberate — it cannot disagree with
the task that was just created. Off-schedule days are skipped: the streak query
already ignores off-schedule completions, so rows there would buy nothing and
only muddy the history.

Details that matter:

- **The creation day is not backfilled.** You still have to actually do it
  today; the streak simply doesn't break behind you.
- **The window is `STREAK_WINDOW_DAYS = 400`**, now a named constant in
  `routers/daily.py` shared with the streak walk that already used 400. No
  streak longer than the walk can be counted, so there is nothing further back
  worth protecting — and the backfill stays bounded at ~400 rows.
- **`today` is a query param on the create route**, for exactly the reason
  `/api/daily/streak` already takes one: the server timezone must not decide
  which day a client is on. It is optional and falls back to the server's date,
  so a client that predates this still creates tasks. `api.js` passes
  `todayIso()`; `SettingsMenu.jsx` is the only caller.
- **Insert and backfill share one transaction.** A task that exists without its
  backfill is precisely the broken streak this is here to prevent.
- Backfilled rows are ordinary completions, so they ride the normal sync path
  (the hand-written `completions` block in `sync.py`) to every node.

## Verification

- Backend suite: **90 passed** (82 before; 6 new backfill tests in
  `test_daily.py`, 2 new streak tests in `test_streak.py`). The new streak
  tests pin both halves: a task added mid-streak leaves the days behind it
  intact, and ticking it today restores the full count.
- `vitest run` (task frontend): **88 passed**, unchanged. `npm run build`:
  clean.
- Not rebuilt into the running `streak_app` stack — the backend change needs
  `docker compose up -d --build frontend` (which recreates the backends it
  depends on), and an open tab keeps its old bundle until reloaded.

# 2026-09-25 — Phone stuck in a Google-login → 403 loop

Reported from the iPhone: open the app, pick the Google account, confirm, get
**403 Forbidden** — and the same three pages on every reopen. It looked tied to
bad cell signal. It wasn't.

## Cause

oauth2-proxy's log had the answer: every phone callback since 09-22 — 16 of
them, not one success — failed with `CSRF token mismatch`, and every attempt
had the same shape:

```
GET /                 302   login starts: CSRF cookie A, off to Google with state A
GET /sw.js            302   ~2 s later: "Initiating login" again -> cookie B replaces A
GET /oauth2/callback  403   returns with state A, finds cookie B
```

The `/sw.js` request is the browser's own service-worker update check, which
runs after every navigation — including the logged-out one that has just been
redirected to Google. Two settings made that fatal:

- `--skip-provider-button` means *any* unauthenticated non-API request starts a
  login and sets the CSRF cookie, not just the page the user is looking at.
- The CSRF cookie had one fixed name, so the second login silently replaced the
  first one's cookie while the user was still on Google's pages.

The phone had been riding on a session from before the service worker shipped
(2026-08-26); it hit the 30-day `--cookie-expire` around 09-24, and from then
on no login could complete. The desktop kept working only because its session
is older. The 500 and "CSRF cookie was not found" lines in the same log are
fallout from retrying — a replayed code, a restored callback URL, a cookie past
its 15-minute expiry — not separate bugs.

## Fix (`docker-compose.yml`, `docker-compose.mirror.yml`)

1. **`--skip-auth-route=^/sw\.js$`** — the root cause. The script is static and
   identical for every visitor, and the LAN path already served it without
   auth. The update check now gets a 200 and starts nothing.
2. **`--cookie-csrf-per-request=true`** plus
   **`--cookie-csrf-per-request-limit=10`** — defence in depth. Each login
   attempt gets its own CSRF cookie, so no other stray logged-out request (a
   second tab, a cached shell's asset fetch on a flaky connection) can clobber
   a login in flight. At most 11 cookies are held at once (the cap plus the
   one being set), about 2.3 KB of Cookie header, each expiring in 15 min.

`sw.js`'s header comment, `README.md` and `CLAUDE.md` now say why the script
must stay outside auth. The README's claim that the service worker left
"oauth2-proxy's redirects untouched" was exactly the wrong assumption.

## Verification

- **Reproduced and fixed offline.** Two throwaway oauth2-proxy v7.15.3
  containers took the exact argument lists from `HEAD` and from the working
  tree. A stand-in token endpoint let the callback get past code redemption,
  which oauth2-proxy does *before* comparing CSRF state. Replaying the phone's
  sequence: with nothing else mid-login both configs sign in; with the
  `/sw.js` fetch mid-login the old config answers **403 CSRF token mismatch**
  (the live failure, byte for byte) and the new one signs in; with any other
  stray request mid-login, old 403s and new signs in. A session obtained
  from the new config then reads `/api` normally.
- **Route matrix, logged out, old vs new**: `/`, `/index.html`, `/assets/*`,
  `/notes/`, `/oauth2/sign_in` still 302 to Google; every `/api` route still
  401s; the sync peer routes, manifest, icons, favicon and apple-touch-icon
  still pass. `/sw.js` is the **only** route that changed, 302 → 200. The
  anchors hold: `/sw.js.map`, `/xsw.js` and `/foo/sw.js` are still protected.
- Suites: task frontend **88**, notes frontend **117**, task backend **90**,
  notes backend **78** — all passed. Both `npm run build`s are clean.
- Applying this needs only `docker compose up -d oauth2-proxy`. No image
  rebuild; existing sessions survive, since the cookie secret is unchanged.
  The phone needs no update: its service worker picks up the change on its
  next check.

# 2026-09-27 — Streak Viewer

A new **Streak Viewer** entry in the settings menu (right under "Change daily
tasks + colors") opens a checklist of the daily tasks. Only the checked ones
color the calendar, so one habit's streak can be looked at on its own. It is a
view filter and nothing more: the streak number on the settings button and the
daily bar still count every task, and no completion data changes.

## How it's stored

- One new setting, `streak_viewer_hidden`: a JSON array of the tasks that are
  **un**checked. Storing the hidden ones rather than the shown ones means an
  unset setting reads as "everything counts" (the old behaviour, so nothing
  changes for anyone until they use the panel), and a daily task added later
  starts out checked.
- Tasks are named by **uid**, not id. Settings sync to backup and mirror nodes,
  and a serial id means a different row there; the uid is the same everywhere.
  So `GET /daily` (and the create/update responses) now include `uid` — the
  only backend change: three `RETURNING`/`SELECT` lists and the `DailyTask`
  schema. No schema migration, no sync-registry change, and an older node in
  the chain just stores and forwards the new key like any other setting.
- A task whose API response has no `uid` (an older backend, e.g. mid-failover)
  always counts, and its checkbox is disabled.

## Frontend

- `streaks.js`: `streakViewerHidden()` parses the setting (junk reads as
  nothing hidden) and `streakViewerTasks()` filters the daily-task list.
  `App.jsx` hands the filtered list to `Calendar` only — Calendar uses
  `dailyTasks` for nothing but `dayTint` — while `DailyBar` and `SettingsMenu`
  keep the full list.
- `SettingsMenu.jsx`: the panel keeps its own copy of the hidden list while
  open and saves the whole list on every click. Read off the `settings` prop
  instead, two quick clicks would both start from the pre-save list and the
  second save would undo the first.
- `styles.css`: `.viewer-toggle` rows (check, color swatch, name, a "parked"
  note for tasks due on no day), with cyberpunk overrides.

## Verification

- Frontend unit tests: **97 passed** (88 + 9 new in `streaks.test.js`,
  including a tint that turns red → green → none as tasks are unchecked).
  `npm run build` clean.
- Backend: **92 passed** (90 + 2 in `test_daily.py`: every listed task has a
  distinct uid, and it is the same across create, update and list).
- Real browser (Playwright/Chromium) against a throwaway stack — own compose
  project, tmpfs Postgres, no published ports, torn down afterwards: baseline
  tints unchanged with the setting unset; the settings menu keeps every old
  entry in order; unchecking a task recolors the calendar immediately, leaves
  the streak badge and daily bar alone, and survives a reload; two rapid
  clicks both stick; a new daily task appears checked; the daily-tasks panel
  and outside-click close still work; the panel fits a 390 px phone with no
  horizontal scroll; no page errors. Checked in both skins.
- Not rebuilt into the running `streak_app` stack. Both halves need
  `docker compose up -d --build backend frontend`. Either half alone is safe:
  a new frontend on an old backend gets no uids, so every task counts and the
  checkboxes are disabled; an old frontend ignores the extra field.
  Until then the live app is unchanged.

# 2026-10-01 — Companion: standalone mode, role changes, in-app updates

Asked for: a companion install that needs no host computer at all — just the
companion on one Windows (or Linux) machine — that listens on `127.0.0.1`
instead of every interface and never involves Google login. A standalone
machine must be able to become a backup later from Settings, asking first
whether to wipe or merge its data. And Settings gets an update feature that
checks GitHub for the latest changes.

## Found on the way

- **A fresh companion install could not start at all.** `docker-compose.yml`
  had `env_file: .env.oauth`, which Compose treats as mandatory, and the file
  is gitignored and never written by the companion — so `docker compose up`
  failed with "env file .env.oauth not found" on every machine the companion
  set up, unless `.env.oauth` had been copied in by hand first.
- `execFile`'s default 1 MB output buffer could kill a first `up --build`
  (every npm/pip/vite line is printed). `run()` now allows 64 MB.
- `stackStatus()` only understood one-JSON-object-per-line `compose ps`
  output; older Compose prints one JSON array, which read as "stopped". Both
  forms are parsed now.

## Stack (`docker-compose.yml`, `.env.example`)

- `frontend.ports` is `"${FRONTEND_PUBLISH:-3000}:80"`. Unset it is the old
  `3000:80` (every interface, the LAN path); a standalone node writes
  `127.0.0.1:3000`.
- oauth2-proxy: `env_file` is `{path: .env.oauth, required: false}`, and
  `deploy.replicas: ${OAUTH_PROXY_REPLICAS:-1}`. The companion writes 0 for a
  standalone node and for any node without `.env.oauth` — there the proxy
  could only crash-loop, and Docker would create `authenticated-emails.txt`
  as a root-owned *directory* for its bind mount.
- On the live host (`.env` without the new variables) `docker compose config`
  is identical except for an added `deploy: replicas: 1`. The oauth2-proxy
  config hash does change (because of `required: false`), so the next full
  `docker compose up -d` here recreates that one container once (about a
  second; sessions survive, the cookie secret is unchanged).
  `docker compose up -d --build frontend` does not touch it. Every other
  service's hash is unchanged.
- Needs Compose ≥ 2.24 (`required:` on `env_file`), which is what Ubuntu
  24.04's `docker-compose-v2` ships. Checked on 2.24.6 and 5.4.0.

## Backend: a node's first sync (`sync.py`, `notesync.py`)

A backup has always started empty and simply received the host's rows. A
standalone machine merging into a host does not: it holds its own seed rows
under its own uids. Left to the plain merge, the first sync would have pushed
a second copy of every seed category to the host, let the stock
`background_color` stamped at install time beat the host's older real one,
brought back seed categories the host deleted, and — worst — pushed seed
daily tasks with no completions, which read as missed on every past day and
reset the host's streak to 0.

`adopt_host_identities()` runs once, before a node's first-ever pull (gate:
no `sync_peers` row has a `last_pull`), against the host's full export:

- a local category or daily task with the same name (trimmed,
  case-insensitive; daily tasks prefer the same active state) takes the host
  row's uid and is stamped 1970, so the pull that follows overwrites it with
  the host's version — local tasks keep their category, completions merge
  into the host's;
- local settings the host also has are stamped 1970 (host wins);
  `streak_viewer_hidden`, the one setting that names rows by uid, is rewritten
  to the adopted uids when the host has none of its own;
- a local row that is still exactly a seed row, never used, and has no
  namesake is dropped (no tombstone — the host never knew its uid);
  `SEED_CATEGORIES` / `SEED_DAILY_TASKS` are pinned to `002_seed.sql` by a
  test;
- a kept local daily task is backfilled as done on scheduled days before its
  first local completion (or before today if it has none), inside the streak
  window — the same rule a create gets, seen from the host's side.

Everything runs under `streak.sync = 'on'` in one transaction and is
idempotent. On an empty node (every fresh backup and mirror) it changes
nothing, and nodes that have synced before never run it.

`notesync.yield_meta()` applies the same rule to the notebook's ordering /
colour sidecar: it is rewritten with mtime 0 so the host's copy wins.
Otherwise the joining node's (newer) sidecar would replace the host's section
order and colours. It runs at the *start* of the first cycle: the backend
doesn't wait for the notes container, and a failure there must fail the cycle
before anything is pulled, so the retry still counts as the first sync. Pages
need nothing new — a page on both sides already keeps a "(conflict …)" copy.

`/api/sync/status` carries the counts as `first_sync` (adopted, dropped,
backfilled, settings).

## Companion (`companion/`, version 1.2.0)

- `stack.js` (new) holds everything that touches git, Docker and the `.env`:
  the old `run`/`haveTools`/`installOrUpdate`/`writeEnv`/`stackStatus` moved
  here unchanged in behaviour, plus the role changes and update checks. It has
  no Electron dependency, so it is unit-tested with plain node
  (`companion/test/stack.test.js`). `main.js` keeps windows, dialogs, tray and
  IPC. `package.json`'s `build.files` lists `stack.js` — without that the
  installer would ship a companion that crashes on start.
- **First run** asks how this computer runs Streak: Standalone (pre-selected),
  Backup or Host, and shows only the fields that role needs. Standalone's
  `.env` is `FRONTEND_PUBLISH=127.0.0.1:3000` + `OAUTH_PROXY_REPLICAS=0` and
  no `SYNC_*` lines, so the sync endpoints stay off (403).
- **Change role** (once installed) moves between the three. To a backup:
  host URL + token, **Test connection** (an export "since tomorrow", so it is
  cheap and proves reachability, Streak-ness and the token), then a native
  dialog: **Merge / Replace / Cancel**, and Replace asks a second time. Both
  take a safety copy first — `pg_dump --clean` plus the notebook files, with a
  restore README — into `<install>/local-backups/<timestamp>/` (gitignored).
  Replace then stops the stack, empties the notebook (falling back to a
  one-off root container if this account can't delete the container-owned
  files), removes `<project>_streak_pgdata`, and starts as a backup — exactly
  what a fresh backup install starts from. Merge just restarts as a backup and
  lets the backend's first sync do the work. Afterwards it follows
  `/api/sync/status` and reports the first sync. To host (needs a token,
  Generate button) or to standalone, only the `.env` changes and the data
  stays. An installed node's role cannot be changed through `config:save`, so
  nothing skips the merge-or-replace question.
- **Updates** section: shows the commit this machine runs. **Check GitHub for
  updates** runs `git fetch` and lists the incoming commits (and warns about
  local commits or edited tracked files that would stop a fast-forward).
  **Update now** is the existing pull + rebuild. It also asks the GitHub API
  whether a newer `companion-v*` release exists and offers its download page
  (`open:release` only opens GitHub release URLs). The daily auto-update gets
  a checkbox (`autoUpdate`, on by default, as before). The tray's "Check for
  updates" is unchanged; the tray hides "Sync now" on a standalone node.
- The shell only reaches a machine with a new installer: bump done
  (`1.1.0` → `1.2.0`); tag `companion-v1.2.0` to publish it.

## Companion update path — keep it working

Every companion-managed machine updates itself by running, in its install
folder, `git pull --ff-only` and then `docker compose up -d --build`, from a
companion shell that may be several releases old. Each edit to this repo has
to keep that working:

1. **Never rewrite published history on `main`.** A force-push makes
   `--ff-only` refuse, and every node silently stops updating.
2. **Never track a file a node writes or edits.** The companion writes `.env`,
   `.env.mirror`, `mirror-emails.txt` and `local-backups/`; nodes hold
   `.env.oauth`, `authenticated-emails.txt` and `notes/notebook/*`. All are
   gitignored — keep it that way, and add any new machine-local path to
   `.gitignore` in the same change that introduces it. A tracked file
   modified locally can block the pull.
3. **Every compose variable needs a default** (`${VAR:-…}`) that reproduces
   the behaviour from before it existed: a node gets the new compose file
   through the pull but keeps its old `.env`. Check with
   `docker compose config` on a `.env` that lacks the variable. A new
   `env_file` must be `required: false` unless every node is sure to have it.
4. **The `.env` names the companion writes are an interface:** `SYNC_ROLE`,
   `SYNC_TOKEN`, `SYNC_UPSTREAM`, `SYNC_INTERVAL`, `OAUTH_REDIRECT_URL`,
   `FRONTEND_PUBLISH`, `OAUTH_PROXY_REPLICAS`. Older companions keep writing
   the old names until their machine installs a new release, so never rename
   or repurpose one; add a new variable instead.
5. **Stay within Compose 2.24** (Ubuntu 24.04's packaged version). Newer
   compose-file features need checking against 2.24.6
   (`docker:25.0.3-cli` carries it).
6. **Keep the project name `streak_app` and the volume `streak_pgdata`.** A
   rename orphans every node's database, and the companion's Replace removes
   `<project>_streak_pgdata` by name.
7. **Schema changes go in idempotent init SQL** (`IF NOT EXISTS` /
   `ADD COLUMN IF NOT EXISTS`). A node upgrades in place by pull + rebuild,
   and never runs a migration step by hand.
8. **Keep `GET /api/health`, `GET /api/sync/status` and
   `GET /api/sync/peer/export?since=` working** — the companion's Test
   connection and its first-sync report use them, against hosts that may run
   older or newer code.
9. **Inside `companion/`:** every file `main.js` requires goes in
   `package.json` → `build.files`; bump `version` before tagging
   `companion-v*`; keep the update check reading `companion-v<semver>` tags.

## Verification

- Task backend: **98 passed** (92 + 6 in `test_sync.py`). They pin the seed
  fingerprint against `002_seed.sql`; same-named rows folding into the host's
  with the host winning (a local task keeps its category, now under the host
  uid; the stock background loses to the host's); used or edited rows kept and
  a used seed daily task backfilled only before its first tick; the
  Streak-Viewer uid rewrite; idempotency; and, through `sync_cycle()` with a
  mocked host, that the adoption runs on the first-ever pull and never again.
- Companion: **12 passed** (`node --test`): the `.env` per role (a backup with
  `.env.oauth` writes exactly the old lines), the GitHub release pick and
  version compare, the commit parser, the first-sync report, and the host
  probe against a local server (good token, 401, 403, HTML, redirect,
  unreachable). `main.js` was also loaded under a stubbed Electron and every
  new IPC handler called: guards, cancel paths, and an installed node's role
  surviving `config:save`.
- **End to end, real stacks, real `stack.js`**, inside an isolated
  Docker-in-Docker daemon (Compose 2.24.6) so neither `streak_app` nor port
  3000 was the live deployment's. Steps:
  1. A hand-managed host with data was set up.
  2. A companion standalone install came up with 5 containers and no
     oauth2-proxy, on `127.0.0.1:3000` only (unreachable from another
     container, while the host's port was reachable), with no stray
     `authenticated-emails.txt`.
  3. The update check saw a new commit on the origin, pulled it and rebuilt;
     the node was still standalone with its data intact.
  4. Standalone → host → standalone opened and closed the port, with the data
     untouched.
  5. **Merge** into the host: a safety copy was saved. Afterwards the host had
     no duplicate categories or daily tasks, its deleted seed category stayed
     deleted, and its colours, background, section colours and **streak (5)**
     were unchanged. All of the node's tasks, its category, its daily task and
     its notes page arrived, there were 0 conflicts, and the node mirrored the
     host.
  6. Back to standalone with a local-only task, then **Replace** through the
     notes-clearing fallback: the node was emptied and refilled from the host,
     the local-only task was gone (and present in the safety copy's dump), the
     host was untouched, the notes matched, and `.gitkeep` survived.
  7. Backup → standalone: 5 containers, loopback only.
- oauth2-proxy scale-down 1 → 0 (a node with `.env.oauth` going standalone)
  removes the container on both Compose 2.24.6 and 5.4.0.
- Live host: `docker compose config` before and after differs only by
  `deploy: replicas: 1`, with the same oauth2-proxy environment; the service
  hashes are unchanged except oauth2-proxy's (see *Stack* above).
- Unchanged suites: task frontend **97**, notes frontend **117**, notes
  backend **78**. Both `npm run build`s are clean.
- Not rebuilt into the running `streak_app` stack. The backend change needs
  `docker compose up -d --build frontend`; on its own it is a no-op on a host,
  which never runs the sync engine. The companion changes reach a machine only
  through a new installer: tag `companion-v1.2.0` after pushing.

# 2026-10-01 — Haptic feedback on the iPhone web app

Asked for: a tick under the finger across the task app. Specifically a hard
click for checking a task off, a small one for reordering, a small one for
picking a new day, and feedback on menu items everywhere.

## What the platform allows (read before changing any of this)

iOS Safari has never had `navigator.vibrate`. The only haptic WebKit gives a
page is the system tick an `<input type="checkbox" switch>` plays when it
toggles (iOS 18+). **Since iOS 26.5 (May 2026, WebKit bug 309082) it plays
only when the toggle comes from a real tap landing on a `<label>` for that
switch.** A scripted `label.click()` forwards an untrusted click, and
untrusted clicks are silent. The consequences:

- **Taps work**, through an invisible label laid over the tapped element.
- **There is one tick at one strength.** "Hard" and "small" can't be told
  apart on an iPhone. The kinds below differ only on Android, where
  `navigator.vibrate` takes real durations.
- **Drags can't tick on iOS 26.5+.** A drag never produces a click. Reorder
  haptics go through the scripted path, which works on Android and on iOS
  18.0–26.4 and does nothing on 26.5+.
- Settings → Sounds & Haptics → System Haptics off silences all of it, and
  iPads have no Taptic Engine.

## How it's built

- **`frontend/src/components/Haptic.jsx`** renders
  `<label class="haptic"><input type="checkbox" switch></label>` inside its
  host. The tap lands on the label, so the click bubbles to the host exactly
  as before (the host's `onClick` is untouched, but `e.target` is now the
  label). The label then forwards a click to the switch, which ticks. That
  second click is stopped at the switch, or every host would see each tap
  twice. The label's own `onClick` calls `buzz(kind)` for Android.
  Placement: **last child in a button** (covers everything it draws);
  **first child in a container** whose children include buttons (a task row,
  a day cell), with those buttons positioned so they stack back above it.
- **`frontend/src/haptics.js`**: `PATTERNS` (selection 5 ms, light 10,
  heavy 30, warning 20-60-20), `buzz()` (Android vibrate, held back until
  the page has been tapped as Chrome requires) and `haptic()` for non-tap
  feedback (vibrate on Android; on a touch device without it, one persistent
  hidden label is clicked from script, which ticks only on iOS ≤ 26.4).
- **`styles.css` → "haptics"**: the label covers its host (`inset: 0`,
  `-2px` on the bordered check-circles and the avatar).
  `:where(:has(> .haptic)) { position: relative }` makes hosts containing
  blocks at zero specificity, so the fixed launcher keeps `position: fixed`.
  `:disabled > .haptic` is hidden. `.task-card` and the ☰ handle are
  positioned so they sit above their container's label. The switch is
  hidden with `visibility`, never `display: none`, because a visible switch
  claims any touch that starts on it and kills the scroll. It is also never
  restyled, since stripping its native look is reported to silence the
  tick. That is why the three `.panel-row input:not([type='color'])` rules
  became `.panel-row > input…`: they set border/background and would have
  reached the switches inside the panels' Save/✕ buttons. Every input they
  styled before is a direct child, so nothing else changed.

## Where it ticks

| Interaction | Kind (Android) |
|---|---|
| Checking off a task: calendar card, phone list, daily bar, task modal header, checklist items in notes | heavy (un-checking: light) |
| Picking a new day on the calendar (re-tapping the selected day is silent: its label isn't rendered) | light |
| Opening a task from the phone list (the row's text and chip) | light |
| Reorder drag: pickup, each row passed, drop | light / selection / light (not felt on iOS 26.5+) |
| Every other button in the task app: topbar, month nav, sync menu + panel, settings menu + all panels, task modal (category menu, mini calendar, actions), sticky pad and launcher, tour, conflicts | light |
| Deletes: category/daily ✕, task Delete, sticky-note trash | warning |

Not covered: colour pickers and text fields (inputs can't host a label), the
modal backdrops, and the ☰ handle itself (a tap on it does nothing, and a
drag on it can't tick on current iOS). **Streak Notes (`notes/`) is not
done.** It is a separate bundle. `haptics.js` + `Haptic.jsx` + the CSS
block would port as they are.

Behaviour change on desktop: double-clicking a calendar day's empty space
still creates a task. The check now accepts the cell's own label as the
target as well as the cell.

## Verification

- Task frontend unit tests: **107 passed** (97 + 10 in `haptics.test.js`:
  patterns per kind, the unknown-kind fallback, the Chrome activation guard,
  vibrate-only on Android, the scripted label built once around a switch and
  kept out of the menus' outside-click handlers, nothing done with a mouse).
  `npm run build` clean. React's development build renders `switch=""` with
  no warnings.
- **142 browser checks, Chromium and WebKit (Playwright 1.49), against the
  built bundle** with a stub API that logs every write. Desktop 1280×900 and
  a 390×844 touch phone:
  - Layout is identical to the pixel with and without the labels, across the
    calendar, phone list, every settings panel, the sync panel, the task modal
    in both widths, the category menu, the sticky pad and the tour.
  - Every enabled button's centre hits its own label.
  - In a phone row, the text hits the row's label, the circle hits its own,
    and the handle stays the handle.
  - Every host fires **exactly once**: check-offs (one PUT, `done: true`), the
    cyberpunk toggle (one PUT, menu stays open), weekday toggles, checklist
    ticks.
  - The switch toggles on a real click, i.e. the label forwarded it.
  - When the tap unmounts its own button (a menu item opening a panel, a
    check-off under "Hide done"), the detached label still forwards to its
    switch.
  - `keepFocus` still holds: focus stays in the title or the notes line.
  - Double-click-to-create, desktop and phone drags (one reorder PUT each),
    outside-click closing, and a disabled button's label being `display:
    none` all still work.
  - Android buzz sequences: check-off `[30]`, un-check `[10]`, day `[10]`,
    re-tapping the selected day `[]`, drag `[10, 5, 5, 10]`.
- **Not verifiable here: the tick itself.** No iPhone. The mechanism (a real
  tap on a label forwarding a trusted click to a `switch`) is what the
  libraries that still work on 26.5+ use. Worth feeling on the phone after
  the rebuild, especially a check-off with "Hide done" on (the button is gone
  before the label forwards its click).
- Not rebuilt into the running `streak_app` stack:
  `docker compose up -d --build frontend`, then reload the home-screen app.

# 2026-10-01 — Streak Send

Asked for: a third app built like Streak Notes, called Streak Send, launched
from the task app's menu right under Streak Notes in muted green, and from
Streak Notes' gear. It is a texting window with nobody else in it. Any file
can be sent. A single image or a text shows in the chat. Text over 200
characters becomes a downloadable `.txt`. Any other file shows as
`name.ext` with a download icon. Everything is stored on the host for 7 days
by default, and that can be changed. The gear has Launch Streak, Launch
Streak Notes, Clear history (which deletes everything from the host) and
Change clear time.

## What was built (`send/`, full write-up in `send/README.md`)

- **Backend** (`send/backend/`): FastAPI over a directory in a new named
  volume, `streak_send`. It has no database and runs no sync. Each item is
  `items/<id>/meta.json` plus an optional `blob`, staged in `.tmp/` and
  renamed into place. Ids start with epoch milliseconds, so directory order is
  chat order. Retention lives in `settings.json` (7 days by default, 1–365)
  and is enforced on every list and every 10 minutes. Clear history removes
  everything except `settings.json`. Uploads are a raw streamed body with a
  1 GiB cap and a 1 GiB free-disk floor (the volume shares a disk with
  Postgres). Images are recognised by magic bytes. Every other file is served
  as an attachment with `nosniff` and `CSP: sandbox`.
- **Frontend** (`send/frontend/`): a React/Vite app with `base: '/send/'`
  and the same toolchain versions as notes. Its lockfile is notes' with the
  name changed. It shows day separators, one timestamp per burst, clickable
  links, and images sized from client-measured dimensions so the list doesn't
  jump. Long names wrap rather than truncate, so the extension stays visible.
  Each upload shows a pending bubble with progress. Files go up one at a time
  in the order picked. Paste-a-screenshot and drag-and-drop both send. The
  list polls every 5 s and skips hidden tabs.
- **Launchers**: the task app's settings menu has `Launch Streak Send`
  (`#8fbc9c`, plus a cyberpunk-skin override) directly under
  `Launch Streak notes`, with a `<Haptic />` like its neighbours. The Streak
  Notes gear menu has the same entry. The intro tour mentions it.

## Wiring

- `frontend/nginx.conf`: `/api/send/` (unbuffered request body,
  `proxy_max_temp_file_size 0`, HTTP/1.1, `client_max_body_size 1025m`) and
  `/send/`, mirroring `/notes/`.
- `docker-compose.yml` and `docker-compose.mirror.yml`: `send-backend` and
  `send-frontend` services, `frontend` now depends on both, and new volumes
  `streak_send` / `streak_mirror_send`. The mirror needs them only because
  nginx won't start with an unresolvable upstream.
- `frontend/public/sw.js`: `/send` joins `/notes` on the never-touch list,
  since the worker's scope is `/`.
- Update-path checklist: no new compose variables, no tracked file a node
  writes (a named volume, nothing in the checkout), project and volume names
  unchanged, nothing under `companion/`. A node picks Send up with its next
  pull + rebuild. Its Send history is local to that node and survives a
  companion Replace, which only removes `streak_pgdata` and the notebook.

## Found on the way

- **`/notes` (no slash) redirected to `http://<host>/notes/`**, dropping
  `:3000` on the LAN and turning the Funnel's https into http. nginx builds
  absolute redirects from its own listen port and scheme. `absolute_redirect
  off` at server level makes them relative, which fixes `/notes` and the new
  `/send`.
- Not fixed, flagged: there is no `client_max_body_size` on `/api/notes/`,
  so nginx's 1 MB default applies to Streak Notes image uploads, below the
  store's 12 MB limit. An iPhone photo dropped on a drawing would get a 413
  from nginx. This follows from nginx's documented default; it was not
  reproduced against notes here.

## Verification

- Send backend: **39 passed** (`send/docker-compose.test.yml`, real tmp
  directory). They cover the 200-character boundary (in code points), the
  long-text file and its name, magic-byte sniffing (a lying `.png`, SVG,
  HEIC), name sanitising, download headers, inline only for images, size
  caps both up front and mid-stream with nothing left on disk, the disk-space
  floor, a clear racing an upload, retention expiry deleting from disk,
  shortening it, bounds, a damaged settings file, the stale-staging sweep,
  and Clear history leaving only `settings.json`.
- Send frontend: **23 passed** (`chat.test.js`). `npm run build` is clean.
- Unchanged suites: task frontend **107**, notes frontend **117**. Both
  builds are clean.
- **End to end on a throwaway stack** (project `sendtest`, 127.0.0.1:3901,
  no oauth2-proxy, scratch notebook; the live `streak_app` containers were
  untouched and the stack was removed afterwards with its volumes and images):
  - A 200 MB upload through nginx came back byte-identical with the right
    headers, and nginx left no temp files.
  - 1 GiB + 1 byte got the store's readable 413. 1.1 GB got nginx's 413.
    Nothing was left staged.
  - After Clear history, the volume held only `settings.json`.
  - `/send` and `/notes` now redirect to a relative `/send/` and `/notes/`.
- **88 Playwright checks, Chromium and WebKit 1.49**, at 1280×900 and a
  390×844 touch phone:
  - Menu order and colours in the task app, notes and Send.
  - Every navigation: task → send → notes → send → task.
  - Text with a clickable link.
  - The over-200 hint, and the `.txt` bubble whose download carries the full
    text.
  - Shift+Enter on desktop. Return as a newline on the phone.
  - Picked files landing in order. Images sized from measured dimensions,
    and drawn from the server with `?inline=1` in a fresh tab. Tapping an
    image opens it.
  - Downloads keep their filename.
  - Paste and drop both send.
  - A second tab picks up a new item within the poll and stays pinned to the
    bottom.
  - The clear-time panel (presets, 0 refused, saved to the server).
  - Escape and outside click close the menu.
  - Clear history: cancel keeps everything, accept empties the chat.
  - No horizontal overflow at 390 px, 16 px inputs on touch, and the menu
    fits on the phone.
- Not done: haptics (`<Haptic>`) inside Send, same as Streak Notes.
- Not rebuilt into the running `streak_app` stack:
  `docker compose up -d --build frontend` builds and starts the two new
  containers along with it.

# 2026-10-01 — Reorder haptics capped at 3 Hz

Asked for: taptic feedback when reordering tasks, up to 3 Hz.

- **`haptics.js` → `throttledHaptic(hz)`** returns a `haptic()` that plays at
  most `hz` ticks a second (gap rounded up to 334 ms, since `setTimeout`
  truncates). A tick that comes too soon is **held, not dropped**: it plays
  when the gap is up, and later ones during the wait only replace its kind.
  So a burst still ends in a tick.
- **`useDragOrder.js`**: pickup, each row passed and the drop all go through
  one module-level `throttledHaptic(3)`. It is shared by every list, so a drop
  in one calendar day and a pickup in the next are capped together.
  Before, a fast drag past seven rows ticked nine times in a third of a
  second.
- Still **not felt on iOS 26.5+**. A drag never produces the real tap that
  plays the switch tick (see "What the platform allows" in the haptics pass
  above). It is felt on Android and on iOS 18.0–26.4.

## Verification

- Task frontend unit tests: **111 passed** (107 + 4 in `haptics.test.js`:
  first tick immediate, an early one held until the gap is up, a burst
  folded into one tick of the latest kind, a row-per-frame drag for 3 s
  giving exactly 10 ticks never closer than 1/3 s). `npm run build` clean.
- Chromium (Playwright 1.49), built bundle, Pixel 7 touch emulation, stub API,
  `navigator.vibrate` logged with timestamps:
  - fast drag past 7 rows in 350 ms: `[10, 10]` (pickup, then the held
    tick 335 ms later), against 9 ticks before;
  - slow drag, about a row a second: `[10, 5, 5, 5, 10]`, the same as before;
  - shortest gap 334 ms; both drags committed one reorder PUT each.
- Not rebuilt into the running `streak_app` stack:
  `docker compose up -d --build frontend`.

# 2026-11-25 — Send folded into the task app; phone layout stops scrolling

Asked for: Streak Send as part of the task app, not a separate one. On a phone,
the Quick notes bar split in half, with a green half that opens Send over the
app and closes it again. Both buttons stay visible while either panel is open,
and the two panels are never open together. Send loads with the app. The phone
page doesn't scroll, only the task list does, and the dock sits at the bottom.
A full task list always shows part of a row at the bottom, so it's clear there
are more. On desktop nothing else changes, and Send is a popup like Quick
notes (LinkedIn-DM style).

- **Send's UI moved** from `send/frontend/` (its own container) to
  `frontend/src/send/`. The moved files are `SendPanel.jsx` (was `App.jsx`),
  `SendHeader.jsx` (was `Topbar.jsx`), `Composer.jsx`, `Message.jsx`,
  `chat.js` + its 23 tests, `api.js` and `send.css`. Every class is
  `send-`-prefixed, because the task app already has `.topbar`, `.dropdown`
  and `.panel-row`. The header's menu lost **Launch Streak** and **Launch
  Streak Notes** and gained a × button. `send/backend/` is untouched.
- **The panel is always mounted.** It is hidden with `display:none`, so the
  chat loads with the page, and a draft or an upload in flight survives
  closing it. It polls only while open, and refreshes when opened. Errors go
  through an `onError` prop instead of `alert` directly.
- **Dock** (`components/Dock.jsx`): the Quick notes and Streak Send buttons.
  App holds one `dockPanel` (`null | 'notes' | 'send'`), so only one panel can
  be open; tapping the other button switches straight across.
  `StickyNotes` is now controlled (`open`/`onClose`), and its outside-tap close
  ignores the whole dock. On a phone, both panels fill the screen above the dock
  (`.dock-panel`). On desktop the pad still hangs off its button, and Send is a
  380 px window above the dock's right edge. An outside click leaves Send open;
  × or Escape inside it closes it.
- **Phone page never scrolls.** `.app` is a `100dvh` flex column and
  `html, body` are `overflow:hidden`. `.day-list-slot` takes whatever space is
  left, and `.day-list-items` scrolls inside it (it was `max-height: 45vh`).
  Settings dropdowns get their own `max-height` + scroll, because nothing can
  scroll the page down to them now. `interactive-widget=resizes-content` in
  the viewport makes Android's keyboard shrink the layout instead of
  covering it.
- **Peek** (`peek.js`, 9 tests): the list's height is luck, so the cut can land
  on a row boundary. If the row at the edge shows less than 30% or more than
  70%, the list is shortened until a row shows 60%. It is never lengthened,
  and the spare pixels sit under the box. `DayTaskList` re-measures after every
  render and whenever the slot resizes.
- **Old address**: nginx answers `/send` and `/send/` with `302 /?send`, and
  App opens the panel and strips the query. Streak Notes' **Launch Streak
  Send** points there too. The settings menu's entry is now **Open Streak
  Send**. `send-frontend` is gone from both compose files. Nodes that
  update by pull + `up -d --build` keep the old container as a harmless
  orphan until `--remove-orphans`.

## Verification

- Task frontend: **143 tests passed** (111 + 9 peek + Send's 23 moved in).
  `npm run build` is clean for both frontends. `nginx -t` passes. Both compose
  files list the expected services.
- **52 Playwright checks** (1.49, Chromium + WebKit, built bundle, stubbed API),
  on a 390×844 touch phone and a 1280×900 desktop:
  - Page `scrollHeight` equals the viewport, and the wheel doesn't move it.
  - The dock sits 10 px from the bottom, and its two halves are equal.
  - Send items are fetched at boot with the panel closed.
  - Send opens and stops above the dock, and the dock stays hittable.
  - A text sends.
  - Notes ↔ Send switch in one tap, and tapping again closes.
  - The chat survives closing.
  - A partial row of 30–70% shows at every viewport height from 640 to 932
    (step 13) with 14 tasks.
  - The list scrolls inside.
  - `/?send` opens the panel and strips the query.
  - Desktop: the dock is pinned 24/24, there is no layout lock, and Send sits
    above the dock right-aligned, stays open on an outside click and closes on
    Escape. The pad still hangs off its button. The settings entry opens Send.
- Screenshots looked over for the default and cyberpunk skins. They caught the
  composer collapsing to 0 px, because it was measured while hidden (fixed).
- Not checked on a real iPhone. In particular, iOS still pans the visual
  viewport for the keyboard instead of resizing it.

# 2026-11-25 — One error popup instead of a pile of them

Asked for: on a slow connection, adding or deleting a task showed the same
error many times. Show a single error popup instead.

Cause: every failure was a blocking `alert()`. When Delete appears to do
nothing, it gets tapped again. Each tap sent its own DELETE, each of those
failed on its own, and the alerts queued, so dismissing one brought up the
next. Live edits did the same thing: one task edit saves on blur, on commit
and again on close, and each failed save raised its own alert.

- **`notify.js` + `components/ErrorToast.jsx`**: `notifyError(message)` goes
  to one non-blocking toast at the top of the screen. The same message again
  only bumps a `×N` counter, and a different message replaces it. Every new
  error restarts a 6 s dismiss timer, and × closes it. With no toast mounted,
  it falls back to `console.error`. Every `alert()` in the app now goes
  through it: App (save, live edit, delete, reorder, hide done), the settings
  menu, the conflicts modal and the Send panel. `confirm()` prompts are
  deliberate and stay.
- **Delete guard** (`TaskModal.jsx`): only one delete can be in flight. App's
  `removeTask` now resolves to whether the task is gone, and a failure re-arms
  the button. It also re-enables the live edits that `deleting` suspends;
  before this, a failed delete left them off until the modal closed.

## Verification

- 148 unit tests (5 new in `notify.test.js`). The build is clean.
- 18 Playwright checks, Chromium + WebKit, on a phone, with task writes stubbed
  to fail after 300 ms:
  - Four quick Delete taps send one DELETE.
  - No dialogs, and exactly one toast.
  - A retry after the failure sends again, and the toast reads `×2`.
  - A failed edit and close still leaves one toast.
  - A failed add keeps the modal open, sends one POST and shows one toast.
  - The toast sits at the top and × dismisses it.
- All 52 layout checks from the previous entry still pass.

# 2026-11-25 — Task modal: the right-hand column stays while notes are edited

Asked for: editing a task's notes should not make the right info bar
disappear.

Cause: the single-column rule that hides the category/deadline rows and the
mini calendar while the notes have focus (`.modal.notes-expanded …
{ display: none }`) was never scoped to the narrow layout. So in the wide
modal (≥820px), focusing the notes emptied the right column, even though that
column exists precisely so the pickers stay put beside the notes. Moved the
rule into `@media (max-width: 819px)`. Phones and narrow windows still expand
the notes over the pickers as before.

## Verification

- 6 Playwright checks (Chromium + WebKit): at 1280 and 900 px both pickers
  stay visible with the notes focused and typed in. At 390 px they still hide.
  All 70 earlier checks still pass, and the build is clean.

# 2026-11-25 — Phone layout fills the whole screen on newer iPhones

Asked for: on newer iPhones the screen is bigger. Make the task list taller so
that Quick notes and Send line up with the bottom of the screen.

- **Cause:** the one-screen phone layout was sized `height: 100dvh`. In an
  installed home-screen app (standalone, `viewport-fit=cover`, translucent
  status bar), iOS reports 100vh/100dvh a status bar short of the real
  screen. On notch and Dynamic Island iPhones that is ~47–62 px, so `.app`
  stopped short and the dock floated above the bottom with empty space below
  it.
- **Fix:** on phones `.app` is now `position: fixed; inset: 0`, which covers
  the whole layout viewport both in standalone and in a browser tab. The task
  list's slot takes all of the extra height.
- **Bottom padding** changed from `10px + safe-area-inset-bottom` to
  `max(10px, safe-area-inset-bottom)`. The dock now sits right on top of the
  home indicator, as a native tab bar does, instead of 10 px above it. The
  dock panels' bottom offset (`.dock-panel`) follows suit.

## Verification

- 148 unit tests, clean build. 112 Playwright checks (Chromium + WebKit),
  including the phone set re-run at 430×932 (Pro Max size): `scrollHeight` is
  932, the dock sits 10 px from the bottom, and the halves are 195/195.
- **Not verified on a device.** Neither browser emulates iOS standalone mode
  or safe-area insets, so the bug and the fix only show on a real phone's
  home-screen app.

# 2026-11-25 — iOS 26 installed app: reach the real bottom of the screen

Follow-up to the previous entry. A screenshot from a Dynamic Island iPhone
(393×852 pt) running the installed app showed the layout still ending 59 pt
above the bottom, with the page background visible as a strip below the
dock. That 59 pt is exactly the status bar. The page starts at the top of the
screen, but iOS 26 gives it a viewport a status bar short, and
`position: fixed; inset: 0` stops there just as `100dvh` did. WebKit and
Apple forum reports describe similar iOS 26 bottom gaps
(bugs.webkit.org/show_bug.cgi?id=297779, developer.apple.com/forums/thread/800125),
but none describes this exact case or a confirmed fix.

- **`viewportfix.js`** (5 tests): only when `navigator.standalone` is true,
  which only iOS Safari defines, it compares the screen height (the long or
  short side of `screen`, by orientation) with
  `document.documentElement.clientHeight`. It writes the difference to
  `--vp-deficit` on `<html>`, ignoring values outside 1–120 px. It is
  installed in `main.jsx` before the first render and re-measured on resize
  and rotation. In a Safari tab, on Android, on desktop, and on an iOS
  without the bug it is 0 or unset.
- **CSS**:
  - The phone `.app` gets `bottom: calc(-1 * var(--vp-deficit, 0px))`, so the
    dock lands on the real home-indicator inset.
  - `.dock-panel`'s bottom subtracts the deficit, so the panels still stop
    8 px above the dock.
  - `.modal-backdrop`, `.conflicts-overlay` and `.tour-backdrop` reach the
    real bottom too. That rule is last in the file so it wins over their own
    `inset: 0`.

## Verification

- 153 unit tests, clean build.
- 14 new Playwright checks simulate the bug in Chromium and WebKit: a 393×793
  viewport that reports an 852 pt screen, with `navigator.standalone` true.
  - The deficit is measured as 59px.
  - `.app` ends at 852 and the dock at 842, and the page doesn't scroll.
  - The Send panel stops 8 px above the moved dock.
  - The modal backdrop reaches 852.
  - The same viewport without standalone is left untouched.
- All 112 earlier checks still pass (126 total).
- The real-device question this simulation can't answer: whether iOS paints
  content and takes taps in the strip below its own short viewport. The
  page background already paints there, which suggests yes. Needs
  confirming on the phone.

# 2026-11-25 — iOS 26 bottom gap, take three: make the document screen-tall

The previous attempt failed on the phone. The layout did extend 59 pt
further, but iOS cut it off at the same line and painted the page colour
over everything below it. The dock was half hidden. It's reverted:
`viewportfix.js` and `--vp-deficit` are gone.

- **Actual mechanism** (WebKit bug 301108): with the translucent status bar,
  iOS 26 gives an installed web app a viewport one status bar short, and it
  does so **only while the document is shorter than the screen**. WebKit
  doesn't paint fixed content past that edge, so no taller or offset fixed
  box can fix it. A document at least screen-tall gets the full viewport, and
  then the fixed layout reaches the bottom on its own.
- **Fix:** at the top of `styles.css`,
  `@media (display-mode: standalone) { html { min-height: min(100lvh, calc(100% + env(safe-area-inset-top))); } }`.
  This is the same rule frappe-ui#1284, dizey#155 and splitkick#63 shipped for
  the same bug. The `min()` cap keeps the page from growing past the screen
  where the viewport was never short. The phone block's `html, body` lost
  `overflow: hidden`: `.app` is fixed, so nothing in flow can scroll, and the
  document's own height is what iOS judges.

## Verification

- 148 unit tests, clean build.
- 116 Playwright checks. The new ones confirm that the standalone rule ships
  in the bundle. They also apply the rule's body with a fake 59 px inset to a
  viewport that isn't short: `html` stays at 852, nothing scrolls, and the
  dock sits 10 px from the bottom.
- Neither browser can reproduce the short viewport (nor emulate
  `display-mode: standalone` in Playwright 1.49's Chromium), so whether the
  gap is gone can only be seen on the phone.

# 2026-12-12 — MCP server: Claude can read the host's data

A new opt-in container, `mcp/`, so Claude Duet (and any Claude app with a custom
connector) can read tasks, habits and notes from the host. Setup and design are
in `mcp/README.md`.

- **Read-only, through the existing APIs.** Six tools over GET requests to
  `backend` and `notes-backend`. No database credentials, no write path, and the
  streak is still computed in one place. Streak Send is left out.
- **Access:** `/api/mcp` skips oauth2-proxy's Google login (Claude's servers have
  no cookie) and needs `MCP_TOKEN`, as `X-API-Key` or a bearer token. Unset, it
  answers 403. Claude connectors can send a fixed key, so there is no OAuth
  server.
- **Update path:** the service is behind the compose profile `mcp`, so nodes that
  don't ask for it neither build nor start it. nginx resolves its name per
  request, so a missing container can't stop the frontend. New `.env` names:
  `MCP_TOKEN` and `MCP_TIMEZONE`, both defaulted. `docker-compose.mirror.yml`
  needed no change.

## Verification

- 26 new end-to-end tests against the real backends and a throwaway Postgres.
- The real `docker-compose.yml` as a scratch project: without the profile the app
  runs and `/api/mcp` is 502; with it, both headers work through nginx and through
  oauth2-proxy, no key is 401, and the key opens no other `/api` route.
- `docker compose config` under Compose 2.24.6, with and without the profile.
- **Not verified:** the live deployment, the Funnel, and adding the connector in
  Claude itself.

# 2026-12-28 — MCP server: `create_task`

Claude can now add a task to the calendar, as well as read.

- **One narrow write.** `create_task(task, date, notes, category)` posts to the
  existing `POST /api/tasks`. `date` defaults to today in `MCP_TIMEZONE`;
  `category` is matched by name and must already exist. There is still no code
  that edits or deletes, and no general send helper to build it from.
- **Never retried.** If the backend's answer is lost, the error says the task may
  have been added and to check first, since a second POST adds a second task.
- **The key now grants more.** Whoever holds `MCP_TOKEN` can add tasks too.
- The tool is annotated as a non-read-only, non-idempotent write, so clients can
  ask before calling it.

## Verification

- 30 MCP tests pass (4 new) against the real backends.
- **Not verified:** the live deployment, and calling the tool from Claude itself.

# 2026-12-28 — MCP server: `update_task` and `delete_task`

Claude can now edit, tick off, move and delete calendar tasks, as well as add
them. Habits and notes stay read-only.

- **Task ids in answers.** Every task the tools return now carries its `id`,
  which is what the two new tools take.
- **`update_task`** changes only the fields it is given and returns the task
  before and after. The API's PUT replaces the whole row, so the tool reads the
  task first; an edit made in the app in between those two requests is lost.
- **`delete_task`** is permanent. It returns the deleted task, and an unknown id
  is an error rather than a silent success.
- All writes go through one helper that only addresses `/api/tasks`. Both new
  tools are annotated destructive, so clients can ask before calling them.
- **`MCP_TOKEN` now grants** editing and deleting tasks.

## Verification

- 35 MCP tests pass (5 new) against the real backends.
- **Not verified:** the live deployment, and calling the tools from Claude itself.

# 2026-12-28 — Undo and redo, in the app and for Claude

- **App:** Ctrl+Z undoes, Ctrl+Y and Ctrl+Shift+Z redo, for tasks (add, edit,
  tick, move, reorder, delete) and daily-task ticks. A message says what was
  undone. Deleting a task shows an Undo button, which also covers phones.
- **Claude:** a new MCP tool, `undo`, takes back its own changes only.
- **How:** the server keeps the history (`change_history`, one day, never synced),
  so it spans devices, and Ctrl+Z also reaches what Claude did. An undo that would
  overwrite a newer edit is refused. A restored task gets a new sync uid, so other
  nodes don't flag a conflict.
- **Not covered:** settings, categories, creating or removing daily tasks, notes.
- **Update path:** one new table, created at startup; no new `.env` names. The new
  frontend and `mcp` need the new backend, so rebuild them together.

## Verification

- 115 backend tests (17 new), 155 frontend (7 new), 38 MCP (3 new), clean build.
- Playwright on a throwaway stack: the three key combinations, the Undo button on
  desktop and phone, typing left alone, and Ctrl+Z pressed before a slow save lands.
- **Not verified:** the live deployment, and calling `undo` from Claude itself.
