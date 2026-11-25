import React from 'react'
import Haptic from './Haptic.jsx'

// The two launchers that share the bottom of the screen: Quick notes (the
// sticky pad) and Streak Send. App owns which one is open, and at most one is:
// tapping the open one closes it, tapping the other switches straight across.
//
// On a phone this is the bar at the bottom of the screen, split in half, and it
// stays visible while either panel is open, since the panels stop above it.
// From 641px up styles.css pins it to the bottom-right corner as two buttons,
// each with its panel hung above it.
export default function Dock({ dockRef, notesRef, panel, onToggle }) {
  const notesOpen = panel === 'notes'
  const sendOpen = panel === 'send'
  return (
    <div className="dock" ref={dockRef}>
      <button
        type="button"
        ref={notesRef}
        className={`sticky-launch ${notesOpen ? 'on' : ''}`}
        title="Quick notes"
        aria-label="Quick notes"
        aria-expanded={notesOpen}
        onClick={() => onToggle('notes')}
      >
        <img src="/icons/sticky_note_icon.png" alt="" draggable="false" />
        <span className="sticky-launch-label">Quick notes</span>
        <span className="sticky-launch-plus" aria-hidden="true">+</span>
        <Haptic />
      </button>
      <button
        type="button"
        className={`send-launch ${sendOpen ? 'on' : ''}`}
        title="Streak Send"
        aria-label="Streak Send"
        aria-expanded={sendOpen}
        onClick={() => onToggle('send')}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 3 10 14" />
          <path d="M21 3l-7 18-4-7-7-4 18-7z" />
        </svg>
        <span className="send-launch-label">Streak Send</span>
        <Haptic />
      </button>
    </div>
  )
}
