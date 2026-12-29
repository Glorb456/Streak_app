import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './api.js'
import { describeRefusal, describeStep, isTextField, undoKey } from './undo.js'

const key = (k, over = {}) => ({ key: k, ctrlKey: true, target: { tagName: 'BODY' }, ...over })

describe('undoKey', () => {
  it('knows the undo and redo keys, on both kinds of keyboard', () => {
    expect(undoKey(key('z'))).toBe('undo')
    expect(undoKey(key('Z'))).toBe('undo') // caps lock
    expect(undoKey(key('z', { ctrlKey: false, metaKey: true }))).toBe('undo')
    expect(undoKey(key('y'))).toBe('redo')
    expect(undoKey(key('Z', { shiftKey: true }))).toBe('redo')
    expect(undoKey(key('z', { ctrlKey: false, metaKey: true, shiftKey: true }))).toBe('redo')
  })

  it('ignores everything else', () => {
    expect(undoKey(key('z', { ctrlKey: false }))).toBe(null)
    expect(undoKey(key('z', { altKey: true }))).toBe(null)
    expect(undoKey(key('z', { repeat: true }))).toBe(null)
    expect(undoKey(key('z', { defaultPrevented: true }))).toBe(null)
    expect(undoKey(key('x'))).toBe(null)
  })

  it('leaves text fields to the browser, but not checkboxes', () => {
    for (const target of [
      { tagName: 'TEXTAREA' }, { tagName: 'INPUT', type: 'text' }, { tagName: 'DIV', isContentEditable: true },
    ]) {
      expect(isTextField(target)).toBe(true)
      expect(undoKey(key('z', { target }))).toBe(null)
      expect(undoKey(key('y', { target }))).toBe(null)
    }
    expect(undoKey(key('z', { target: { tagName: 'INPUT', type: 'checkbox' } }))).toBe('undo')
  })
})

describe('describeStep', () => {
  const step = { kind: 'update', source: 'app', name: 'Lab', day: '2026-03-02' }
  it('says what was undone, and whose it was', () => {
    expect(describeStep('undo', step)).toBe('Undid: edited “Lab”')
    expect(describeStep('redo', { ...step, kind: 'delete' })).toBe('Redid: deleted “Lab”')
    expect(describeStep('undo', { ...step, kind: 'create', source: 'claude' })).toBe('Undid: Claude added “Lab”')
    expect(describeStep('undo', { ...step, kind: 'reorder', name: '' })).toBe('Undid: reordered 2026-03-02')
    expect(describeStep('undo', { ...step, kind: 'habit' })).toBe('Undid: ticked “Lab” on 2026-03-02')
    expect(describeStep('undo', { ...step, name: ' ' })).toBe('Undid: edited “Untitled”')
  })
  it('explains a refusal, and leaves real failures alone', () => {
    expect(describeRefusal('redo', 404)).toBe('Nothing to redo')
    expect(describeRefusal('undo', 409)).toMatch(/changed again/)
    expect(describeRefusal('undo', 503)).toBe(null)
  })
})

describe('api.undo', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('waits for writes in flight, and runs one step at a time', async () => {
    const calls = []
    vi.stubGlobal('fetch', (path, opts) => new Promise((resolve) => {
      calls.push({ path, method: opts.method, answer: (status = 200) =>
        resolve({ status, ok: status < 400, headers: { get: () => null }, json: async () => ({}) }) })
    }))
    const settle = () => new Promise((r) => setTimeout(r))
    const paths = () => calls.map((c) => c.path)

    const save = api.updateTask(1, {}).catch(() => 'failed')
    const first = api.undo()
    const second = api.redo()
    await settle()
    expect(paths()).toEqual(['/api/tasks/1'])
    calls[0].answer(500) // a failed save must not wedge undo
    expect(await save).toBe('failed')
    await settle()
    expect(paths()).toEqual(['/api/tasks/1', '/api/undo'])
    calls[1].answer(404)
    await expect(first).rejects.toMatchObject({ status: 404 })
    await settle()
    expect(paths()[2]).toBe('/api/redo')
    calls[2].answer()
    await second
  })
})
