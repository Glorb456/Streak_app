import React, { useLayoutEffect, useRef, useState } from 'react'
import { todayIso } from '../dates.js'
import { peekHeight } from '../peek.js'
import { useDragOrder } from '../useDragOrder.js'
import Haptic from './Haptic.jsx'
import NoteIcon, { hasNotes } from './NoteIcon.jsx'

// Mobile-only (shown via CSS below 640px): full-size, scrollable list of the
// selected day's tasks, since the calendar collapses to dots on phones.
// Tap the circle to toggle done, tap the card to edit, + to add, and drag the
// ☰ handle on the right to reorder the day.
//
// The phone page itself never scrolls: this list takes whatever height is left
// between the calendar and the dock, and scrolls inside. When it overflows it
// is shortened a little where needed so a partial row always peeks out at the
// bottom (peek.js) — otherwise a list cut on a row boundary is
// indistinguishable from one that simply ends there.
export default function DayTaskList({
  selectedDay, tasks, hideDone, categories, firstTodayId,
  onToggleTask, onEditTask, onNewTask, onReorder, onDragActive,
}) {
  const catById = Object.fromEntries(categories.map((c) => [c.id, c]))
  const dayTasks = tasks.filter((t) => t.due_date === selectedDay)
  const { setItemRef, dragProps, draggingId, wasDragged } = useDragOrder(
    dayTasks.map((t) => t.id),
    (ids) => onReorder(selectedDay, ids),
    onDragActive
  )
  // Measured after every render (a handful of rows; cheap) and on any change
  // to the space the slot gets. Only ever set when the value changes, and the
  // cap changes neither the slot nor the rows, so this settles in one pass.
  const slotRef = useRef(null)
  const listRef = useRef(null)
  const itemsRef = useRef(null)
  const [cap, setCap] = useState(null)
  const measureRef = useRef(() => {})
  measureRef.current = () => {
    const slot = slotRef.current
    const list = listRef.current
    const items = itemsRef.current
    if (!slot || !list || !items) return
    // The list's own chrome (header, borders) is whatever isn't the scroller.
    const chrome = list.offsetHeight - items.offsetHeight
    const rows = [...items.children]
      .filter((el) => el.classList.contains('day-list-item'))
      .map((el) => el.offsetHeight)
    const next = peekHeight(slot.clientHeight - chrome, rows)
    setCap((cur) => (cur === next ? cur : next))
  }
  useLayoutEffect(() => { measureRef.current() })
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(() => measureRef.current())
    ro.observe(slotRef.current)
    return () => ro.disconnect()
  }, [])

  const label =
    selectedDay === todayIso()
      ? 'Today'
      : new Date(selectedDay + 'T00:00:00').toLocaleDateString(undefined, {
          weekday: 'short', month: 'short', day: 'numeric',
        })

  return (
    <div className="day-list-slot" ref={slotRef}>
      <div className={`day-list ${cap !== null ? 'capped' : ''}`} ref={listRef}>
        <div className="day-list-header">
          <span>Tasks — {label}</span>
          <button className="day-list-add" onClick={() => onNewTask(selectedDay)}>
            + Add
            <Haptic />
          </button>
        </div>
        <div
          className="day-list-items"
          ref={itemsRef}
          style={cap !== null ? { height: cap } : undefined}
        >
          {dayTasks.length === 0 && (
            <div className="day-list-empty">
              {hideDone ? 'Nothing left to do' : 'No tasks'}
            </div>
          )}
          {dayTasks.map((t) => {
            const cat = catById[t.category_id]
            return (
              <div
                key={t.id}
                ref={setItemRef(t.id)}
                className={[
                  'day-list-item',
                  t.done ? 'done' : '',
                  t.id === firstTodayId ? 'first-today' : '',
                  t.id === draggingId ? 'dragging' : '',
                ].join(' ')}
                // The pointerup that ends a drag still emits a click on the row,
                // which would open the task that was just dropped.
                onClick={() => { if (!wasDragged()) onEditTask(t) }}
              >
                {/* First child: the circle and the ☰ handle are positioned so
                    they stay above it, which leaves the text and the chip as
                    the part of the row that ticks for "open". */}
                <Haptic />
                <button
                  className="check-circle"
                  onClick={(e) => { e.stopPropagation(); onToggleTask(t) }}
                  aria-label="toggle done"
                >
                  <Haptic kind={t.done ? 'light' : 'heavy'} />
                </button>
                <span className="task-desc">
                  {t.description || '(untitled)'}
                  {hasNotes(t) && <NoteIcon />}
                </span>
                {cat && (
                  <span className="task-cat" style={{ background: cat.color }}>
                    {cat.name}
                  </span>
                )}
                {/* Rightmost, outside the category chip. touch-action:none in the
                    CSS is what stops the browser taking the gesture as a scroll;
                    without it a drag from here never reaches pointermove. */}
                <button
                  type="button"
                  className="drag-handle"
                  aria-label="reorder task"
                  onClick={(e) => e.stopPropagation()}
                  {...dragProps(t.id)}
                >
                  <span /><span /><span />
                </button>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
