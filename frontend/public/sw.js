// App-shell cache, and nothing more. This exists for exactly one scenario:
// the origin this PWA was installed from is unreachable (host machine off),
// and the app must still *open* so failover.js can walk the chain and
// redirect to a live backup. Everything the old README warned a service
// worker would fight is excluded up front:
//
//   - /api, /notes and /send are never touched, so the 5s poll and every
//     backend always hit the network, and Streak Notes is its own app (/send
//     is only a redirect now — Send is a panel in this app — and stays
//     excluded so that redirect is always the server's),
//   - /oauth2 is never touched, and redirect responses are passed through
//     uncached, so login flows behave exactly as before,
//   - only same-origin GETs are considered at all.
//
// Strategy is network-first: online behaviour is byte-for-byte what the
// server serves; the cache only ever answers when the network cannot.
//
// This file itself must stay outside oauth2-proxy's auth (--skip-auth-route
// in docker-compose.yml). The browser re-fetches it after every navigation to
// look for an update, logged out included, and behind auth that fetch starts
// a login of its own that replaces the CSRF cookie of the one the user is
// in the middle of — every phone login then ended in a 403 at the callback.

const CACHE = 'streak-shell-v1'
// Dropped in the cache when a navigation is answered from it, so the page can
// tell the user it is looking at an offline copy (see src/shellcache.js).
const MARK = '/__served-from-cache'

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin) return
  const p = url.pathname
  if (p.startsWith('/api') || p.startsWith('/oauth2') || p.startsWith('/notes') || p.startsWith('/send')) return
  e.respondWith(networkFirst(e.request))
})

async function networkFirst(req) {
  const cache = await caches.open(CACHE)
  try {
    const res = await fetch(req)
    // Only clean same-origin 200s are cached: a 302 to Google (opaqueredirect,
    // status 0) or an error page must never become the offline shell.
    if (res.ok && res.type === 'basic') cache.put(req, res.clone())
    return res
  } catch (err) {
    const hit = await cache.match(req)
    if (hit) {
      if (req.mode === 'navigate') await mark(cache)
      return hit
    }
    if (req.mode === 'navigate') {
      // Any navigation falls back to the cached shell; the SPA and
      // failover.js take it from there.
      const shell = await cache.match('/')
      if (shell) {
        await mark(cache)
        return shell
      }
    }
    throw err
  }
}

// Timestamped rather than a bare flag: the page only trusts a mark left in
// the seconds before its own boot, so one left behind by an offline visit
// yesterday can't mislabel a healthy load today.
function mark(cache) {
  return cache.put(MARK, new Response(String(Date.now()))).catch(() => {})
}
