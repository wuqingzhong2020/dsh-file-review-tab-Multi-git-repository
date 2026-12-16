import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { RECORDED_BATCH_SIZE, type RecordedMutation, type RecordedResult } from '../change-types.ts'
import type { FileReviewRemote } from './file-review-model.ts'
import { t } from './locales.ts'
import { loadReviewHistory } from './review-reset.ts'
import type { SessionRoot } from './session-changes.ts'

const HISTORY_PAGE_LIMIT = 60

/** Opening and concurrent readers publish their completion through the Session face. */
function waitForSessionChange(binding: SessionBinding, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      unsubscribe()
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const unsubscribe = binding.session.subscribe(finish)
    signal.addEventListener('abort', finish, { once: true })
  })
}

/** Load only as far back as a reset allows, or a bounded number of ordinary pages. */
export async function loadReviewPages(binding: SessionBinding, boundarySeq: number | undefined, signal: AbortSignal): Promise<void> {
  let oldest = Infinity
  for (let pages = 0; !signal.aborted && pages < HISTORY_PAGE_LIMIT;) {
    const state = binding.session.getSnapshot()
    if (state.removed || state.openError || state.openState === 'error') throw new Error(t('reviewResetNotReady'))
    // The initial window reports hasMore=false until open completes. A busy loader
    // silently ignores loadThrough, so wait for its completion too.
    const coldBlank = state.openState === 'cold' && state.blank
    if (state.loadingOlder || (state.openState !== 'open' && !coldBlank)) {
      await waitForSessionChange(binding, signal)
      continue
    }
    if (boundarySeq !== undefined) return loadReviewHistory(binding, boundarySeq)
    const window = binding.eventSource.getSnapshot()
    if (!window.hasMore) return
    const first = window.entries.find(entry => entry.type === 'event')?.event.seq
    // loadOlder may resolve after a failed page. Live tail appends are not progress.
    if (first === undefined || first >= oldest) return
    oldest = first
    await binding.session.loadOlder()
    pages++
  }
}

/** Only the ordered unique root IDs are part of the Host request. */
export function recordedRootsKey(roots: readonly SessionRoot[]): string {
  return roots.length ? JSON.stringify([...new Set(roots.map(root => root.rootCallId))]) : ''
}

/** Publish only a complete set of batches, retaining Host order within each root. */
export async function loadRecordedChanges(
  remote: Pick<FileReviewRemote, 'recorded'>,
  rootCallIds: readonly string[],
  signal: AbortSignal,
): Promise<RecordedResult | undefined> {
  const mutations: RecordedMutation[] = []
  const warnings = new Set<string>()
  for (let start = 0; start < rootCallIds.length; start += RECORDED_BATCH_SIZE) {
    if (signal.aborted) return
    const result = await remote.recorded({ rootCallIds: rootCallIds.slice(start, start + RECORDED_BATCH_SIZE) })
    if (signal.aborted || !result.ok) return
    for (const mutation of result.value.mutations) mutations.push(mutation)
    for (const warning of result.value.warnings ?? []) warnings.add(warning)
  }
  return { mutations, ...(warnings.size ? { warnings: [...warnings] } : {}) }
}
