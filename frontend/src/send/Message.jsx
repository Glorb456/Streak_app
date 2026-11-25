import React from 'react'
import { api } from './api.js'
import { fitImage, formatSize, linkify } from './chat.js'

function DownloadIcon() {
  return (
    <span className="send-dl-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
        strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 4v11" />
        <path d="M7 10.5l5 5 5-5" />
        <path d="M5 20h14" />
      </svg>
    </span>
  )
}

// One sent item. Text and images are drawn in the chat; anything else —
// including a text too long for a bubble, which the server stored as a .txt —
// is its name and a download icon. A pending item is the same bubble, dimmed,
// with a progress bar under it until the server has it.
export default function Message({ item, time, preview, onImageLoad }) {
  const { pending } = item
  let body

  if (item.kind === 'text') {
    body = (
      <div className="send-bubble text">
        {linkify(item.text).map((part, i) => (part.href
          ? <a key={i} href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>
          : <React.Fragment key={i}>{part.text}</React.Fragment>))}
      </div>
    )
  } else if (item.kind === 'image') {
    const fit = fitImage(item.width, item.height)
    const img = (
      <img
        src={preview || api.fileUrl(item.id, { inline: true })}
        alt={item.name}
        loading="lazy"
        decoding="async"
        // The space is reserved from the measured size, so a picture loading
        // in above the bottom doesn't shove the conversation down.
        style={fit ? { width: fit.width, aspectRatio: `${item.width} / ${item.height}` } : undefined}
        onLoad={onImageLoad}
      />
    )
    body = pending
      ? <div className="send-bubble image">{img}</div>
      : (
        <a
          className="send-bubble image"
          href={api.fileUrl(item.id, { inline: true })}
          target="_blank"
          rel="noopener noreferrer"
          title={item.name}
        >
          {img}
        </a>
      )
  } else {
    const inner = (
      <>
        <span className="send-file-name">{item.name}</span>
        <DownloadIcon />
      </>
    )
    body = pending
      ? <div className="send-bubble file">{inner}</div>
      : (
        <a
          className="send-bubble file"
          href={api.fileUrl(item.id)}
          download={item.name}
          title={`Download ${item.name} (${formatSize(item.size)})`}
        >
          {inner}
        </a>
      )
  }

  return (
    <div className={`send-msg${pending ? ' pending' : ''}`}>
      {body}
      {pending && item.progress != null && (
        <div className="send-progress" aria-label="sending">
          <span style={{ width: `${Math.round(item.progress * 100)}%` }} />
        </div>
      )}
      {time && <div className="send-msg-time">{time}</div>}
    </div>
  )
}
