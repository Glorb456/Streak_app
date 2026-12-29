// The pure half of undo/redo: which key presses mean it, and how to say what
// happened. The history itself lives on the server (backend/app/history.py),
// so it covers every device and Claude's changes too.

// Inputs that hold no text. A tapped checkbox keeps focus, and Ctrl+Z right
// after it has to undo the tick, not be left to the browser.
const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'])

/** True where the browser's own text undo should get the keys. */
export function isTextField(el) {
  if (!el) return false
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true
  return el.tagName === 'INPUT' && !NOT_TEXT.has(el.type)
}

/** 'undo' for Ctrl/Cmd+Z, 'redo' for Ctrl/Cmd+Y and Ctrl/Cmd+Shift+Z, or null.
 *  Holding the keys down doesn't repeat: that would run through a day's work. */
export function undoKey(e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.repeat || e.defaultPrevented) return null
  if (isTextField(e.target)) return null
  const key = e.key?.toLowerCase()
  if (key === 'z') return e.shiftKey ? 'redo' : 'undo'
  if (key === 'y' && !e.shiftKey) return 'redo'
  return null
}

const VERBS = { create: 'added', update: 'edited', delete: 'deleted', habit: 'ticked' }

/** One line for the toast. `step` is the server's answer. */
export function describeStep(action, step) {
  const name = `“${step.name.trim() || 'Untitled'}”`
  let what = step.kind === 'reorder'
    ? `reordered ${step.day}`
    : `${VERBS[step.kind] || 'changed'} ${name}`
  // The daily bar can tick a past day, which may not be the one on screen.
  if (step.kind === 'habit') what += ` on ${step.day}`
  if (step.source === 'claude') what = `Claude ${what}`
  return `${action === 'undo' ? 'Undid' : 'Redid'}: ${what}`
}

/** Why an undo or redo didn't happen; null for an ordinary failure. */
export function describeRefusal(action, status) {
  if (status === 404) return `Nothing to ${action}`
  if (status === 409) return `Can't ${action} that: it was changed again since`
  return null
}
