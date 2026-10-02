import { describe, expect, it } from 'vitest'
import {
  BURST_MS, TEXT_LIMIT, buildRows, countOlderThan, dayLabel, fitImage,
  formatSize, isInlineImage, isLongText, linkify, retentionLabel,
} from './chat.js'

// Local-time instants, so the tests mean the same thing in any timezone.
const at = (y, mo, d, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()
const item = (id, ms, extra = {}) => ({ id, created_at: ms / 1000, kind: 'text', text: id, ...extra })

describe('dayLabel', () => {
  const now = at(2026, 10, 1, 9)

  it('names today and yesterday', () => {
    expect(dayLabel(at(2026, 10, 1, 0, 1), now)).toBe('Today')
    expect(dayLabel(at(2026, 9, 30, 23, 59), now)).toBe('Yesterday')
  })

  it('uses the weekday within the last week', () => {
    const label = dayLabel(at(2026, 9, 27), now)
    expect(label).toBe(new Date(at(2026, 9, 27)).toLocaleDateString(undefined, { weekday: 'long' }))
  })

  it('adds the year only when it differs', () => {
    expect(dayLabel(at(2026, 8, 3), now)).not.toMatch(/2026/)
    expect(dayLabel(at(2025, 12, 30), now)).toMatch(/2025/)
  })
})

describe('buildRows', () => {
  const now = at(2026, 10, 1, 18)

  it('separates days and starts with a separator', () => {
    const rows = buildRows([
      item('a', at(2026, 9, 30, 10)),
      item('b', at(2026, 10, 1, 10)),
      item('c', at(2026, 10, 1, 11)),
    ], now)
    expect(rows.map((r) => (r.type === 'day' ? r.label : r.key)))
      .toEqual(['Yesterday', 'a', 'Today', 'b', 'c'])
  })

  it('stamps only the last item of a burst', () => {
    const t = at(2026, 10, 1, 10)
    const rows = buildRows([
      item('a', t),
      item('b', t + 60000),
      item('c', t + 60000 + BURST_MS + 1),
    ], now).filter((r) => r.type === 'item')
    expect(rows.map((r) => r.time != null)).toEqual([false, true, true])
  })

  it('never lets a burst cross midnight', () => {
    const rows = buildRows([
      item('a', at(2026, 9, 30, 23, 58)),
      item('b', at(2026, 10, 1, 0, 1)),
    ], now).filter((r) => r.type === 'item')
    expect(rows.map((r) => r.time != null)).toEqual([true, true])
  })

  it('draws nothing for nothing', () => {
    expect(buildRows([], now)).toEqual([])
  })
})

describe('linkify', () => {
  it('leaves plain text alone', () => {
    expect(linkify('just words')).toEqual([{ text: 'just words' }])
  })

  it('finds links among words and keeps trailing punctuation out', () => {
    expect(linkify('see https://example.com/a?b=1. ok')).toEqual([
      { text: 'see ' },
      { text: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
      { text: '. ok' },
    ])
  })

  it('keeps a paren that belongs to the URL', () => {
    const url = 'https://en.wikipedia.org/wiki/Foo_(bar)'
    expect(linkify(`(${url})`)).toEqual([
      { text: '(' }, { text: url, href: url }, { text: ')' },
    ])
  })

  it('only links http and https', () => {
    expect(linkify('javascript:alert(1) ftp://x.y')).toEqual([{ text: 'javascript:alert(1) ftp://x.y' }])
  })

  it('handles several links and a link at the very start', () => {
    const parts = linkify('http://a.io and https://b.io')
    expect(parts.filter((p) => p.href).map((p) => p.href)).toEqual(['http://a.io', 'https://b.io'])
    expect(parts.map((p) => p.text).join('')).toBe('http://a.io and https://b.io')
  })
})

describe('fitImage', () => {
  it('scales a big photo down to the box, keeping its shape', () => {
    expect(fitImage(4032, 3024, 300, 340)).toEqual({ width: 300, height: 225 })
    expect(fitImage(1080, 1920, 300, 340)).toEqual({ width: 191, height: 340 })
  })

  it('never scales up', () => {
    expect(fitImage(40, 20, 300, 340)).toEqual({ width: 40, height: 20 })
  })

  it('gives up without dimensions', () => {
    expect(fitImage(undefined, 10)).toBeNull()
  })
})

describe('small helpers', () => {
  it('formats sizes', () => {
    expect(formatSize(512)).toBe('512 B')
    expect(formatSize(1536)).toBe('1.5 KB')
    expect(formatSize(25 * 1024 * 1024)).toBe('25 MB')
    expect(formatSize(3 * 1024 ** 3)).toBe('3.0 GB')
  })

  it('knows which images are drawn inline', () => {
    expect(isInlineImage('image/png')).toBe(true)
    expect(isInlineImage('image/svg+xml')).toBe(false)
    expect(isInlineImage('image/heic')).toBe(false)
  })

  it('counts what a shorter clear time would delete', () => {
    const now = at(2026, 10, 1)
    const items = [item('old', now - 3 * 86400000), item('new', now - 3600000)]
    expect(countOlderThan(items, 1, now)).toBe(1)
    expect(countOlderThan(items, 7, now)).toBe(0)
  })

  it('pluralises the clear time', () => {
    expect(retentionLabel(1)).toBe('1 day')
    expect(retentionLabel(7)).toBe('7 days')
  })

  it('agrees with the server on the text limit', () => {
    expect(TEXT_LIMIT).toBe(200)
  })
})

describe('isLongText', () => {
  it('turns over at 200 characters', () => {
    expect(isLongText('a'.repeat(200))).toBe(false)
    expect(isLongText('a'.repeat(201))).toBe(true)
  })

  it('counts an emoji as one character, as the server does', () => {
    // 200 emoji are 400 UTF-16 units.
    expect(isLongText('😀'.repeat(200))).toBe(false)
  })

  it('ignores surrounding blank lines the server trims', () => {
    expect(isLongText(`\n\n${'a'.repeat(200)}\r\n`)).toBe(false)
  })
})
