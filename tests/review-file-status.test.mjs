import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspectReviewChanges, sameReviewChanges } from '../src/client/review-file-status.ts'
import { stateKey } from '../src/client/file-review-model.ts'
import { FILE_REVIEW_INVOCATIONS } from '../src/typert-descriptors.ts'

const schema = FILE_REVIEW_INVOCATIONS.find(item => item.method === 'status').parameters[1].codec.create()
const change = turn => ({ turn, path: 'a|b.ts', diffs: [{ path: 'a|b.ts', oldText: 'old', newText: 'new' }] })

test('identical streaming snapshots reuse inspection, same-size replacements invalidate it', () => {
  const previous = [change(1)]
  assert.ok(sameReviewChanges(previous, [change(1)]))
  assert.equal(sameReviewChanges(previous, [change(2)]), false)
  assert.equal(sameReviewChanges(previous, [{ ...change(1), deleted: true }]), false)
  for (const update of [{ recordId: 'new-id' }, { newText: 'abc' }, { oldStart: 12 }, { sourceCallId: 'late' }]) {
    const next = change(1)
    Object.assign(next.diffs[0], update)
    assert.equal(sameReviewChanges(previous, [next]), false)
  }
})

test('status batches fit the Host codec and preserve same-path identities across turns', async () => {
  const items = Array.from({ length: 513 }, (_, i) => change(i + 1))
  const batches = []
  const states = await inspectReviewChanges(items, async request => {
    schema.parse(request)
    batches.push(request.files.length)
    const state = batches.length === 2 ? 'undone' : 'applied'
    return { files: request.files.map(file => ({ path: file.path, state, changed: false })) }
  }, new AbortController().signal)
  assert.deepEqual(batches, [256, 256, 1])
  assert.equal(states.size, items.length)
  for (const { turn, path } of items)
    assert.equal(states.get(stateKey(turn, path)), turn > 256 && turn <= 512 ? 'undone' : 'applied')
})

test('UTF-8 byte budget splits status requests without dropping adjacent small files', async () => {
  const items = [1, 2, 3, 4].map(change)
  const text = '改'.repeat(1024 * 1024)
  for (const item of items.slice(0, 2)) {
    const diff = { ...item.diffs[0], oldText: text, newText: text }
    item.diffs = [diff, diff]
  }
  items[2].diffs[0].newText = text + '!'
  const batches = []
  const states = await inspectReviewChanges(items, async request => {
    schema.parse(request)
    batches.push(request.files.length)
    return { files: request.files.map(file => ({ path: file.path, state: 'applied', changed: false })) }
  }, new AbortController().signal)
  assert.deepEqual(batches, [1, 2])
  assert.deepEqual(items.map(item => states.get(stateKey(item.turn, item.path))), ['applied', 'applied', 'unsupported', 'applied'])
})

test('changing review scopes cancels all remaining status batches', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(inspectReviewChanges(Array.from({ length: 520 }, (_, i) => change(i + 1)), async () => {
    calls++
    controller.abort()
    return { files: [] }
  }, controller.signal), { name: 'AbortError' })
  assert.equal(calls, 1)
})
