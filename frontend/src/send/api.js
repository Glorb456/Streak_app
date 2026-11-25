const BASE = '/api/send'

// Behind oauth2-proxy an expired session answers /api with a 401 rather than
// a redirect (--api-route=^/api). Reload, so the browser follows the login hop
// instead of the poll failing quietly forever — the same rule as the other
// two apps, and what keeps one session across all three.
function expired(method, path) {
  window.location.reload()
  return new Error(`${method} ${path} -> 401 (session expired)`)
}

// The store answers with a readable reason ("not enough free disk space on
// the host"); surfacing it beats "POST /files -> 507".
function failure(status, detail, method, path) {
  const message = typeof detail === 'string' && detail
    ? detail
    : status === 413 ? 'that is too large to send' : `${method} ${path} -> ${status}`
  const err = new Error(message)
  err.status = status
  return err
}

async function req(path, opts = {}) {
  const method = opts.method || 'GET'
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  })
  if (res.status === 401) throw expired(method, path)
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.json()).detail } catch { /* no body, or nginx's HTML */ }
    throw failure(res.status, detail, method, path)
  }
  return res.json()
}

// One file as the raw request body. XHR rather than fetch because fetch
// still cannot report upload progress, and a photo over a phone connection
// is long enough to want a bar. Image dimensions ride along so the chat can
// size the bubble before the picture loads.
function uploadFile(file, { width, height } = {}, onProgress = () => {}) {
  const params = new URLSearchParams({ name: file.name || 'file' })
  if (width && height) { params.set('w', width); params.set('h', height) }
  const path = `/files?${params}`
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${BASE}${path}`)
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total) }
    xhr.onload = () => {
      if (xhr.status === 401) return reject(expired('POST', path))
      let body = null
      try { body = JSON.parse(xhr.responseText) } catch { /* not JSON */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        return reject(failure(xhr.status, body?.detail, 'POST', '/files'))
      }
      resolve(body)
    }
    xhr.onerror = () => reject(new Error('the upload was interrupted — check the connection'))
    xhr.send(file)
  })
}

export const api = {
  items: () => req('/items'),
  sendText: (text) => req('/text', { method: 'POST', body: JSON.stringify({ text }) }),
  uploadFile,
  clear: () => req('/items', { method: 'DELETE' }),
  setRetention: (days) =>
    req('/settings', { method: 'PUT', body: JSON.stringify({ retention_days: days }) }),
  // Images are only ever served inline when the server sniffed them as one;
  // everything else comes back as an attachment whatever this asks for.
  fileUrl: (id, { inline = false } = {}) => `${BASE}/items/${id}/file${inline ? '?inline=1' : ''}`,
}
