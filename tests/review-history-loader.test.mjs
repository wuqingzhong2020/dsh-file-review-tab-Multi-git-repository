import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadRecordedChanges, loadReviewPages, recordedRootsKey } from '../src/client/review-history-loader.ts'

const event = seq => ({ type: 'event', event: { seq } })
function sessionWindow(state = {}) {
  const listeners = new Set()
  const window = { entries: [event(100)], hasMore: true }
  const session = {
    getSnapshot: () => ({ openState: 'open', loadingOlder: false, ...state }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    loadOlder: () => assert.fail('unexpected ordinary page'),
    loadThrough: () => assert.fail('unexpected reset jump'),
  }
  const binding = { session, eventSource: { getSnapshot: () => window } }
  const controller = new AbortController()
  return {
    window, session, listeners, controller,
    load: boundary => loadReviewPages(binding, boundary, controller.signal),
    publish(update) {
      Object.assign(state, update)
      for (const listener of listeners) listener()
    },
  }
}

test('cold opening waits for the first real window, then loads all available older pages', async () => {
  const f = sessionWindow({ openState: 'cold' })
  f.window.hasMore = false
  const pages = []
  f.session.loadOlder = async () => {
    const next = f.window.entries[0].event.seq - 50
    pages.push(next)
    f.window.entries.unshift(event(next))
    f.window.hasMore = next > 0
  }
  const loading = f.load()
  f.publish({ openState: 'loading' })
  await Promise.resolve()
  assert.equal(f.listeners.size, 1)
  f.window.hasMore = true
  f.publish({ openState: 'open' })
  await loading
  assert.deepEqual(pages, [50, 0])
  assert.equal(f.listeners.size, 0)
})

test('reset waits for another reader, jumps to the exact boundary, and never pages past it', async () => {
  const f = sessionWindow({ loadingOlder: true })
  const jumps = []
  f.session.loadThrough = async seq => { jumps.push(seq); f.window.entries.unshift(event(seq)) }
  const loading = f.load(40)
  assert.deepEqual(jumps, [])
  f.publish({ loadingOlder: false })
  await loading
  await f.load(40)
  assert.deepEqual(jumps, [40])
  assert.equal(f.listeners.size, 0)
})

test('a failed reset jump can be retried even when the requested event is zero', async () => {
  const f = sessionWindow()
  f.session.loadThrough = async () => {}
  await assert.rejects(f.load(0))
  f.session.loadThrough = async seq => { assert.equal(seq, 0); f.window.entries.unshift(event(seq)) }
  await f.load(0)
})

test('no progress at the oldest durable event stops paging, even with new live events', async () => {
  const f = sessionWindow()
  f.window.entries.unshift({ type: 'transient', event: { seq: 99.5 } })
  let calls = 0
  f.session.loadOlder = async () => { f.window.entries.push(event(101 + calls++)) }
  await f.load()
  assert.equal(calls, 1)
  f.session.loadOlder = async () => { calls++; f.window.entries.unshift(event(101 - calls)) }
  await f.load()
  assert.equal(calls, 61)
})

test('hiding the tab detaches a waiting reader and stops after an in-flight page', async () => {
  const waiting = sessionWindow({ loadingOlder: true })
  const pending = waiting.load()
  assert.equal(waiting.listeners.size, 1)
  waiting.controller.abort()
  await pending
  assert.equal(waiting.listeners.size, 0)
  const active = sessionWindow()
  let calls = 0
  active.session.loadOlder = async () => {
    calls++
    active.window.entries.unshift(event(80))
    active.controller.abort()
  }
  await active.load()
  assert.equal(calls, 1)
})

test('an opening error or removal ends the wait', async () => {
  for (const next of [{ openState: 'error' }, { removed: true }]) {
    const f = sessionWindow({ openState: 'loading' })
    const loading = f.load()
    f.publish(next)
    await assert.rejects(loading)
    assert.equal(f.listeners.size, 0)
  }
})

test('recording identity ignores streaming and duplicate roots without delimiter collisions', () => {
  const roots = [{ rootCallId: 'a|b', live: true }, { rootCallId: 'c' }]
  const key = recordedRootsKey(roots)
  assert.equal(key, recordedRootsKey([{ ...roots[0], live: false }, roots[1], roots[0]]))
  assert.notEqual(key, recordedRootsKey([{ rootCallId: 'a' }, { rootCallId: 'b|c' }]))
  assert.equal(recordedRootsKey([]), '')
})

const rootIds = Array.from({ length: 8001 }, (_, i) => String(i))
test('recorded requests respect the codec limit, preserve batch order and deduplicate warnings', async () => {
  const calls = []
  const remote = { async recorded({ rootCallIds }) {
    calls.push(rootCallIds)
    return { ok: true, value: { mutations: [{ rootCallId: rootCallIds[0] }], warnings: ['truncated'] } }
  } }
  const result = await loadRecordedChanges(remote, rootIds, new AbortController().signal)
  assert.deepEqual(calls.map(batch => batch.length), [4000, 4000, 1])
  assert.deepEqual(calls.flat(), rootIds)
  assert.deepEqual(result.mutations.map(m => m.rootCallId), ['0', '4000', '8000'])
  assert.deepEqual(result.warnings, ['truncated'])
})

test('failed and cancelled batches never publish partial recorded data or request further batches', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController()
    let calls = 0
    const remote = { async recorded() {
      if (++calls === 2) {
        if (abort) controller.abort()
        else return { ok: false, error: { message: 'offline' } }
      }
      return { ok: true, value: { mutations: [{ rootCallId: '0' }] } }
    } }
    assert.equal(await loadRecordedChanges(remote, rootIds, controller.signal), undefined)
    assert.equal(calls, 2)
  }
})
