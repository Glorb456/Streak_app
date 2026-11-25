import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from './api.js'
import { buildRows, isInlineImage, isLongText, retentionLabel } from './chat.js'
import Composer from './Composer.jsx'
import Message from './Message.jsx'
import SendHeader from './SendHeader.jsx'
import { notifyError } from '../notify.js'
import './send.css'

// Streak Send, as a panel inside the task app rather than an app of its own.
// It is mounted with the rest of the page and stays mounted while closed, so
// the chat has already loaded by the time the dock button opens it, and the
// scroll position, a half-typed message and any upload in flight all survive
// closing and reopening it.
//
// Phones get it over the page, above the dock; desktops get a LinkedIn-style
// message window hung above the dock in the bottom-right corner (send.css).

// Same cadence as the task app: a file sent from the phone shows up on the
// desktop within a few seconds. Only while the panel is open, though; closed,
// it costs nothing, and opening it refreshes at once.
const POLL_MS = 5000
// Within this many pixels of the bottom counts as "reading the latest", and
// new items keep the view pinned there; scrolled further up, they don't.
const STICK_PX = 80

// Items are immutable once sent, so the same ids in the same order are the
// same list — and keeping the old array keeps React from redrawing the chat.
const sameItems = (a, b) => a.length === b.length && a.every((x, i) => x.id === b[i].id)
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

function measure(url) {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => resolve(null)
    img.src = url
  })
}

let tempSeq = 0
const tempId = () => `pending-${++tempSeq}`

export default function SendPanel({ open, onClose }) {
  const [items, setItems] = useState([])
  const [pending, setPending] = useState([])
  const [retentionDays, setRetentionDays] = useState(7)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const scroller = useRef(null)
  const stick = useRef(true)
  const openRef = useRef(open)
  openRef.current = open
  // The header's menu takes Escape first; the panel only closes on an Escape
  // that had no menu to close.
  const menuOpen = useRef(false)
  // Pictures sent from this tab keep drawing from the local copy after they
  // land, rather than flashing blank while the same bytes come back down.
  const previews = useRef(new Map())
  // Uploads go one at a time, in the order they were picked: the server
  // stamps an item when it arrives, so parallel uploads would land in the
  // order they happened to finish.
  const queue = useRef(Promise.resolve())

  const refresh = useCallback(async () => {
    try {
      const data = await api.items()
      setItems((prev) => (sameItems(prev, data.items) ? prev : data.items))
      setRetentionDays(data.retention_days)
      setError('')
    } catch (e) {
      setError(e.message)
    } finally {
      setLoaded(true)
    }
  }, [])

  // Loaded with the page, polled only while open. A hidden tab skips its
  // polls and catches up the moment it is shown.
  useEffect(() => {
    refresh()
    const tick = () => { if (openRef.current && !document.hidden) refresh() }
    const timer = setInterval(tick, POLL_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [refresh])

  const pin = () => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }
  const onScroll = () => {
    const el = scroller.current
    if (!el.clientHeight) return   // closed: display:none reports all zeros
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX
  }
  useLayoutEffect(() => { if (open && stick.current) pin() }, [items, pending, open])
  // Opening catches up straight away rather than on the next tick.
  useEffect(() => { if (open) refresh() }, [open, refresh])
  const onImageLoad = () => { if (stick.current) pin() }

  const addItem = (item) =>
    setItems((prev) => (prev.some((i) => i.id === item.id) ? prev : [...prev, item].sort(byId)))
  const dropPending = (id) => setPending((p) => p.filter((x) => x.id !== id))

  const sendText = async (text) => {
    const id = tempId()
    stick.current = true
    const now = Date.now() / 1000
    setPending((p) => [...p, isLongText(text)
      ? { id, pending: true, kind: 'file', name: 'message.txt', created_at: now }
      : { id, pending: true, kind: 'text', text, created_at: now }])
    try {
      addItem(await api.sendText(text))
    } catch (e) {
      notifyError(`Sending failed: ${e.message}`)
      throw e
    } finally {
      dropPending(id)
    }
  }

  const upload = async ({ id, file, preview, dims }) => {
    const progress = (f) => setPending((p) => p.map((x) => (x.id === id ? { ...x, progress: f } : x)))
    try {
      const item = await api.uploadFile(file, dims || {}, progress)
      if (preview && item.kind === 'image') previews.current.set(item.id, preview)
      else if (preview) URL.revokeObjectURL(preview)
      addItem(item)
    } catch (e) {
      if (preview) URL.revokeObjectURL(preview)
      notifyError(`Couldn't send ${file.name || 'that file'}: ${e.message}`)
    } finally {
      dropPending(id)
    }
  }

  const sendFiles = async (files) => {
    stick.current = true
    const jobs = await Promise.all(files.map(async (file) => {
      const preview = isInlineImage(file.type) ? URL.createObjectURL(file) : null
      const dims = preview ? await measure(preview) : null
      return { id: tempId(), file, preview, dims }
    }))
    setPending((p) => [...p, ...jobs.map(({ id, file, preview, dims }) => ({
      id,
      pending: true,
      kind: preview ? 'image' : 'file',
      name: file.name || 'file',
      size: file.size,
      progress: 0,
      preview,
      created_at: Date.now() / 1000,
      ...(dims || {}),
    }))])
    for (const job of jobs) queue.current = queue.current.then(() => upload(job))
  }

  const clear = async () => {
    try {
      await api.clear()
    } catch (e) {
      notifyError(`Clearing failed: ${e.message}`)
    }
    previews.current.forEach((url) => URL.revokeObjectURL(url))
    previews.current.clear()
    setItems([])
    refresh()
  }

  const setRetention = async (days) => {
    try {
      const r = await api.setRetention(days)
      setRetentionDays(r.retention_days)
    } catch (e) {
      notifyError(`Saving failed: ${e.message}`)
    }
    await refresh()
  }

  // Dropping files on the panel sends them. Without the preventDefault the
  // browser would navigate away to show the file instead.
  const carriesFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files')
  const dropHandlers = {
    onDragOver: (e) => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      setDragging(true)
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false)
    },
    onDrop: (e) => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      setDragging(false)
      const files = [...e.dataTransfer.files]
      if (files.length) sendFiles(files)
    },
  }

  const rows = useMemo(() => buildRows([...items, ...pending]), [items, pending])

  return (
    <section
      className={`send-panel dock-panel ${open ? 'open' : ''}`}
      aria-label="Streak Send"
      aria-hidden={!open}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !menuOpen.current) onClose()
      }}
      {...dropHandlers}
    >
      <SendHeader
        items={items}
        retentionDays={retentionDays}
        onClear={clear}
        onSetRetention={setRetention}
        onClose={onClose}
        onMenuChange={(v) => { menuOpen.current = v }}
      />

      {error && <div className="send-banner">{error}</div>}

      <main className="send-chat" ref={scroller} onScroll={onScroll}>
        <div className="send-chat-inner">
          {loaded && (
            <p className="send-retention-note">
              {rows.length ? '' : 'Send yourself a message or a file. '}
              Everything here is kept on the host for {retentionLabel(retentionDays)}, then deleted.
            </p>
          )}
          {rows.map((row) => (row.type === 'day'
            ? <div key={row.key} className="send-day">{row.label}</div>
            : (
              <Message
                key={row.key}
                item={row.item}
                time={row.time}
                preview={row.item.preview || previews.current.get(row.item.id)}
                onImageLoad={onImageLoad}
              />
            )))}
        </div>
      </main>

      <Composer onSendText={sendText} onSendFiles={sendFiles} />

      {dragging && <div className="send-drop-overlay">Drop to send</div>}
    </section>
  )
}
