import { reviewStateFor } from './review-session-state.ts'
import type { SessionFileChange, TurnFileChanges } from './session-changes.ts'

const revisions = new WeakMap<TurnFileChanges, string>()
const fileRevisions = new WeakMap<SessionFileChange, { turn: number; revision: string }>()
const MAX_FILE_DECISIONS = 4096

/** Both the legacy full-turn key and each file decision use the same r1 hash. */
function confirmationRevision(turn: number, files: readonly SessionFileChange[]): string {
  let first = 2166136261
  let second = 0x9e3779b9
  const add = (value: string) => {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index)
      first = Math.imul(first ^ code, 16777619)
      second = Math.imul(second ^ code, 0x5bd1e995)
    }
    first = Math.imul(first ^ 0xff, 16777619)
    second = Math.imul(second ^ 0xff, 0x5bd1e995)
  }
  add(String(turn))
  for (const file of files) {
    add(JSON.stringify([file.path, file.deleted === true, file.diffs.map(diff => [
      diff.path, diff.oldStart ?? null, diff.newStart ?? null, diff.oldText, diff.newText,
    ])]))
  }
  return `r1:${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`
}

/** Identify the complete recorded turn, independent of repository filtering. */
export function turnConfirmationRevision(turn: TurnFileChanges): string {
  const cached = revisions.get(turn)
  if (cached !== undefined) return cached
  // Recorder arrival order can change without changing the actual files.
  const files = [...turn.files].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  const revision = confirmationRevision(turn.turn, files)
  revisions.set(turn, revision)
  return revision
}

export function fileConfirmationRevision(turn: TurnFileChanges, file: SessionFileChange): string {
  const cached = fileRevisions.get(file)
  if (cached?.turn === turn.turn) return cached.revision
  const revision = confirmationRevision(turn.turn, [file])
  fileRevisions.set(file, { turn: turn.turn, revision })
  return revision
}

function fileDecisions(value: string | undefined): Map<string, string> {
  return value?.startsWith('f2:') ? new Map(JSON.parse(value.slice(3)) as [string, string][]) : new Map()
}

/** Decode once per turn. Files without a decision never need their diff text hashed. */
function confirmationMatcher(turn: TurnFileChanges, confirmed: ReadonlyMap<number, string>) {
  const value = turn.live ? undefined : confirmed.get(turn.turn)
  if (!value) return () => false
  if (value.startsWith('r1:')) {
    const matches = value === turnConfirmationRevision(turn)
    return () => matches
  }
  const decisions = fileDecisions(value)
  return (file: SessionFileChange) => {
    const expected = decisions.get(file.path)
    return expected !== undefined && expected === fileConfirmationRevision(turn, file)
  }
}

export function isFileConfirmed(fullTurn: TurnFileChanges, file: SessionFileChange, confirmed: ReadonlyMap<number, string>): boolean {
  return confirmationMatcher(fullTurn, confirmed)(file)
}
export function isTurnConfirmed(turn: TurnFileChanges, confirmed: ReadonlyMap<number, string>, fullTurn = turn): boolean {
  return turn.files.length > 0 && turn.files.every(confirmationMatcher(fullTurn, confirmed))
}

export function pendingTurnChanges(turns: readonly TurnFileChanges[], confirmed: ReadonlyMap<number, string>): readonly TurnFileChanges[] {
  return turns.map(turn => {
    const matches = confirmationMatcher(turn, confirmed)
    const files = turn.files.filter(file => !matches(file))
    return files.length === turn.files.length ? turn : { ...turn, files }
  }).filter(turn => turn.files.length > 0)
}

interface ConfirmationStorage { subscribe?(listener: () => void): () => void; hasError?(): boolean; getItem(key: string): string | null; setItem(key: string, value: string): void }
export interface ReviewConfirmationSnapshot {
  readonly confirmed: ReadonlyMap<number, string>
  readonly storageError: boolean
}

export function parseConfirmations(raw: string): ReadonlyMap<number, string> {
  const value = JSON.parse(raw) as { version?: unknown; confirmed?: unknown } | null
  if ((value?.version !== 1 && value?.version !== 2) || !Array.isArray(value.confirmed)) throw new Error('Invalid review confirmations')
  const confirmed = new Map<number, string>()
  for (const entry of value.confirmed) {
    if (!Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(entry[0]) || entry[0] < 1
      || typeof entry[1] !== 'string' || confirmed.has(entry[0])) {
      throw new Error('Invalid review confirmation')
    }
    if (!/^r1:[0-9a-f]{16}$/.test(entry[1])) {
      if (!entry[1].startsWith('f2:')) throw new Error('Invalid review confirmation')
      const rows = JSON.parse(entry[1].slice(3)) as unknown
      if (!Array.isArray(rows) || rows.length > MAX_FILE_DECISIONS || rows.some(row => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || typeof row[1] !== 'string' || !/^r1:[0-9a-f]{16}$/.test(row[1]))) throw new Error('Invalid file confirmation')
    }
    confirmed.set(entry[0], entry[1])
  }
  return confirmed
}

function setFileDecisions(confirmed: Map<number, string>, turn: number, decisions: ReadonlyMap<string, string>): void {
  if (decisions.size) confirmed.set(turn, `f2:${JSON.stringify([...decisions])}`)
  else confirmed.delete(turn)
}

/** Apply only this window's changed paths. Removing its last decision need not remove the whole turn. */
export function mergeConfirmations(before: string, after: string, latest: string): string {
  if (before === latest) return after
  const previous = parseConfirmations(before)
  const next = parseConfirmations(after)
  const merged = new Map(parseConfirmations(latest))
  for (const turn of new Set([...previous.keys(), ...next.keys()])) {
    const from = previous.get(turn)
    const to = next.get(turn)
    if (from === to) continue
    const current = merged.get(turn)
    // A legacy full-turn hash does not encode individual file decisions.
    if (current === from || from?.startsWith('r1:') || to?.startsWith('r1:') || current?.startsWith('r1:')) {
      if (to === undefined) merged.delete(turn)
      else merged.set(turn, to)
      continue
    }
    const oldFiles = fileDecisions(from)
    const newFiles = fileDecisions(to)
    const files = fileDecisions(current)
    for (const path of oldFiles.keys()) if (!newFiles.has(path)) files.delete(path)
    for (const [path, revision] of newFiles) if (oldFiles.get(path) !== revision) files.set(path, revision)
    if (files.size > MAX_FILE_DECISIONS) throw new Error('Too many file confirmations')
    setFileDecisions(merged, turn, files)
  }
  return JSON.stringify({ version: 2, confirmed: [...merged] })
}

/** Session-local review decisions; confirming never writes project files or Git. */
export class ReviewConfirmationStore {
  private snapshot: ReviewConfirmationSnapshot = { confirmed: new Map(), storageError: false }
  private readonly listeners = new Set<() => void>()
  private readonly storage: ConfirmationStorage | undefined
  private readonly key: string
  constructor(storage?: ConfirmationStorage, key = '') {
    this.storage = storage; this.key = key
    try {
      const raw = storage?.getItem(key)
      if (raw !== null && raw !== undefined) this.snapshot = { confirmed: parseConfirmations(raw), storageError: false }
    } catch { this.snapshot = { ...this.snapshot, storageError: true } }
    storage?.subscribe?.(() => {
      try {
        this.snapshot = { confirmed: parseConfirmations(storage.getItem(key) ?? '{"version":2,"confirmed":[]}'), storageError: storage.hasError?.() ?? false }
      } catch { this.snapshot = { ...this.snapshot, storageError: true } }
      for (const listener of this.listeners) listener()
    })
  }
  getSnapshot = (): ReviewConfirmationSnapshot => this.snapshot
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  setConfirmed(turn: TurnFileChanges, confirm: boolean, fullTurn = turn): boolean {
    if (!Number.isSafeInteger(turn.turn) || turn.turn < 1 || (confirm && (turn.live || turn.files.length === 0))) return false
    const confirmed = new Map(this.snapshot.confirmed)
    const value = confirmed.get(turn.turn)
    const decisions = fileDecisions(value)
    // Expand an exact legacy full-turn decision only when its complete revision still matches.
    if (value?.startsWith('r1:') && value === turnConfirmationRevision(fullTurn)) {
      for (const file of fullTurn.files) decisions.set(file.path, fileConfirmationRevision(fullTurn, file))
    }
    for (const file of turn.files) {
      if (confirm) decisions.set(file.path, fileConfirmationRevision(fullTurn, file))
      else decisions.delete(file.path)
    }
    setFileDecisions(confirmed, turn.turn, decisions)
    let storageError = false
    try {
      if (!this.storage) storageError = true
      else this.storage.setItem(this.key, JSON.stringify({ version: 2, confirmed: [...confirmed] }))
    } catch { storageError = true }
    this.snapshot = { confirmed, storageError }
    for (const listener of this.listeners) listener()
    return true
  }
}

const stores = new Map<string, ReviewConfirmationStore>()
export function confirmationStoreFor(sessionId: string): ReviewConfirmationStore {
  let store = stores.get(sessionId)
  if (!store) {
    const storage = reviewStateFor(sessionId).sliceStorage('confirmations')
    store = new ReviewConfirmationStore(storage, `dsh-file-review-tab-multi-git-repository:confirmations:${sessionId}`)
    stores.set(sessionId, store)
  }
  return store
}
