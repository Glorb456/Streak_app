import { describe, expect, it, vi } from 'vitest'
import { mergeToast, notifyError, onNotify } from './notify.js'

describe('mergeToast', () => {
  it('starts a toast from nothing', () => {
    expect(mergeToast(null, 'Saving failed', 1)).toEqual({ message: 'Saving failed', count: 1, seq: 1 })
  })

  it('folds a repeat into one toast with a count', () => {
    let t = null
    for (let i = 1; i <= 5; i += 1) t = mergeToast(t, 'Delete failed: DELETE /tasks/3 -> 503', i)
    expect(t).toEqual({ message: 'Delete failed: DELETE /tasks/3 -> 503', count: 5, seq: 5 })
  })

  it('replaces the toast when the message differs', () => {
    const t = mergeToast(mergeToast(null, 'a', 1), 'b', 2)
    expect(t).toEqual({ message: 'b', count: 1, seq: 2 })
  })

  it('an info message replaces its twin, keeping the newest button', () => {
    const one = { info: true, action: { label: 'Undo', run: 1 } }
    const two = { info: true, action: { label: 'Undo', run: 2 } }
    const t = mergeToast(mergeToast(null, 'Deleted', 1, one), 'Deleted', 2, two)
    expect(t).toEqual({ message: 'Deleted', count: 1, seq: 2, ...two })
    expect(mergeToast(t, 'Saving failed', 3)).toEqual({ message: 'Saving failed', count: 1, seq: 3 })
  })
})

describe('notifyError', () => {
  it('reaches the one listener, and only while subscribed', () => {
    const seen = []
    const off = onNotify((m) => seen.push(m))
    notifyError('one')
    notifyError(new Error('two').message)
    off()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    notifyError('three')
    expect(seen).toEqual(['one', 'two'])
    expect(log).toHaveBeenCalledWith('three')
    log.mockRestore()
  })

  it('a stale unsubscribe leaves a newer listener alone', () => {
    const a = []
    const b = []
    const offA = onNotify((m) => a.push(m))
    const offB = onNotify((m) => b.push(m))
    offA()
    notifyError('x')
    offB()
    expect(a).toEqual([])
    expect(b).toEqual(['x'])
  })
})
