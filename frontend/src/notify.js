// One error message on screen at a time.
//
// Failures used to be reported with alert(). On a slow or dropping connection
// several writes fail close together — a delete tapped again because nothing
// seemed to happen, a live edit saved on blur and again on close, the reorder
// behind a drag — and each one queued its own blocking alert, so the same
// "Saving failed" came back once per tap after it was dismissed. Errors now go
// to a single non-blocking toast (components/ErrorToast.jsx): a new error
// replaces the one showing, and a repeat of the same one only bumps a counter.

let listener = null

/** Report a failure to the user. Safe to call from anywhere, any number of
 *  times; with no toast mounted (tests, a crash during boot) it only logs. */
export function notifyError(message) {
  if (listener) listener(String(message))
  else console.error(message)
}

/** Say something that isn't an error, in the same toast. `action` is an
 *  optional button: { label, run }. */
export function notifyInfo(message, action = null) {
  listener?.(String(message), { info: true, action })
}

/** The toast subscribes here. One listener: there is one toast. */
export function onNotify(fn) {
  listener = fn
  return () => { if (listener === fn) listener = null }
}

/** The toast's next state when `message` arrives while `cur` is showing
 *  (null when nothing is). The same message again is the same toast with a
 *  count; a different one replaces it. `seq` changes on every arrival so the
 *  toast can restart its dismiss timer. An info message always replaces: its
 *  button belongs to the newest one. */
export function mergeToast(cur, message, seq, extra) {
  if (extra?.info) return { message, count: 1, seq, ...extra }
  if (cur && cur.message === message) return { message, count: cur.count + 1, seq }
  return { message, count: 1, seq }
}
