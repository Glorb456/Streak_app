import { describe, expect, it } from 'vitest'
import { viewportDeficit } from './viewportfix.js'

// iPhone 15/16 Pro: 393x852 points, Dynamic Island status bar 59pt.
const pro = { screenWidth: 393, screenHeight: 852 }

describe('viewportDeficit', () => {
  it('measures the iOS 26 standalone shortfall in portrait', () => {
    expect(viewportDeficit({
      standalone: true, innerWidth: 393, innerHeight: 793, clientHeight: 793, ...pro,
    })).toBe(59)
  })

  it('is 0 when the viewport already reaches the bottom', () => {
    expect(viewportDeficit({
      standalone: true, innerWidth: 393, innerHeight: 852, clientHeight: 852, ...pro,
    })).toBe(0)
  })

  it('is 0 outside an installed app (Safari tab toolbars, Android bars)', () => {
    expect(viewportDeficit({
      standalone: false, innerWidth: 393, innerHeight: 660, clientHeight: 660, ...pro,
    })).toBe(0)
  })

  it('uses the short side in landscape', () => {
    expect(viewportDeficit({
      standalone: true, innerWidth: 852, innerHeight: 372, clientHeight: 372, ...pro,
    })).toBe(21)
  })

  it('ignores implausible measurements', () => {
    expect(viewportDeficit({
      standalone: true, innerWidth: 393, innerHeight: 500, clientHeight: 500, ...pro,
    })).toBe(0)
    expect(viewportDeficit({
      standalone: true, innerWidth: 393, innerHeight: 900, clientHeight: 900, ...pro,
    })).toBe(0)
    expect(viewportDeficit({
      standalone: true, innerWidth: 393, innerHeight: 793, clientHeight: 0, ...pro,
    })).toBe(0)
  })
})
