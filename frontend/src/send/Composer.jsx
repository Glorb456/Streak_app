import React, { useLayoutEffect, useRef, useState } from 'react'
import Haptic from '../components/Haptic.jsx'
import { TEXT_LIMIT, isLongText } from './chat.js'

const MAX_HEIGHT = 160

// On a phone Return is a new line and the arrow sends, as in Messages; with a
// keyboard and a mouse, Enter sends and Shift+Enter breaks the line.
const touch = () => window.matchMedia?.('(pointer: coarse)').matches

export default function Composer({ onSendText, onSendFiles }) {
  const [text, setText] = useState('')
  const area = useRef(null)
  const picker = useRef(null)

  // Grow with the text up to a few lines, then scroll inside.
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    // The panel mounts hidden (display:none measures 0), and a 0px height
    // would stick until the next keystroke. Left at auto, one row shows.
    if (!el.scrollHeight) return
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`
  }, [text])

  const submit = () => {
    if (!text.trim()) return
    const sent = text
    setText('')
    // A failed send puts the text back, unless something new was typed in
    // the meantime — a long paste should never be lost to a dropped request.
    onSendText(sent).catch(() => setText((cur) => cur || sent))
    // Keep the keyboard up on a phone, ready for the next line.
    area.current?.focus()
  }

  const onKeyDown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || touch()) return
    e.preventDefault()
    submit()
  }

  // A pasted screenshot is sent as an image. Only when the clipboard holds no
  // text, though: Office on Windows puts a picture of the copied cells beside
  // the text, and a paste from a spreadsheet should still be the text.
  const onPaste = (e) => {
    const files = [...(e.clipboardData?.files ?? [])]
    if (!files.length || e.clipboardData.getData('text/plain')) return
    e.preventDefault()
    onSendFiles(files)
  }

  return (
    <div className="send-composer-wrap">
      {isLongText(text) && (
        <div className="send-composer-hint">
          Over {TEXT_LIMIT} characters — this sends as a .txt file
        </div>
      )}
      <form className="send-composer" onSubmit={(e) => { e.preventDefault(); submit() }}>
        <button
          type="button"
          className="send-attach"
          aria-label="Send a file"
          title="Send a file"
          onClick={() => picker.current?.click()}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
            strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <Haptic />
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...e.target.files]
            // Cleared so picking the same file again still fires a change.
            e.target.value = ''
            if (files.length) onSendFiles(files)
          }}
        />
        <textarea
          ref={area}
          rows={1}
          value={text}
          placeholder="Message"
          aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        {/* type="button" + onClick rather than a submit: a tap lands on the
            <Haptic> label, and a label's own activation behaviour replaces the
            button's, so a submit button would tick and send nothing. The
            mousedown guard keeps the keyboard up on a phone. */}
        <button
          type="button"
          className="send-submit"
          aria-label="Send"
          disabled={!text.trim()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={submit}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
            strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 19V5M6 11l6-6 6 6" />
          </svg>
          <Haptic />
        </button>
      </form>
    </div>
  )
}
