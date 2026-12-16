/**
 * Session-wide produced-file derivation from a finalized ConversationSnapshot.
 *
 * DSH 0.2 carries the mutation facts in the call head (`call.name` + `call.argsRaw`) and
 * the tool-private result metadata (`meta.diffs`). This module folds those
 * into per-turn file changes for the sidebar tab, walking the settled tool
 * nodes and, recursively, their Code Mode (`run_code`) sub-calls. Turn
 * attribution still rides the Chat snapshot's `turnEnds` / live counters.
 *
 * Client-only and model-free: the vocabulary is the mutation tools' own call
 * arguments and result metadata, never the closing prose.
 */
import type {
  ConversationSnapshot, ToolCallBlock, ToolResultNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ProducedFileDiff, RecordedMutation } from '../change-types.ts'
import { appliedDiffs, callIntent } from './mutation-call.ts'
import { normalizeSnapshot } from './snapshot-compat.ts'
import { diffsFromBeforeAfter } from './recorded-diffs.ts'

/** One changed file inside one turn, hunks appended in settlement order. */
export interface SessionFileChange {
  readonly note?: string
  readonly path: string
  readonly diffs: readonly ProducedFileDiff[]
  /** Full recorded versions for display only; safe undo keeps the original hunks. */
  readonly reviewDiffs?: readonly ProducedFileDiff[]
  /** Terminal commands deleted this path in this turn (display-only). */
  readonly deleted?: true
}

/** One turn's produced files, in first-seen order. */
export interface TurnFileChanges {
  readonly turn: number
  /** Whether the owning turn is still running (its change set may grow). */
  readonly live: boolean
  readonly files: readonly SessionFileChange[]
}

/** Internal per-path accumulator: hunk list plus the last deletion state. */
interface FileAccumulator {
  note?: string
  diffs: ProducedFileDiff[]
  reviewDiffs?: readonly ProducedFileDiff[]
  deleted?: true
}

function turnFiles(files: ReadonlyMap<string, FileAccumulator>): SessionFileChange[] {
  return Array.from(files, ([path, file]) => ({ path, ...file }))
}

/** One mutation extracted from a settled tool block. */
interface BlockChange {
  readonly path: string
  readonly diffs: readonly ProducedFileDiff[]
  readonly deleted?: true
}

/** The call head of a running or settled tool block, when it carries one. */
function callOf(block: ToolCallBlock): { readonly name: string; readonly argsRaw: string } | null {
  const record = block as {
    call?: { name?: unknown; argsRaw?: unknown } | null
    name?: unknown
    argsRaw?: unknown
  }
  if (record.call !== undefined && record.call !== null) {
    if (typeof record.call.name === 'string' && typeof record.call.argsRaw === 'string') {
      return { name: record.call.name, argsRaw: record.call.argsRaw }
    }
    return null
  }
  if (typeof record.name === 'string' && typeof record.argsRaw === 'string') {
    return { name: record.name, argsRaw: record.argsRaw }
  }
  return null
}

/** The applied hunks for one settled block, or the call-argument intent. */
function blockChanges(block: ToolCallBlock): readonly BlockChange[] {
  const call = callOf(block)
  if (call === null) return []
  const intent = callIntent(call.name, call.argsRaw)
  if (intent === null) return []
  const settled = (block as { isError?: unknown }).isError !== undefined
  if (settled && (block as ToolResultNode).isError) return []

  const changes: BlockChange[] = []
  if (intent.path !== null) {
    let diffs = intent.diffs
    if (settled) {
      const applied = appliedDiffs((block as ToolResultNode).meta)
      if (applied !== null) {
        const own = applied.filter(diff => diff.path === intent.path)
        if (own.length > 0) diffs = own
      }
    }
    const sourceCallId = (block as ToolResultNode).callId
    if (diffs.length > 0) {
      changes.push({
        path: intent.path,
        diffs: typeof sourceCallId === 'string'
          ? diffs.map(diff => ({ ...diff, sourceCallId }))
          : diffs,
      })
    }
  }
  for (const path of intent.deletions) changes.push({ path, diffs: [], deleted: true })
  return changes
}

/** Settled changes for a tool block tree (the block itself plus `subCalls`). */
function collectChanges(block: ToolCallBlock, out: BlockChange[]): void {
  const settledNode = block as ToolResultNode
  if (settledNode.kind === 'tool-result') {
    for (const change of blockChanges(block)) out.push(change)
  }
  const subCalls = (block as { subCalls?: unknown }).subCalls
  if (!Array.isArray(subCalls)) return
  for (const child of subCalls) {
    const node = child as ToolCallBlock
    if ((node as ToolResultNode).kind === 'tool-result') collectChanges(node, out)
  }
}

/**
 * Attribute an event seq to its owning turn. Completed turns own the seq
 * range up to their `turn/end` seq; anything past the last completed end
 * belongs to the live turn (the in-flight `partial` / running call's turn,
 * or the next turn number when nothing live is observable).
 */
function buildTurnIndex(snapshot: ConversationSnapshot) {
  const view = normalizeSnapshot(snapshot)
  const ends = [...(view?.turnEnds.entries() ?? [])].sort((a, b) => a[1] - b[1])
  const active = view?.partial?.turn ?? view?.runningCalls[0]?.turn
  const completed = ends.at(-1)?.[0]
  return {
    nodes: (view?.nodes ?? []) as readonly ToolResultNode[],
    latest: active ?? completed,
    attribute(seq: number) {
      // Lower bound by end seq also works for replayed nodes arriving out of order.
      let low = 0
      let high = ends.length
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (ends[mid]![1] < seq) low = mid + 1
        else high = mid
      }
      const end = ends[low]
      return end ? { turn: end[0], live: false } : { turn: active ?? (completed ?? 0) + 1, live: true }
    }
  }
}

// The badge, recorder and Last turn filter read the same immutable snapshot.
const turnIndexes = new WeakMap<ConversationSnapshot, ReturnType<typeof buildTurnIndex>>()
function turnIndex(snapshot: ConversationSnapshot) {
  let index = turnIndexes.get(snapshot)
  if (!index) {
    index = buildTurnIndex(snapshot)
    turnIndexes.set(snapshot, index)
  }
  return index
}

/** Derive one session's per-turn produced-file changes (uncached core). */
function derive(snapshot: ConversationSnapshot, boundarySeq = -1): TurnFileChanges[] {
  const { nodes, attribute } = turnIndex(snapshot)
  const byTurn = new Map<number, { live: boolean; files: Map<string, FileAccumulator> }>()
  for (const node of nodes) {
    if (node.kind !== 'tool-result' || node.isError || node.seq <= boundarySeq) continue
    const changes: BlockChange[] = []
    collectChanges(node, changes)
    if (changes.length === 0) continue
    const { turn, live } = attribute(node.seq)
    let group = byTurn.get(turn)
    if (group === undefined) {
      group = { live, files: new Map() }
      byTurn.set(turn, group)
    }
    for (const change of changes) {
      const existing = group.files.get(change.path)
      if (change.deleted === true) {
        if (existing === undefined) group.files.set(change.path, { diffs: [], deleted: true })
        else existing.deleted = true
        continue
      }
      if (existing === undefined) group.files.set(change.path, { diffs: [...change.diffs] })
      else {
        existing.diffs.push(...change.diffs)
        delete existing.deleted
      }
    }
  }
  return [...byTurn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, group]) => ({ turn, live: group.live, files: turnFiles(group.files) }))
}

/**
 * Snapshot-identity cache: the sidebar badge runs this derivation on every
 * tab-bar render, so the result is memoized per immutable snapshot reference
 * (the session publishes a fresh reference only when content changes).
 */
const cache = new WeakMap<ConversationSnapshot, { key: string; turns: TurnFileChanges[] }>()

/** Derive per-turn produced-file changes for one session snapshot. */
export function deriveSessionChanges(snapshot: ConversationSnapshot | null, reset?: { boundarySeq: number } | null, generation = ''): TurnFileChanges[] {
  if (snapshot === null) return []
  const key = generation + ':' + (reset?.boundarySeq ?? -1)
  const hit = cache.get(snapshot)
  if (hit?.key === key) return hit.turns
  const derived = derive(snapshot, reset?.boundarySeq ?? -1)
  cache.set(snapshot, { key, turns: derived })
  return derived
}

/** Latest actual conversation turn, including a turn that changed no files. */
export function lastTurnChanges(snapshot: ConversationSnapshot | null, turns: readonly TurnFileChanges[]): readonly TurnFileChanges[] {
  const latest = (snapshot && turnIndex(snapshot).latest) ?? turns.at(-1)?.turn
  return turns.filter(turn => turn.turn === latest)
}

/**
 * One Code Mode (`run_code`) root visible in the snapshot, with the turn it
 * settles into. The snapshot now carries settled `subCalls` with their own
 * call heads and result metadata, so those are the primary source; this root
 * list only feeds the Host recorder fallback for roots whose nested facts did
 * not survive into the snapshot.
 */
export interface SessionRoot {
  readonly seq?: number
  readonly turn: number
  readonly live: boolean
  readonly rootCallId: string
}

/** Settled roots include failed programs whose nested calls were accepted before failure. */
export function deriveSessionRoots(snapshot: ConversationSnapshot, reset?: { boundarySeq: number } | null): SessionRoot[] {
  const { nodes, attribute } = turnIndex(snapshot)
  const roots: SessionRoot[] = []
  for (const node of nodes) {
    if (node.kind !== 'tool-result' || node.seq <= (reset?.boundarySeq ?? -1)) continue
    const { turn, live } = attribute(node.seq)
    roots.push({ turn, live, rootCallId: node.callId, seq: node.seq })
  }
  return roots
}

/**
 * Merge Host-recorded Code Mode mutations into the snapshot-derived turns:
 * hunks rebuilt from the full before/after are appended to the owning turn's
 * file groups (same-path entries stay one row, hunks appended in dispatch
 * order), so the tab's diff rendering, status inspection and undo all work on
 * programmatic edits exactly like model-direct ones. All inputs are immutable;
 * the result is a fresh array only when a recorded mutation matched a visible
 * root.
 */
export function mergeRecordedTurns(
  turns: readonly TurnFileChanges[],
  roots: readonly SessionRoot[],
  recorded: readonly RecordedMutation[],
): readonly TurnFileChanges[] {
  if (recorded.length === 0 || roots.length === 0) return turns
  const rootTurns = new Map(roots.map(root => [root.rootCallId, root]))
  const result = new Map(turns.map(turn => [turn.turn, turn]))
  // Copy only affected turns. Keep the Host's dispatch order across interleaved roots.
  const groups = new Map<number, { live: boolean; files: Map<string, FileAccumulator> }>()
  for (const mutation of recorded) {
    const owner = rootTurns.get(mutation.rootCallId)
    if (owner === undefined) continue
    let group = groups.get(owner.turn)
    if (group === undefined) {
      const original = result.get(owner.turn)
      group = { live: original?.live ?? owner.live, files: new Map() }
      for (const { path, diffs, ...rest } of original?.files ?? []) {
        group.files.set(path, { ...rest, diffs: [...diffs] })
      }
      groups.set(owner.turn, group)
    }
    mergeRecordedMutation(group.files, mutation)
  }
  if (!groups.size) return turns
  for (const [turn, group] of groups) {
    if (group.files.size) result.set(turn, { turn, live: group.live, files: turnFiles(group.files) })
  }
  return [...result.values()].sort((left, right) => left.turn - right.turn)
}

/** Replace only the matching call's fragments, retaining uncaptured same-path changes. */
function mergeRecordedMutation(files: Map<string, FileAccumulator>, mutation: RecordedMutation): void {
  const full: ProducedFileDiff = {
    path: mutation.path,
    oldText: mutation.before,
    newText: mutation.after,
    oldStart: 1,
    newStart: 1,
  }
  const callId = mutation.subCallId ?? mutation.rootCallId
  const diffs = mutation.recordId
    ? [{ ...full, sourceCallId: callId, ...(mutation.complete ? { recordId: mutation.recordId } : {}) }]
    : diffsFromBeforeAfter(mutation.path, mutation.before, mutation.after)
  if (diffs.length === 0) return

  let file = files.get(mutation.path)
  if (!file) {
    file = { diffs: [...diffs], reviewDiffs: [full] }
    files.set(mutation.path, file)
  } else {
    const replacementIndex = mutation.recordId
      ? file.diffs.findIndex(diff => diff.sourceCallId === callId)
      : -1
    if (replacementIndex >= 0) {
      const retained = file.diffs.filter(diff => diff.sourceCallId !== callId)
      retained.splice(replacementIndex, 0, ...diffs)
      file.diffs = retained
      file.reviewDiffs = retained
    } else {
      file.reviewDiffs = [...(file.reviewDiffs ?? file.diffs), full]
      file.diffs.push(...diffs)
    }
  }
  if (mutation.reason) file.note = mutation.reason
}

/** Count distinct changed paths across every turn (the sidebar badge count). */
export function countChangedFiles(turns: readonly TurnFileChanges[]): number {
  const paths = new Set<string>()
  for (const turn of turns) {
    for (const file of turn.files) paths.add(file.path)
  }
  return paths.size
}

/**
 * Turns that stay in the review tab's MAIN list: the newest
 * {@link ARCHIVE_KEEP_TURNS} turns plus every live (still-running) turn.
 * Older completed turns auto-archive to the tab's bottom section (issue #5:
 * long sessions accumulate dozens of diff groups and weigh the page down).
 */
export const ARCHIVE_KEEP_TURNS = 5

/** Archived turns render this many groups per loaded page once the section opens. */
export const ARCHIVE_PAGE_TURNS = 10

/**
 * Debug/demo override for the keep threshold: `?frtArchiveKeep=N` in the app
 * URL forces N (0 archives every completed turn) so the archive UI can be
 * exercised on sessions with few change-bearing turns. Null when absent.
 */
function archiveKeepOverride(): number | null {
  try {
    const param = new URLSearchParams(window.location.search).get('frtArchiveKeep')
    if (param === null) return null
    const value = Number(param)
    if (Number.isInteger(value) && value >= 0) return value
  } catch {
    // Non-browser context (tests): no override.
  }
  return null
}

/** Split turns into the main list and the auto-archived tail (both newest-first). */
export function splitArchivedTurns(
  turns: readonly TurnFileChanges[],
  keep = ARCHIVE_KEEP_TURNS,
): { main: readonly TurnFileChanges[]; archived: readonly TurnFileChanges[] } {
  const effective = archiveKeepOverride() ?? keep
  const descending = [...turns].sort((left, right) => right.turn - left.turn)
  const kept = new Set(descending.slice(0, effective).map(turn => turn.turn))
  const main: TurnFileChanges[] = []
  const archived: TurnFileChanges[] = []
  for (const turn of descending) {
    // A live turn never archives, however old its number is.
    if (turn.live || kept.has(turn.turn)) main.push(turn)
    else archived.push(turn)
  }
  return { main, archived }
}

/** Trailing path segment, the part that identifies the file at a glance. */
export function basename(path: string): string {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return at === -1 ? path : path.slice(at + 1)
}

/** POSIX root, drive-letter, or UNC absolute-path test (separator-agnostic). */
function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(path)
}

/** Resolve a (possibly relative) tool path against the session cwd. */
export function resolveSessionPath(cwd: string | undefined, path: string): string {
  if (isAbsolutePath(path)) return path
  const base = cwd ?? ''
  if (base === '') return path
  const separator = base.includes('\\') ? '\\' : '/'
  return `${base.replace(/[\\/]+$/, '')}${separator}${path}`
}
