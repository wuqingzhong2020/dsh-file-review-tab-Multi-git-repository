import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deriveSessionChanges, deriveSessionRoots, lastTurnChanges } from '../src/client/session-changes.ts'

const turns = [1, 3].map(turn => ({ turn, live: false, files: [{ path: 'file.txt', diffs: [] }] }))
const snapshot = { nodes: [], turnEnds: new Map([[1, 10], [2, 20], [3, 30]]), partial: null, runningCalls: [] }

test('unsorted history uses inclusive turn ends, retains replay order and respects the reset boundary', () => {
  const nodes = [21, 10, 31, 0, 20, 11].map(seq => ({
    kind: 'tool-result', seq, callId: String(seq), isError: false,
    call: { name: 'write', argsRaw: JSON.stringify({ file_path: seq + '.ts', content: 'a' }) },
  }))
  const replay = { ...snapshot, nodes, turnEnds: new Map([[8, 30], [2, 10], [5, 20]]), runningCalls: [{ turn: 13 }] }
  const roots = deriveSessionRoots(replay)
  assert.deepEqual(roots.map(root => root.turn), [8, 2, 13, 2, 5, 5])
  assert.deepEqual(roots.filter(root => root.live).map(root => root.seq), [31])
  const afterReset = deriveSessionChanges(replay, { boundarySeq: 10 })
  assert.deepEqual(afterReset.map(t => [t.turn, t.files.map(f => f.path)]),
    [[5, ['20.ts', '11.ts']], [8, ['21.ts']], [13, ['31.ts']]])
  assert.deepEqual(lastTurnChanges(replay, afterReset), [afterReset[2]])
  assert.equal(deriveSessionChanges(replay)[0].turn, 2)
  assert.deepEqual(lastTurnChanges({ ...replay, runningCalls: [] }, afterReset), [afterReset[1]])
})

test('last-turn range uses the actual completed turn even when it changed no files', () => {
  assert.deepEqual(lastTurnChanges(snapshot, turns).map(turn => turn.turn), [3])
  assert.deepEqual(lastTurnChanges({ ...snapshot, turnEnds: new Map([...snapshot.turnEnds, [4, 40]]) }, turns), [])
  assert.deepEqual(lastTurnChanges({ views: new Map([['chat', { legacy: snapshot }]]) }, turns).map(turn => turn.turn), [3])
})

test('last-turn range follows a running turn without showing older changes', () => {
  assert.deepEqual(lastTurnChanges({ ...snapshot, partial: { turn: 4 } }, turns), [])
  assert.deepEqual(lastTurnChanges({ ...snapshot, runningCalls: [{ turn: 5 }] }, [...turns, { turn: 5, live: true, files: [] }]).map(turn => turn.turn), [5])
})
