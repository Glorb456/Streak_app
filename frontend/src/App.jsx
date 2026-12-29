import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api.js'
import { failoverOnError, rememberFailover } from './failover.js'
import { servedFromCache } from './shellcache.js'
import { iso, monthWeeks, todayIso, MONTH_NAMES } from './dates.js'
import { applyVisibleOrder, firstTaskIdOn, orderTasks, tasksOn } from './tasks.js'
import { STREAK_VIEWER_KEY, streakViewerTasks } from './streaks.js'
import DailyBar from './components/DailyBar.jsx'
import Calendar from './components/Calendar.jsx'
import TaskModal from './components/TaskModal.jsx'
import SettingsMenu from './components/SettingsMenu.jsx'
import DayTaskList from './components/DayTaskList.jsx'
import SyncMenu from './components/SyncMenu.jsx'
import StickyNotes from './components/StickyNotes.jsx'
import Dock from './components/Dock.jsx'
import SendPanel from './send/SendPanel.jsx'
import ConflictsModal from './components/ConflictsModal.jsx'
import Onboarding, { needsOnboarding, markOnboarded } from './components/Onboarding.jsx'
import Haptic from './components/Haptic.jsx'
import ErrorToast from './components/ErrorToast.jsx'
import { notifyError, notifyInfo } from './notify.js'
import { describeRefusal, describeStep, undoKey } from './undo.js'

// True once, for a page opened at /?send (where the retired /send/ address
// now redirects). The query is dropped straight away so a reload, or the URL
// saved to a home screen afterwards, doesn't keep reopening it.
function openSendFromUrl() {
  const params = new URLSearchParams(window.location.search)
  if (!params.has('send')) return false
  params.delete('send')
  const rest = params.toString()
  window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash)
  return true
}

export default function App() {
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth())

  const [categories, setCategories] = useState([])
  const [dailyTasks, setDailyTasks] = useState([])
  const [settings, setSettings] = useState({})
  const [tasks, setTasks] = useState([])
  const [completions, setCompletions] = useState([])
  const [streak, setStreak] = useState(0)

  const [online, setOnline] = useState(navigator.onLine)
  const [syncing, setSyncing] = useState(false)
  // What the sync menu reports: when data last landed, why it stopped, and
  // whether this page was served by the service worker instead of the server.
  const [lastSyncAt, setLastSyncAt] = useState(null)
  const [syncError, setSyncError] = useState(null)
  const [fromCache, setFromCache] = useState(false)
  // Multi-node sync bookkeeping: unresolved-conflict count for the badge,
  // and whether the resolver modal is open.
  const [syncInfo, setSyncInfo] = useState(null)
  const [conflictsOpen, setConflictsOpen] = useState(false)
  const [modal, setModal] = useState(null) // {mode:'new', date} | {mode:'edit', task}
  // A drag pauses the poll for the same reason an open modal does: a refresh
  // landing mid-drag would swap the rows out from under the pointer.
  const [dragging, setDragging] = useState(false)
  // Single-clicking a day selects it; the daily bar shows that day's status.
  const [selectedDay, setSelectedDay] = useState(todayIso())
  // First-run tour; reopenable from the settings menu.
  const [showTour, setShowTour] = useState(() => needsOnboarding())
  // Which dock panel is open: null | 'notes' (the sticky pad) | 'send'. One
  // value, so the two can never be open together. /?send opens Send — the
  // old /send/ address redirects there, as do the other apps' links to it.
  const [dockPanel, setDockPanel] = useState(() => (openSendFromUrl() ? 'send' : null))
  const dockRef = useRef(null)
  const notesLaunchRef = useRef(null)
  const toggleDockPanel = (which) => setDockPanel((cur) => (cur === which ? null : which))
  const closeDockPanel = useCallback(() => setDockPanel(null), [])

  const weeks = useMemo(() => monthWeeks(year, month), [year, month])
  const rangeStart = iso(weeks[0][0])
  const rangeEnd = iso(weeks[weeks.length - 1][6])

  const syncAll = useCallback(async () => {
    if (!navigator.onLine) return
    setSyncing(true)
    try {
      const [cats, daily, sett, ts, comps, stk, sst] = await Promise.all([
        api.categories(),
        api.dailyTasks(),
        api.settings(),
        api.tasks(rangeStart, rangeEnd),
        api.completions(rangeStart, rangeEnd),
        api.streak(todayIso()),
        // Conflict count + node role; must never take the whole sync down
        // with it (e.g. an older backend without the sync routes).
        api.syncStatus().catch(() => null),
      ])
      setCategories(cats)
      setDailyTasks(daily)
      setSettings(sett)
      setTasks(ts)
      setCompletions(comps)
      setStreak(stk.streak)
      setSyncInfo(sst)
      setLastSyncAt(Date.now())
      setSyncError(null)
      // Cache the failover chain while the server is reachable — the moment
      // it's needed is exactly the moment this server can't hand it over.
      rememberFailover(sett)
    } catch (e) {
      console.error('sync failed', e)
      setSyncError(e?.message || 'request failed')
      // The server may be gone, not just this request: walk the failover
      // chain (throttled; no-op when it's the network that's down).
      failoverOnError()
    } finally {
      setSyncing(false)
    }
  }, [rangeStart, rangeEnd])

  // Initial load + reload when the visible month changes.
  useEffect(() => { syncAll() }, [syncAll])

  // Asked once, at boot: the answer describes this page load and nothing else.
  useEffect(() => { servedFromCache().then(setFromCache) }, [])

  // Auto refresh every 5 seconds unless offline. Paused while a task popup
  // is open so a refresh can't race with (and briefly revert) live edits.
  const syncRef = useRef(syncAll)
  syncRef.current = syncAll
  const modalRef = useRef(null)
  modalRef.current = modal
  const draggingRef = useRef(false)
  draggingRef.current = dragging
  useEffect(() => {
    const t = setInterval(() => {
      if (navigator.onLine && !modalRef.current && !draggingRef.current) syncRef.current()
    }, 5000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  const toggleDaily = async (dailyTask) => {
    const day = selectedDay
    const existing = completions.find(
      (c) => c.daily_task_id === dailyTask.id && c.day === day
    )
    const completed = !(existing && existing.completed)
    setCompletions((cs) => [
      ...cs.filter((c) => !(c.daily_task_id === dailyTask.id && c.day === day)),
      { daily_task_id: dailyTask.id, day, completed },
    ])
    try { await api.setCompletion({ daily_task_id: dailyTask.id, day, completed }) }
    catch { syncAll() }
  }

  const toggleTaskDone = async (task) => {
    const updated = { ...task, done: !task.done }
    setTasks((ts) => ts.map((t) => (t.id === task.id ? updated : t)))
    try { await api.updateTask(task.id, updated) }
    catch { syncAll() }
  }

  // Notion-style live edits from the task popup: persist immediately and
  // reflect on the calendar without closing the modal.
  const liveUpdateTask = async (task, data) => {
    try {
      const updated = await api.updateTask(task.id, data)
      setTasks((ts) => ts.map((t) => (t.id === task.id ? updated : t)))
    } catch (e) {
      notifyError(`Saving failed: ${e.message}`)
      syncAll()
    }
  }

  const saveTask = async (data, existing) => {
    try {
      if (existing) {
        const updated = await api.updateTask(existing.id, data)
        setTasks((ts) => ts.map((t) => (t.id === existing.id ? updated : t)))
      } else {
        const created = await api.createTask(data)
        // Ordered on read, so where this lands in the array doesn't matter —
        // the server gave it a position below its day's minimum, i.e. the top.
        setTasks((ts) => [...ts, created])
      }
      setModal(null)
    } catch (e) {
      // Leave the modal open so the typed task isn't silently lost.
      notifyError(`Saving failed: ${e.message}`)
      syncAll()
    }
  }

  // Resolves to whether the task is gone, so the modal can re-arm its Delete
  // button (and its live edits) after a failure.
  const removeTask = async (task) => {
    try {
      const gone = await api.deleteTask(task.id)
      setTasks((ts) => ts.filter((t) => t.id !== task.id))
      setModal(null)
      // The one way back on a phone, which has no Ctrl+Z.
      if (gone?.change) {
        notifyInfo(`Deleted “${task.description.trim() || 'Untitled'}”`, {
          label: 'Undo', run: () => stepHistory('undo', gone.change),
        })
      }
      return true
    } catch (e) {
      // Leave the modal open so it's clear the task survived.
      notifyError(`Delete failed: ${e.message}`)
      syncAll()
      return false
    }
  }

  // Undo or redo on the server, then re-read everything: the change may be on
  // any day, or be a daily tick that moves the streak. The toast says what
  // changed, since it can be off screen or have come from another device.
  const stepHistory = async (action, entry) => {
    try {
      const done = await api[action](entry)
      notifyInfo(describeStep(action, done), action === 'undo'
        ? { label: 'Redo', run: () => stepHistory('redo') }
        : { label: 'Undo', run: () => stepHistory('undo') })
    } catch (e) {
      const refusal = describeRefusal(action, e.status)
      if (refusal) notifyInfo(refusal)
      else notifyError(`${action === 'undo' ? 'Undo' : 'Redo'} failed: ${e.message}`)
    }
    syncRef.current()
  }

  // Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z. Off while something is open over the
  // calendar: the task popup would go on to save its own copy over the undo.
  useEffect(() => {
    const onKey = (e) => {
      const action = undoKey(e)
      if (!action || modal || dragging || conflictsOpen || showTour) return
      e.preventDefault()
      stepHistory(action)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  })

  const shiftMonth = (delta) => {
    const d = new Date(year, month + delta, 1)
    setYear(d.getFullYear())
    setMonth(d.getMonth())
  }
  const goToday = () => {
    const d = new Date()
    setYear(d.getFullYear())
    setMonth(d.getMonth())
    setSelectedDay(todayIso())
  }

  // Settings values are always strings server-side. The skin is a setting so
  // it follows the account across devices like everything else.
  const cyberpunk = settings.cyberpunk_skin === '1'
  // The skin owns its background (including the grid overlay painted in CSS),
  // so the user's background color only applies to the default look.
  const bg = cyberpunk ? '#0a0a0f' : settings.background_color || '#191919'

  // Streak Viewer: the daily tasks allowed to tint the calendar. Only the
  // calendar gets the filtered list; the daily bar and the streak count still
  // see every task.
  const streakViewerValue = settings[STREAK_VIEWER_KEY]
  const tintTasks = useMemo(
    () => streakViewerTasks(dailyTasks, streakViewerValue),
    [dailyTasks, streakViewerValue]
  )

  const hideDone = settings.hide_completed === '1'
  const editingId = modal?.mode === 'edit' ? modal.task.id : null
  // Filtered once here so the calendar and the mobile day list stay in step,
  // and so Calendar's week-height calculation sees the same list. The task
  // being edited is exempt, or checking it off yanks the card out from under
  // the open modal.
  const visibleTasks = useMemo(
    () => orderTasks(hideDone ? tasks.filter((t) => !t.done || t.id === editingId) : tasks),
    [tasks, hideDone, editingId]
  )

  // Derived from the *visible* list, so the highlight always sits on the row
  // actually rendered at the top of today — `hide done` retiring the first
  // task promotes the next one rather than leaving the colour on a hidden row.
  const firstTodayId = useMemo(
    () => firstTaskIdOn(visibleTasks, todayIso()),
    [visibleTasks]
  )

  // A drag only rearranges rows the user can see, but the endpoint renumbers a
  // whole day, so the hidden ones are dealt back into the slots they held
  // before the list is sent. Applied optimistically first: the rows have
  // already animated into place and snapping back would read as a failure.
  const reorderDay = async (dayIso, visibleOrder) => {
    const dayIds = tasksOn(tasks, dayIso).map((t) => t.id)
    const ids = applyVisibleOrder(
      dayIds,
      tasksOn(visibleTasks, dayIso).map((t) => t.id),
      visibleOrder
    )
    const pos = new Map(ids.map((id, i) => [id, i]))
    setTasks((ts) => ts.map((t) => (pos.has(t.id) ? { ...t, position: pos.get(t.id) } : t)))
    try {
      const day = await api.reorderTasks(dayIso, ids)
      const fresh = new Map(day.map((t) => [t.id, t]))
      setTasks((ts) => ts.map((t) => fresh.get(t.id) ?? t))
    } catch (e) {
      notifyError(`Reordering failed: ${e.message}`)
      syncAll()
    }
  }

  const toggleHideDone = async () => {
    const next = hideDone ? '0' : '1'
    setSettings((s) => ({ ...s, hide_completed: next }))
    try { await api.setSetting('hide_completed', next) }
    catch (e) { notifyError(`Saving failed: ${e.message}`); syncAll() }
  }

  // Keep the iOS status bar (and Android task switcher) in step with the
  // user's chosen background, which the static manifest can't know about.
  useEffect(() => {
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg)
  }, [bg])

  return (
    // Inline background only for the default look: the `background` shorthand
    // would wipe out the cyberpunk skin's CSS grid overlay.
    <div
      className={`app ${cyberpunk ? 'cyberpunk' : ''}`}
      style={cyberpunk ? undefined : { background: bg }}
    >
      <header className="topbar">
        {/* Grouped so .topbar keeps three flex children and the month nav
            stays centred. */}
        <div className="topbar-left">
          <SyncMenu
            online={online}
            syncing={syncing}
            lastSyncAt={lastSyncAt}
            syncError={syncError}
            fromCache={fromCache}
            syncInfo={syncInfo}
            conflicts={syncInfo?.conflicts || 0}
            onSyncNow={syncAll}
            onOpenConflicts={() => setConflictsOpen(true)}
          />
          <button
            className={`hide-done-btn ${hideDone ? 'on' : ''}`}
            onClick={toggleHideDone}
            aria-pressed={hideDone}
            title={hideDone ? 'Showing only unfinished tasks' : 'Hide completed tasks'}
          >
            {hideDone ? '☑' : '☐'} <span className="label">Hide done</span>
            <Haptic />
          </button>
          {syncInfo?.conflicts > 0 && (
            <button
              className="conflicts-btn"
              onClick={() => setConflictsOpen(true)}
              title="Two devices edited the same thing while apart — review"
            >
              ⚠ <span className="label">{syncInfo.conflicts}</span>
              <Haptic />
            </button>
          )}
        </div>
        <div className="month-nav">
          {/* Two spellings, one shown at a time by styles.css: the phone
              topbar is too tight for "September" and clipping it there reads
              as breakage. */}
          <span className="month-title">
            <span className="month-long">{MONTH_NAMES[month]}</span>
            <span className="month-short">{MONTH_NAMES[month].slice(0, 3)}</span>
            {' '}{year}
          </span>
          <button onClick={() => shiftMonth(-1)}>‹<Haptic /></button>
          <button onClick={goToday}>Today<Haptic /></button>
          <button onClick={() => shiftMonth(1)}>›<Haptic /></button>
        </div>
        <SettingsMenu
          categories={categories}
          dailyTasks={dailyTasks}
          settings={settings}
          streak={streak}
          onChanged={syncAll}
          onShowTour={() => setShowTour(true)}
          onOpenSend={() => setDockPanel('send')}
        />
      </header>

      {/* Uncapped: DailyBar filters to the selected weekday, then takes 5. */}
      <DailyBar
        dailyTasks={dailyTasks}
        completions={completions}
        selectedDay={selectedDay}
        onToggle={toggleDaily}
      />

      <Calendar
        weeks={weeks}
        month={month}
        tasks={visibleTasks}
        categories={categories}
        dailyTasks={tintTasks}
        completions={completions}
        selectedDay={selectedDay}
        firstTodayId={firstTodayId}
        onSelectDay={setSelectedDay}
        onToggleTask={toggleTaskDone}
        onNewTask={(date) => setModal({ mode: 'new', date })}
        onEditTask={(task) => setModal({ mode: 'edit', task })}
        onReorder={reorderDay}
        onDragActive={setDragging}
      />

      <DayTaskList
        selectedDay={selectedDay}
        tasks={visibleTasks}
        hideDone={hideDone}
        categories={categories}
        firstTodayId={firstTodayId}
        onToggleTask={toggleTaskDone}
        onEditTask={(task) => setModal({ mode: 'edit', task })}
        onNewTask={(date) => setModal({ mode: 'new', date })}
        onReorder={reorderDay}
        onDragActive={setDragging}
      />

      {/* In flow straight after the day list, which is what puts it at the
          bottom of a phone's screen; from 641px up it is pinned to the
          bottom-right corner instead. Outside the modal branch so it stays
          reachable either way. */}
      <Dock
        dockRef={dockRef}
        notesRef={notesLaunchRef}
        panel={dockPanel}
        onToggle={toggleDockPanel}
      />
      <StickyNotes
        open={dockPanel === 'notes'}
        onClose={closeDockPanel}
        anchorRef={notesLaunchRef}
        dockRef={dockRef}
      />
      {/* Always mounted: Send loads with the page, so opening it is instant,
          and a draft or an upload survives closing it. */}
      <SendPanel open={dockPanel === 'send'} onClose={closeDockPanel} />

      <ErrorToast />

      {conflictsOpen && (
        <ConflictsModal
          onClose={() => setConflictsOpen(false)}
          onChanged={syncAll}
        />
      )}

      {showTour && (
        <Onboarding onDone={() => { markOnboarded(); setShowTour(false) }} />
      )}

      {modal && (
        <TaskModal
          modal={modal}
          categories={categories}
          onSave={saveTask}
          onLive={liveUpdateTask}
          onDelete={removeTask}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  )
}
