import { reviewStateFor } from './review-session-state.ts'
import { FILE_REVIEW_REMOTE_NAMESPACE } from '../service-names.ts'
import { useCallback, useEffect } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  FileReviewAction,
  FileReviewFileState,
  FileReviewRequest,
  FileReviewResult,
} from '../change-types.ts'
import { t, type CopyKey } from './locales.ts'
import { stateKey, type FileReviewRemote, type FlatChange } from './file-review-model.ts'
import { inspectReviewChanges } from './review-file-status.ts'

interface FileReviewActionState {
  readonly states: ReadonlyMap<string, FileReviewFileState>
  readonly setStates: Dispatch<SetStateAction<ReadonlyMap<string, FileReviewFileState>>>
  readonly statusPending: boolean
  readonly setStatusPending: Dispatch<SetStateAction<boolean>>
  readonly busyKey: string | null
  readonly setBusyKey: Dispatch<SetStateAction<string | null>>
}

interface FileReviewActionOptions {
  readonly sessions: ISessions
  readonly sessionId: string
  readonly generation: string
  readonly visible: boolean
  readonly isGitMode: boolean
  readonly inspectable: readonly FlatChange[]
  readonly tick: number
  readonly showNotice: (tone: 'success' | 'error', key: CopyKey, details?: string) => void
  readonly state: FileReviewActionState
}

/** Inspect displayed changes and serialize per-turn/per-file undo and redo. */
export function useFileReviewActions({
  sessions,
  sessionId,
  generation,
  visible,
  isGitMode,
  inspectable,
  tick,
  showNotice,
  state,
}: FileReviewActionOptions) {
  const { states, setStates, statusPending, setStatusPending, busyKey, setBusyKey } = state

  // The Remote invocation path mirrors dsh-file-review: session scopes are
  // minted by the client runtime and cannot statically inject namespaces
  // contributed later, so the namespace rides ctx.get on the session scope.
  const invoke = useCallback(
    async (method: 'status' | 'apply', request: FileReviewRequest): Promise<FileReviewResult> => {
      const scope = sessions.scope(sessionId as SessionId)
      if (scope === undefined) throw new Error(t('sessionUnavailable'))
      const remote = scope.get(FILE_REVIEW_REMOTE_NAMESPACE) as FileReviewRemote | undefined
      if (remote === undefined) throw new Error(t('remoteUnavailable'))
      const store = reviewStateFor(sessionId)
      const result = method === 'apply'
        ? await store.runActivity(generation, () => remote[method](request))
        : await remote[method](request)
      if (store.getSnapshot().generation !== generation) throw new Error(t('reviewResetTargetGone'))
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    },
    [sessions, sessionId, generation],
  )

  // Host-side state inspection: which recorded changes are still applied,
  // already undone, or in conflict. Paused while the tab is not visible.
  useEffect(() => {
    if (!visible || isGitMode || inspectable.length === 0) {
      setStatusPending(false)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    setStatusPending(true)
    // Wait for a quiet window before sending the latest hunks.
    const timer = window.setTimeout(() => {
      inspectReviewChanges(inspectable, request => invoke('status', request), signal)
        .then(next => { if (!signal.aborted) setStates(next) })
        .catch(() => {
          // Transient inspection failure: the buttons stay usable — apply runs
          // the same Host-side checks again before touching disk.
        })
        .finally(() => {
          if (!signal.aborted) setStatusPending(false)
        })
    }, 300)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [visible, isGitMode, inspectable, tick, invoke, setStates, setStatusPending])

  const mergeResultStates = useCallback(
    (items: readonly FlatChange[], result: FileReviewResult) => {
      setStates(current => {
        const next = new Map(current)
        items.forEach((item, index) => {
          const file = result.files[index]
          if (file !== undefined) next.set(stateKey(item.turn, item.path), file.state)
        })
        return next
      })
    },
    [],
  )

  /** Toggle one change set (a whole turn, or one file) undo ↔ redo. */
  const runToggle = useCallback(
    (key: string, items: readonly FlatChange[], action: FileReviewAction) => {
      if (busyKey !== null || items.length === 0) return
      setBusyKey(key)
      invoke('apply', {
        action,
        files: items.map(item => ({ path: item.path, diffs: item.diffs })),
      })
        .then(result => {
          mergeResultStates(items, result)
          const target = action === 'undo' ? 'undone' : 'applied'
          const failures = result.files.filter(file => file.state !== target)
          if (failures.length === 0) {
            showNotice('success', action === 'undo' ? 'undoSuccess' : 'redoSuccess')
          } else {
            showNotice('error', action === 'undo' ? 'undoPartial' : 'redoPartial')
          }
        })
        .catch((error: unknown) => {
          showNotice('error', 'toggleError', error instanceof Error ? error.message : String(error))
        })
        .finally(() => {
          setBusyKey(null)
        })
    },
    [busyKey, invoke, mergeResultStates, showNotice],
  )

  return { states, statusPending, busyKey, runToggle }
}

export type FileReviewActions = ReturnType<typeof useFileReviewActions>
