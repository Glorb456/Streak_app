// The pure half of the chat: how a list of items becomes rows on screen.
// Nothing here touches the DOM or the network, so all of it is unit-tested.

// Mirrors store.TEXT_LIMIT on the server, which is what actually decides.
// The client only needs it to draw the right pending bubble and to warn
// before a long message turns into a file.
export const TEXT_LIMIT = 200
export const MAX_RETENTION_DAYS = 365

// Counted the way the server counts: after trimming surrounding blank lines,
// in code points (Python's len), not UTF-16 units — so 200 emoji are still a
// bubble, as the server will make them.
export function isLongText(text) {
  return Array.from(text.replace(/^[\r\n]+|[\r\n]+$/g, '')).length > TEXT_LIMIT
}

// Consecutive items closer together than this share one timestamp, the way
// a messaging app stamps a burst rather than every line of it.
export const BURST_MS = 5 * 60 * 1000

const DAY_MS = 86400000

function startOfDay(ms) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// Calendar days between two instants in local time. Rounded, because a day
// with a DST change is 23 or 25 hours long.
function daysBetween(a, b) {
  return Math.round((startOfDay(b) - startOfDay(a)) / DAY_MS)
}

export function dayLabel(ms, now = Date.now()) {
  const ago = daysBetween(ms, now)
  if (ago === 0) return 'Today'
  if (ago === 1) return 'Yesterday'
  const d = new Date(ms)
  if (ago > 1 && ago < 7) return d.toLocaleDateString(undefined, { weekday: 'long' })
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return d.toLocaleDateString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

export function timeLabel(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

// Items (server ones, then pending ones) → what the chat draws, in order:
// a day separator wherever the local date changes, and a timestamp on the
// last item of each burst. created_at is epoch seconds, as the server sends it.
export function buildRows(items, now = Date.now()) {
  const rows = []
  let lastDay = null
  items.forEach((item, i) => {
    const ms = item.created_at * 1000
    const day = startOfDay(ms)
    if (day !== lastDay) {
      rows.push({ type: 'day', key: `day-${day}`, label: dayLabel(ms, now) })
      lastDay = day
    }
    const next = items[i + 1]
    const nextMs = next ? next.created_at * 1000 : null
    const endsBurst = next == null || nextMs - ms > BURST_MS || startOfDay(nextMs) !== day
    rows.push({ type: 'item', key: item.id, item, time: endsBurst ? timeLabel(ms) : null })
  })
  return rows
}

export function formatSize(bytes) {
  if (bytes == null) return ''
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let n = bytes / 1024
  let u = 0
  while (n >= 1024 && u < units.length - 1) { n /= 1024; u++ }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`
}

// http(s) links in a text bubble become clickable — sending a link from the
// phone to open it on the desktop is half of what this app is for. Trailing
// punctuation stays outside the link ("see https://x.com." links x.com).
const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi
const TRAILING = '.,;:!?]}\'"'

const count = (s, c) => s.split(c).length - 1

function trimUrl(url) {
  for (;;) {
    const c = url[url.length - 1]
    // A closing paren stays when it closes one inside the URL (Wikipedia's
    // Foo_(bar)), and goes when it closes the sentence's own "(see …)".
    if (c === ')' && count(url, ')') > count(url, '(')) url = url.slice(0, -1)
    else if (TRAILING.includes(c)) url = url.slice(0, -1)
    else return url
  }
}

export function linkify(text) {
  const parts = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    const url = trimUrl(m[0])
    if (m.index > last) parts.push({ text: text.slice(last, m.index) })
    parts.push({ text: url, href: url })
    last = m.index + url.length
  }
  if (last < text.length) parts.push({ text: text.slice(last) })
  return parts
}

// Image types the server will show inline. The server sniffs the bytes and
// has the final word; this only decides how a pending upload is drawn.
export const INLINE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']

export function isInlineImage(type) {
  return INLINE_TYPES.includes(type)
}

// Scale a picture down (never up) to fit a box, keeping its shape, so the
// bubble can be sized before the bytes arrive and the chat does not jump.
export function fitImage(width, height, maxW = 300, maxH = 340) {
  if (!width || !height) return null
  const scale = Math.min(1, maxW / width, maxH / height)
  return { width: Math.round(width * scale), height: Math.round(height * scale) }
}

// How many items a shorter clear time would delete the moment it is saved.
export function countOlderThan(items, days, now = Date.now()) {
  const cutoff = now / 1000 - days * 86400
  return items.filter((i) => i.created_at < cutoff).length
}

export function retentionLabel(days) {
  return days === 1 ? '1 day' : `${days} days`
}
