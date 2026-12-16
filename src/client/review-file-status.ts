import {
  REVIEW_BATCH_FILES, REVIEW_FILE_HUNKS, REVIEW_HUNK_TEXT_LIMIT, REVIEW_REQUEST_BYTES,
  type FileReviewChange, type FileReviewFileState, type FileReviewRequest, type FileReviewResult,
} from '../change-types.ts'
import { stateKey, type FlatChange } from './file-review-model.ts'

/** A recorded hunk can replace a provisional one without changing the hunk count. */
export function sameReviewChanges(previous: readonly FlatChange[], next: readonly FlatChange[]): boolean {
  return previous.length === next.length && next.every((file, index) => {
    const old = previous[index]!
    if (old.turn !== file.turn || old.path !== file.path || old.deleted !== file.deleted) return false
    if (old.diffs === file.diffs) return true
    return old.diffs.length === file.diffs.length && file.diffs.every((diff, i) => {
      const prior = old.diffs[i]!
      return prior === diff || (prior.recordId === diff.recordId && prior.sourceCallId === diff.sourceCallId
        && prior.path === diff.path && prior.oldStart === diff.oldStart && prior.newStart === diff.newStart
        && prior.oldText === diff.oldText && prior.newText === diff.newText)
    })
  })
}

/** Only read-only inspection can be split. Keep each file's complete hunk sequence together. */
export async function inspectReviewChanges(
  items: readonly FlatChange[],
  inspect: (request: FileReviewRequest) => Promise<FileReviewResult>,
  signal: AbortSignal,
): Promise<Map<string, FileReviewFileState>> {
  const states = new Map<string, FileReviewFileState>()
  const encoder = new TextEncoder()
  const overhead = JSON.stringify({ action: 'undo', files: [] }).length
  const files: FileReviewChange[] = []
  const keys: string[] = []
  let bytes = overhead
  const flush = async () => {
    const result = await inspect({ action: 'undo', files: files.slice() })
    signal.throwIfAborted()
    for (const [i, key] of keys.entries()) {
      const file = result.files[i]
      if (file) states.set(key, file.state)
    }
    files.length = keys.length = 0
    bytes = overhead
  }
  for (const item of items) {
    signal.throwIfAborted()
    const key = stateKey(item.turn, item.path)
    if (item.diffs.length > REVIEW_FILE_HUNKS || item.diffs.some(diff =>
      (diff.oldText?.length ?? 0) > REVIEW_HUNK_TEXT_LIMIT || diff.newText.length > REVIEW_HUNK_TEXT_LIMIT)) {
      states.set(key, 'unsupported')
      continue
    }
    const file = { path: item.path, diffs: item.diffs }
    const size = encoder.encode(JSON.stringify(file)).byteLength
    if (overhead + size > REVIEW_REQUEST_BYTES) {
      states.set(key, 'unsupported')
      continue
    }
    if (files.length && (files.length === REVIEW_BATCH_FILES || bytes + size + 1 > REVIEW_REQUEST_BYTES)) await flush()
    bytes += size + (files.length ? 1 : 0)
    files.push(file)
    keys.push(key)
  }
  if (files.length) await flush()
  return states
}
