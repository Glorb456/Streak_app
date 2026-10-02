import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// haptics.js keeps its hidden label between calls, so each test imports a
// fresh copy of the module against freshly stubbed globals.
let mod
beforeEach(async () => {
  vi.resetModules()
  mod = await import('./haptics.js')
})
afterEach(() => vi.unstubAllGlobals())

const android = (hasBeenActive = true) => {
  const vibrate = vi.fn(() => true)
  vi.stubGlobal('navigator', { vibrate, userActivation: { hasBeenActive } })
  return vibrate
}

// Just enough DOM for scriptTick: elements that record what was done to them.
const fakeDocument = () => {
  const made = []
  const document = {
    createElement: (tag) => {
      const el = {
        tag, style: {}, attrs: {}, children: [], listeners: {}, clicks: 0,
        setAttribute(k, v) { this.attrs[k] = v },
        appendChild(c) { this.children.push(c) },
        addEventListener(type, fn) { this.listeners[type] = fn },
        click() { this.clicks++ },
      }
      made.push(el)
      return el
    },
    body: { children: [], appendChild(c) { this.children.push(c) } },
  }
  vi.stubGlobal('document', document)
  return { document, made }
}

const pointer = (coarse) =>
  vi.stubGlobal('matchMedia', (q) => ({ matches: q === '(pointer: coarse)' && coarse }))

describe('buzz', () => {
  it('vibrates with the pattern for the kind', () => {
    const vibrate = android()
    mod.buzz('heavy')
    mod.buzz('warning')
    expect(vibrate.mock.calls).toEqual([[mod.PATTERNS.heavy], [mod.PATTERNS.warning]])
  })

  it('falls back to light for no kind or an unknown one', () => {
    const vibrate = android()
    mod.buzz()
    mod.buzz('thud')
    expect(vibrate.mock.calls).toEqual([[mod.PATTERNS.light], [mod.PATTERNS.light]])
  })

  it('waits for the first tap, which Chrome requires', () => {
    const vibrate = android(false)
    mod.buzz('heavy')
    expect(vibrate).not.toHaveBeenCalled()
  })

  it('does nothing where there is no vibrate (an iPhone)', () => {
    vi.stubGlobal('navigator', {})
    expect(() => mod.buzz('heavy')).not.toThrow()
  })

  it('makes check-offs the strongest single pulse', () => {
    const singles = Object.values(mod.PATTERNS).filter((p) => typeof p === 'number')
    expect(Math.max(...singles)).toBe(mod.PATTERNS.heavy)
  })
})

describe('haptic', () => {
  it('vibrates on Android and leaves the DOM alone', () => {
    const vibrate = android()
    const { made } = fakeDocument()
    pointer(true)
    mod.haptic('selection')
    expect(vibrate).toHaveBeenCalledWith(mod.PATTERNS.selection)
    expect(made).toEqual([])
  })

  it('on a touch device without vibrate, clicks a hidden label around a switch', () => {
    vi.stubGlobal('navigator', {})
    const { document, made } = fakeDocument()
    pointer(true)
    mod.haptic('light')

    const [label, input] = made
    expect(label.tag).toBe('label')
    expect(label.style.display).toBe('none')
    expect(label.children).toEqual([input])
    expect(input.type).toBe('checkbox')
    expect(input.attrs).toHaveProperty('switch', '')
    expect(document.body.children).toEqual([label])
    expect(label.clicks).toBe(1)
  })

  it('makes the label once and reuses it', () => {
    vi.stubGlobal('navigator', {})
    const { document, made } = fakeDocument()
    pointer(true)
    mod.haptic()
    mod.haptic()
    mod.haptic()
    expect(made).toHaveLength(2)
    expect(document.body.children).toHaveLength(1)
    expect(made[0].clicks).toBe(3)
  })

  it("keeps its clicks from reaching the menus' outside-click handlers", () => {
    vi.stubGlobal('navigator', {})
    const { made } = fakeDocument()
    pointer(true)
    mod.haptic()
    const stopPropagation = vi.fn()
    made[0].listeners.click({ stopPropagation })
    expect(stopPropagation).toHaveBeenCalled()
  })

  it('does nothing with a mouse', () => {
    vi.stubGlobal('navigator', {})
    const { made } = fakeDocument()
    pointer(false)
    mod.haptic()
    expect(made).toEqual([])
  })
})

describe('throttledHaptic', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('plays the first tick at once and holds one that comes too soon', () => {
    const vibrate = android()
    const tick = mod.throttledHaptic(3)
    tick('light')
    expect(vibrate).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(100)
    tick('selection')
    expect(vibrate).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(233)
    expect(vibrate).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(vibrate.mock.calls).toEqual([[mod.PATTERNS.light], [mod.PATTERNS.selection]])
  })

  it('folds a burst into one held tick of the latest kind', () => {
    const vibrate = android()
    const tick = mod.throttledHaptic(3)
    tick('light')
    tick('selection')
    tick('selection')
    tick('heavy')
    vi.advanceTimersByTime(1000)
    expect(vibrate.mock.calls).toEqual([[mod.PATTERNS.light], [mod.PATTERNS.heavy]])
  })

  it('never ticks more than 3 times a second, however fast it is asked', () => {
    const times = []
    vi.stubGlobal('navigator', {
      vibrate: () => times.push(Date.now()),
      userActivation: { hasBeenActive: true },
    })
    const tick = mod.throttledHaptic(3)
    // A row passed every frame for 3 s.
    for (let t = 0; t < 3000; t += 16) {
      tick('selection')
      vi.advanceTimersByTime(16)
    }
    vi.advanceTimersByTime(1000)
    const gaps = times.slice(1).map((t, i) => t - times[i])
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1000 / 3)
    expect(times).toHaveLength(10)
  })

  it('ticks straight away again once the gap has passed', () => {
    const vibrate = android()
    const tick = mod.throttledHaptic(3)
    tick()
    vi.advanceTimersByTime(500)
    tick()
    expect(vibrate).toHaveBeenCalledTimes(2)
  })
})
