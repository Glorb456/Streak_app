import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { DAY_NAMES, EVERY_DAY, todayIso } from '../dates.js'
import { STREAK_VIEWER_KEY, streakViewerHidden } from '../streaks.js'
import Haptic from './Haptic.jsx'
import { notifyError } from '../notify.js'

// Mon-first initials for the weekday toggles. Tue/Thu and Sat/Sun collide, so
// the full name rides along in each button's title.
const DAY_LETTERS = DAY_NAMES.map((d) => d[0])

// Streak Notes shares this origin (nginx proxies /notes/ to it), which is
// what lets the two apps share one authorization state.
const NOTES_URL = '/notes/'

// Stamped in from package.json by vite.config.js; absent under the test runner.
const VERSION = typeof __APP_VERSION__ === 'undefined' ? 'dev' : __APP_VERSION__

// Streak emoji in the top right with the current streak count on top;
// dropdown offers category colors, daily tasks + colors, background color,
// and the streak emoji itself.
export default function SettingsMenu({ categories, dailyTasks, settings, streak, onChanged, onShowTour, onOpenSend }) {
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState(null) // 'categories' | 'daily' | 'viewer' | 'background' | 'emoji' | 'failover'
  const [emojiDraft, setEmojiDraft] = useState('')
  // Streak Viewer's hidden uids while its panel is open. Local rather than
  // read off `settings`, which only catches up after the save and the refetch
  // behind it: two quick toggles would otherwise both start from the old list
  // and the second save would undo the first.
  const [viewerHidden, setViewerHidden] = useState([])
  const [failoverDraft, setFailoverDraft] = useState('')
  const [syncStatus, setSyncStatus] = useState(null)
  const ref = useRef(null)

  useEffect(() => {
    // Close on 'click', not 'mousedown': mousedown would unmount the panel's
    // inputs before their blur handlers run, silently dropping pending saves.
    const close = (e) => {
      // A target detached mid-click was a menu/panel element React swapped
      // out during the click (e.g. menu -> emoji panel) — that's an inside
      // click, not an outside one, even though contains() can't see it.
      if (!e.target.isConnected) return
      if (ref.current && !ref.current.contains(e.target)) { setOpen(false); setPanel(null) }
    }
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [])

  // Run an API call, refresh app state, and surface failures instead of
  // silently doing nothing.
  const call = async (fn) => {
    try { await fn() } catch (e) { notifyError(`Saving failed: ${e.message}`) }
    onChanged()
  }

  const updateCategory = (c, patch) =>
    call(() => api.updateCategory(c.id, { name: patch.name ?? c.name, color: patch.color ?? c.color }))
  // PUT /daily/{id} replaces the whole record, so days_mask has to ride along
  // on every edit or renaming a task would silently reset it to every day.
  // ?? not ||, since a mask of 0 (parked) must survive.
  const updateDaily = (d, patch) =>
    call(() => api.updateDailyTask(d.id, {
      name: patch.name ?? d.name,
      color: patch.color ?? d.color,
      days_mask: patch.days_mask ?? d.days_mask ?? EVERY_DAY,
    }))

  // Every toggle saves the whole list, built from the panel's own copy, so each
  // save already includes every toggle made before it.
  const toggleViewer = (uid) => {
    const next = viewerHidden.includes(uid)
      ? viewerHidden.filter((u) => u !== uid)
      : [...viewerHidden, uid]
    setViewerHidden(next)
    call(() => api.setSetting(STREAK_VIEWER_KEY, JSON.stringify(next)))
  }

  const emoji = settings.streak_emoji || '🔥'
  const cyberpunk = settings.cyberpunk_skin === '1'

  return (
    <div className="settings" ref={ref}>
      <button className="pfp" onClick={() => { setOpen(!open); setPanel(null) }} aria-label="settings">
        {emoji}
        <span className="streak-badge">{streak}</span>
        <Haptic />
      </button>

      {open && !panel && (
        <div className="dropdown">
          <button onClick={() => setPanel('categories')}>Change category colors<Haptic /></button>
          <button onClick={() => setPanel('daily')}>Change daily tasks + colors<Haptic /></button>
          <button
            onClick={() => {
              setViewerHidden(streakViewerHidden(settings[STREAK_VIEWER_KEY]))
              setPanel('viewer')
            }}
          >
            Streak Viewer
            <Haptic />
          </button>
          <button onClick={() => setPanel('background')}>Change background color<Haptic /></button>
          <button onClick={() => { setEmojiDraft(emoji); setPanel('emoji') }}>Change streak emoji<Haptic /></button>
          {/* A setting rather than local state, so the skin follows the account
              to every device like the background color does. */}
          <button
            role="switch"
            aria-checked={cyberpunk}
            onClick={() => call(() => api.setSetting('cyberpunk_skin', cyberpunk ? '0' : '1'))}
          >
            {cyberpunk ? '◉' : '○'} Cyberpunk skin
            <Haptic />
          </button>
          <button onClick={() => { setOpen(false); onShowTour?.() }}>Show intro tour<Haptic /></button>
          <button
            onClick={() => {
              // The stored value is a JSON array; the editor is one URL per
              // line because that's the whole UI this needs.
              let lines = ''
              try { lines = (JSON.parse(settings.failover_origins || '[]') || []).join('\n') }
              catch { lines = '' }
              setFailoverDraft(lines)
              setSyncStatus(null)
              api.syncStatus().then(setSyncStatus).catch(() => {})
              setPanel('failover')
            }}
          >
            Backups &amp; failover
            <Haptic />
          </button>
          {/* Streak Notes is a separate app on the same origin, so this is a
              plain navigation: one oauth2-proxy session already covers both
              and there is no second login on the way over. */}
          <button className="launch-notes" onClick={() => { window.location.href = NOTES_URL }}>
            Launch Streak notes
            <Haptic />
          </button>
          {/* Send is part of this app now; this opens the same panel as the
              green half of the dock. */}
          <button className="launch-send" onClick={() => { setOpen(false); setPanel(null); onOpenSend() }}>
            Open Streak Send
            <Haptic />
          </button>
          <div className="settings-version">Version {VERSION}</div>
        </div>
      )}

      {open && panel === 'emoji' && (
        <div className="dropdown panel">
          <div className="panel-title">Streak emoji</div>
          <div className="panel-row">
            <input
              value={emojiDraft}
              maxLength={16}
              autoFocus
              onFocus={(e) => e.target.select()}
              onChange={(e) => setEmojiDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && emojiDraft.trim()) {
                  call(() => api.setSetting('streak_emoji', emojiDraft.trim()))
                }
              }}
            />
            <button
              className="panel-save"
              disabled={!emojiDraft.trim()}
              onClick={() => call(() => api.setSetting('streak_emoji', emojiDraft.trim()))}
            >
              Save
              <Haptic />
            </button>
          </div>
          <div className="panel-row">
            <span className="panel-hint">current streak: {streak}</span>
          </div>
        </div>
      )}

      {open && panel === 'failover' && (
        <div className="dropdown panel">
          <div className="panel-title">Failover chain</div>
          <div className="panel-row">
            <span className="panel-hint">
              One URL per line, most preferred first: host, then backups, then
              a buddy mirror. Every device tries them in this order and stops
              at the first one that answers.
            </span>
          </div>
          <textarea
            className="failover-edit"
            rows={4}
            placeholder={'https://host.tailXXXX.ts.net\nhttps://backup.tailXXXX.ts.net\nhttps://buddy.tailXXXX.ts.net:8443'}
            value={failoverDraft}
            onChange={(e) => setFailoverDraft(e.target.value)}
          />
          <div className="panel-row">
            <button
              className="panel-save"
              onClick={() => {
                const list = failoverDraft
                  .split('\n').map((s) => s.trim().replace(/\/+$/, ''))
                  .filter(Boolean)
                call(() => api.setSetting('failover_origins', JSON.stringify(list)))
              }}
            >
              Save
              <Haptic />
            </button>
            <button onClick={() => call(() => api.syncNow())}>Sync now<Haptic /></button>
          </div>
          {syncStatus && (
            <div className="panel-row">
              <span className="panel-hint">
                {syncStatus.role
                  ? `This node: ${syncStatus.role}` +
                    (syncStatus.upstream ? ` → ${syncStatus.upstream}` : '') +
                    (syncStatus.last_ok ? ` · last sync ${new Date(syncStatus.last_ok).toLocaleTimeString()}` : '') +
                    (syncStatus.last_error ? ` · last error: ${syncStatus.last_error}` : '')
                  : 'Sync is not configured on this node (single-node install).'}
              </span>
            </div>
          )}
        </div>
      )}

      {open && panel === 'categories' && (
        <div className="dropdown panel">
          <div className="panel-title">Categories</div>
          {categories.map((c) => (
            <div key={c.id} className="panel-row">
              <input
                type="color"
                value={c.color}
                onChange={(e) => updateCategory(c, { color: e.target.value })}
              />
              <input
                defaultValue={c.name}
                onBlur={(e) => e.target.value !== c.name && updateCategory(c, { name: e.target.value })}
              />
              <button
                className="danger"
                onClick={() => call(() => api.deleteCategory(c.id))}
              >
                ✕
                <Haptic kind="warning" />
              </button>
            </div>
          ))}
          <button
            onClick={() => call(() => api.createCategory({ name: 'New category', color: '#7a7a7a' }))}
          >
            + Add category
            <Haptic />
          </button>
        </div>
      )}

      {open && panel === 'daily' && (
        <div className="dropdown panel">
          <div className="panel-title">Daily tasks (up to 5 per day shown on the page)</div>
          {dailyTasks.map((d) => {
            const mask = d.days_mask ?? EVERY_DAY
            return (
              <div key={d.id} className="panel-item">
                <div className="panel-row">
                  <input
                    type="color"
                    value={d.color}
                    onChange={(e) => updateDaily(d, { color: e.target.value })}
                  />
                  <input
                    defaultValue={d.name}
                    onBlur={(e) => e.target.value !== d.name && updateDaily(d, { name: e.target.value })}
                  />
                  <button
                    className="danger"
                    onClick={() => call(() => api.deleteDailyTask(d.id))}
                  >
                    ✕
                    <Haptic kind="warning" />
                  </button>
                </div>
                <div className="panel-row panel-days">
                  {DAY_LETTERS.map((letter, i) => {
                    const on = (mask & (1 << i)) !== 0
                    return (
                      <button
                        key={i}
                        type="button"
                        className={`day-toggle ${on ? 'on' : ''}`}
                        title={DAY_NAMES[i]}
                        aria-pressed={on}
                        onClick={() => updateDaily(d, { days_mask: mask ^ (1 << i) })}
                      >
                        {letter}
                        <Haptic />
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
          <div className="panel-row">
            <span className="panel-hint">Turn every day off to park a task.</span>
          </div>
          <button
            onClick={() => call(() => api.createDailyTask({ name: 'New daily task', color: '#f9e2ce' }, todayIso()))}
          >
            + Add daily task
            <Haptic />
          </button>
        </div>
      )}

      {open && panel === 'viewer' && (
        <div className="dropdown panel">
          <div className="panel-title">Streak Viewer</div>
          <div className="panel-row">
            <span className="panel-hint">
              Checked daily tasks color the calendar. The streak count and the
              daily bar still use every task.
            </span>
          </div>
          {dailyTasks.map((d) => {
            const on = !viewerHidden.includes(d.uid)
            return (
              <button
                key={d.id}
                type="button"
                role="checkbox"
                aria-checked={on}
                className={`viewer-toggle ${on ? 'on' : ''}`}
                // A backend that predates the uid field gives the setting
                // nothing to name the task by, so it always counts there.
                disabled={!d.uid}
                onClick={() => toggleViewer(d.uid)}
              >
                <span className="viewer-check">{on ? '☑' : '☐'}</span>
                <span className="viewer-swatch" style={{ background: d.color }} />
                <span className="viewer-name">{d.name}</span>
                {/* Parked tasks are due on no day, so they never color
                    anything whichever way this is set. */}
                {(d.days_mask ?? EVERY_DAY) === 0 && <span className="viewer-note">parked</span>}
                <Haptic />
              </button>
            )
          })}
          {dailyTasks.length === 0 && (
            <div className="panel-row"><span className="panel-hint">No daily tasks yet.</span></div>
          )}
          {dailyTasks.length > 0 && dailyTasks.every((d) => d.uid && viewerHidden.includes(d.uid)) && (
            <div className="panel-row">
              <span className="panel-hint">Nothing checked, so the calendar stays uncolored.</span>
            </div>
          )}
        </div>
      )}

      {open && panel === 'background' && (
        <div className="dropdown panel">
          <div className="panel-title">Background color</div>
          <div className="panel-row">
            <input
              type="color"
              value={settings.background_color || '#191919'}
              onChange={(e) => call(() => api.setSetting('background_color', e.target.value))}
            />
            <span>Main background</span>
          </div>
        </div>
      )}
    </div>
  )
}
