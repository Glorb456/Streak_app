// Unit tests for the parts of stack.js that need no Docker: the .env it
// writes per role, the update/release checks, and the host probe (against a
// local HTTP server). Run with `npm test`, or without node on the host:
//   docker run --rm -v "$PWD/companion":/app -w /app node:20-alpine node --test test/
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const stack = require('../stack')

// ------------------------------------------------------------------ .env

test('a backup with Google login configured writes exactly what it always did', () => {
  const lines = stack.envLines({
    role: 'backup', token: 'T', upstream: 'http://100.1.2.3:3000',
    redirectUrl: 'https://pc.ts.net/oauth2/callback',
  }, { hasOAuth: true })
  assert.deepEqual(lines.slice(1), [
    'SYNC_ROLE=backup',
    'SYNC_TOKEN=T',
    'SYNC_UPSTREAM=http://100.1.2.3:3000',
    'OAUTH_REDIRECT_URL=https://pc.ts.net/oauth2/callback',
  ])
})

test('a host never writes an upstream, and keeps its interval', () => {
  const lines = stack.envLines({ role: 'host', token: 'T', upstream: 'http://x', interval: 45 }, { hasOAuth: true })
  assert.deepEqual(lines.slice(1), ['SYNC_ROLE=host', 'SYNC_TOKEN=T', 'SYNC_INTERVAL=45'])
})

test('without .env.oauth the auth proxy is switched off instead of crash-looping', () => {
  const lines = stack.envLines({ role: 'backup', token: 'T', upstream: 'http://x' }, { hasOAuth: false })
  assert.ok(lines.includes('OAUTH_PROXY_REPLICAS=0'))
  assert.ok(!lines.some((l) => l.startsWith('FRONTEND_PUBLISH')))
})

test('standalone: loopback only, no proxy, and no sync settings even if remembered', () => {
  const lines = stack.envLines({
    role: 'standalone', token: 'T', upstream: 'http://x', redirectUrl: 'https://cb', interval: 5,
  }, { hasOAuth: true })
  const settings = lines.filter((l) => !l.startsWith('#'))
  assert.deepEqual(settings, ['FRONTEND_PUBLISH=127.0.0.1:3000', 'OAUTH_PROXY_REPLICAS=0'])
})

test('normalizeUrl trims whitespace and trailing slashes', () => {
  assert.equal(stack.normalizeUrl('  http://h:3000/// '), 'http://h:3000')
})

// --------------------------------------------------------------- updates

test('parseGitHubRepo reads https and ssh remotes, and nothing else', () => {
  assert.deepEqual(stack.parseGitHubRepo('https://github.com/Glorb456/Streak_app.git'), { owner: 'Glorb456', repo: 'Streak_app' })
  assert.deepEqual(stack.parseGitHubRepo('https://github.com/a/b'), { owner: 'a', repo: 'b' })
  assert.deepEqual(stack.parseGitHubRepo('git@github.com:a/b.git'), { owner: 'a', repo: 'b' })
  assert.equal(stack.parseGitHubRepo('https://gitlab.com/a/b.git'), null)
})

test('compareVersions orders numerically, not as strings', () => {
  assert.equal(stack.compareVersions('1.10.0', '1.9.0'), 1)
  assert.equal(stack.compareVersions('1.2', '1.2.0'), 0)
  assert.equal(stack.compareVersions('1.1.9', '1.2.0'), -1)
})

test('only published companion-v* releases count, newest wins', () => {
  const best = stack.newestCompanionRelease([
    { tag_name: 'companion-v1.2.0', html_url: 'u120' },
    { tag_name: 'companion-v1.10.0', html_url: 'u1100' },
    { tag_name: 'companion-v2.0.0', html_url: 'draft', draft: true },
    { tag_name: 'companion-v3.0.0', html_url: 'pre', prerelease: true },
    { tag_name: 'v9.0.0', html_url: 'other' },
  ])
  assert.deepEqual(best, { version: '1.10.0', url: 'u1100' })
  assert.equal(stack.newestCompanionRelease([]), null)
  assert.equal(stack.newestCompanionRelease({ message: 'rate limited' }), null)
})

test('checkCompanionRelease says whether a newer installer exists', async () => {
  const fetchImpl = async (url) => {
    assert.match(url, /api\.github\.com\/repos\/Glorb456\/Streak_app\/releases/)
    return { ok: true, json: async () => [{ tag_name: 'companion-v1.3.0', html_url: 'https://github.com/x/y/releases/tag/companion-v1.3.0' }] }
  }
  const newer = await stack.checkCompanionRelease('https://github.com/Glorb456/Streak_app.git', '1.2.0', { fetchImpl })
  assert.equal(newer.newer, true)
  const same = await stack.checkCompanionRelease('https://github.com/Glorb456/Streak_app.git', '1.3.0', { fetchImpl })
  assert.equal(same.newer, false)
  const offline = await stack.checkCompanionRelease('https://github.com/a/b', '1.0.0', {
    fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND') },
  })
  assert.equal(offline.checked, false)
})

test('parseCommits splits the tab-separated log format', () => {
  assert.deepEqual(stack.parseCommits('abc1234\t2026-10-01\tfix: a\tb\n'), [
    { hash: 'abc1234', date: '2026-10-01', subject: 'fix: a\tb' },
  ])
})

test('waitForFirstSync reports the adoption the backend did', async () => {
  const seen = []
  const r = await stack.waitForFirstSync((m) => seen.push(m), {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ last_ok: 'now', first_sync: { adopted: 3, dropped: 4, settings: 1 } }),
    }),
  })
  assert.equal(r.ok, true)
  assert.match(seen[0], /3 matched.*4 unused.*1 settings/)
})

// ------------------------------------------------------------- host probe

function fakeHost(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  })
}

test('testHost tells a good host from a bad token, sync off, or not-a-host', async () => {
  const { server, url } = await fakeHost((req, res) => {
    if (!req.url.startsWith('/api/sync/peer/export')) { res.writeHead(404); return res.end() }
    const token = req.headers['x-sync-token']
    if (token === 'good') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"tables":{},"now":"x"}') }
    if (token === 'off') { res.writeHead(403); return res.end() }
    if (token === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>login</html>') }
    if (token === 'redirect') { res.writeHead(302, { location: 'https://accounts.google.com/' }); return res.end() }
    res.writeHead(401); res.end()
  })
  try {
    assert.equal((await stack.testHost(url, 'good')).ok, true)
    assert.match((await stack.testHost(url, 'bad')).message, /rejected the sync token/)
    assert.match((await stack.testHost(url, 'off')).message, /sync turned off/)
    assert.match((await stack.testHost(url, 'html')).message, /not like a Streak host/)
    assert.match((await stack.testHost(url, 'redirect')).message, /HTTP 302/)
  } finally {
    server.close()
  }
  assert.match((await stack.testHost('http://127.0.0.1:9', 'good')).message, /Can't reach/)
})
