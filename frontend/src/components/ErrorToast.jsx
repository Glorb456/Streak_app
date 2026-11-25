import React, { useEffect, useRef, useState } from 'react'
import { mergeToast, onNotify } from '../notify.js'
import Haptic from './Haptic.jsx'

// The one place errors are shown (see notify.js for why there is only one).
// Non-blocking, at the top of the screen so it never covers the dock or a
// modal's buttons, and gone on its own after a few quiet seconds — every new
// error restarts that clock, so a burst stays up until the burst is over.
const SHOW_MS = 6000

export default function ErrorToast() {
  const [toast, setToast] = useState(null)
  const seq = useRef(0)

  useEffect(() => onNotify((message) => {
    seq.current += 1
    const n = seq.current
    setToast((cur) => mergeToast(cur, message, n))
  }), [])

  useEffect(() => {
    if (!toast) return undefined
    const t = setTimeout(() => setToast(null), SHOW_MS)
    return () => clearTimeout(t)
  }, [toast?.seq])

  if (!toast) return null
  return (
    <div className="error-toast" role="alert">
      <span className="error-toast-msg">
        {toast.message}
        {toast.count > 1 && <span className="error-toast-count">×{toast.count}</span>}
      </span>
      <button type="button" aria-label="Dismiss" onClick={() => setToast(null)}>
        ×
        <Haptic />
      </button>
    </div>
  )
}
