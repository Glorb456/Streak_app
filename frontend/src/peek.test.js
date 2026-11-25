import { describe, expect, it } from 'vitest'
import { peekHeight } from './peek.js'

const rows = (n, h = 50) => Array(n).fill(h)

describe('peekHeight', () => {
  it('leaves a list that fits alone', () => {
    expect(peekHeight(300, rows(6))).toBe(null)   // exactly full
    expect(peekHeight(300, rows(3))).toBe(null)
    expect(peekHeight(300, [])).toBe(null)
  })

  it('leaves a cut that already lands mid-row', () => {
    expect(peekHeight(225, rows(6))).toBe(null)   // half of row 5 showing
    expect(peekHeight(215, rows(6))).toBe(null)   // 30%
    expect(peekHeight(235, rows(6))).toBe(null)   // 70%
  })

  it('pulls a near-whole last row up to 60%', () => {
    // 4 rows + 48 of the 5th: it looks complete.
    expect(peekHeight(248, rows(6))).toBe(230)
  })

  it('swaps a sliver of the next row for 60% of the one above', () => {
    // 4 whole rows and 2px of the 5th: reads as exactly four tasks.
    expect(peekHeight(202, rows(6))).toBe(180)
  })

  it('treats an exact fit with more below as a sliver', () => {
    // The edge sits exactly on a boundary and row 5 shows 0px.
    expect(peekHeight(200, rows(6))).toBe(180)
  })

  it('works with rows of different heights', () => {
    // 40 + 70 = 110 fits; the third (60) shows 58 of itself -> 36 of it.
    expect(peekHeight(168, [40, 70, 60, 50])).toBe(146)
    // 2 of the third's 60 -> 42 of the 70 above instead.
    expect(peekHeight(112, [40, 70, 60, 50])).toBe(82)
  })

  it('never makes the list taller', () => {
    for (let avail = 1; avail < 400; avail += 1) {
      const got = peekHeight(avail, [44, 44, 66, 44, 44, 44, 88, 44])
      if (got !== null) expect(got).toBeLessThan(avail)
    }
  })

  it('always leaves a visible partial row when it cuts', () => {
    const hs = [44, 44, 66, 44, 44, 44, 88, 44]
    for (let avail = 50; avail < 400; avail += 1) {
      const got = peekHeight(avail, hs) ?? avail
      let top = 0
      let i = 0
      while (top + hs[i] <= got) { top += hs[i]; i += 1 }
      if (i >= hs.length) continue
      const shown = (got - top) / hs[i]
      expect(shown).toBeGreaterThanOrEqual(0.3)
      expect(shown).toBeLessThanOrEqual(0.7)
    }
  })

  it('gives up when even the first row does not fit', () => {
    expect(peekHeight(10, rows(3))).toBe(null)
  })
})
