import React, { useEffect, useRef, useState } from 'react'
import Haptic from '../components/Haptic.jsx'
import { MAX_RETENTION_DAYS, countOlderThan, retentionLabel } from './chat.js'

const PRESETS = [1, 7, 30, 90]

// The Send panel's title bar: its name, the ⚙ menu (clear history, clear
// time) and a close button. The dock button toggles the panel too; the ×
// is here because on a desktop the window sits a long way from the dock's
// small button, the way a chat window carries its own close.
export default function SendHeader({ items, retentionDays, onClear, onSetRetention, onClose, onMenuChange }) {
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState(null) // null | 'retention'
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const ref = useRef(null)

  useEffect(() => { onMenuChange(open) }, [open, onMenuChange])

  const close = () => { setOpen(false); setPanel(null) }

  useEffect(() => {
    const onClick = (e) => {
      // A target detached mid-click was an element React swapped out during
      // the click (menu -> panel); that is an inside click even though
      // contains() can't see it.
      if (!e.target.isConnected) return
      if (ref.current && !ref.current.contains(e.target)) close()
    }
    const onKey = (e) => { if (e.key === 'Escape') close() }
    document.addEventListener('click', onClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [])

  const clear = async () => {
    close()
    if (!confirm('Delete every message and file from the host? This cannot be undone.')) return
    await onClear()
  }

  const days = Number(draft)
  const valid = Number.isInteger(days) && days >= 1 && days <= MAX_RETENTION_DAYS

  const save = async () => {
    if (!valid || busy) return
    // Shortening the clear time deletes what is already past it, at once and
    // for good, so say how much before doing it.
    const doomed = countOlderThan(items, days)
    if (doomed && !confirm(
      `${doomed} ${doomed === 1 ? 'item is' : 'items are'} older than ${retentionLabel(days)} `
      + 'and will be deleted from the host now. Continue?',
    )) return
    setBusy(true)
    try {
      await onSetRetention(days)
      close()
    } finally {
      setBusy(false)
    }
  }

  return (
    <header className="send-top">
      <span className="send-title">Streak Send</span>

      <div className="send-settings" ref={ref}>
        <button
          type="button"
          className="send-icon-btn"
          aria-label="Send settings"
          aria-expanded={open}
          onClick={() => { setOpen((v) => !v); setPanel(null) }}
        >
          ⚙
          <Haptic />
        </button>

        {open && !panel && (
          <div className="send-menu">
            <button type="button" className="danger" onClick={clear}>
              Clear history
              <Haptic kind="warning" />
            </button>
            <button
              type="button"
              onClick={() => { setDraft(String(retentionDays)); setPanel('retention') }}
            >
              Change clear time
              <span className="send-menu-value">{retentionLabel(retentionDays)}</span>
              <Haptic />
            </button>
          </div>
        )}

        {open && panel === 'retention' && (
          <div className="send-menu retention">
            <div className="send-menu-title">Clear time</div>
            <p className="send-menu-hint">
              Messages and files are deleted from the host this long after
              they were sent.
            </p>
            <div className="send-presets">
              {PRESETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={days === d ? 'on' : ''}
                  onClick={() => setDraft(String(d))}
                >
                  {retentionLabel(d)}
                  <Haptic />
                </button>
              ))}
            </div>
            <div className="send-menu-row">
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_RETENTION_DAYS}
                value={draft}
                aria-label="days to keep"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') save() }}
              />
              <span className="send-menu-unit">days</span>
              <button type="button" className="send-menu-save" disabled={!valid || busy} onClick={save}>
                Save
                <Haptic />
              </button>
            </div>
          </div>
        )}
      </div>

      <button
        type="button"
        className="send-icon-btn"
        aria-label="Close Streak Send"
        title="Close"
        onClick={onClose}
      >
        ×
        <Haptic />
      </button>
    </header>
  )
}
