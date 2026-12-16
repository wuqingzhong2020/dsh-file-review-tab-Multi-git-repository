import { reviewStateFor } from './review-session-state.ts'
import { loadRecordedChanges, loadReviewPages, recordedRootsKey } from './review-history-loader.ts'
import { reviewHistoryCovered } from './review-reset.ts'
import { FILE_REVIEW_REMOTE_NAMESPACE } from '../service-names.ts'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationSnapshot } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RecordedResult } from '../change-types.ts'
import { deriveSessionChanges, deriveSessionRoots, mergeRecordedTurns } from './session-changes.ts'
import type { FileReviewRemote } from './file-review-model.ts'

/** Observable target-neutral Conversation snapshot source (DSH 0.2). */
interface ConversationSource {
  getSnapshot(): ConversationSnapshot
  subscribe(listener: () => void): () => void
}

/** The slice of `ctx.uiConversation` this tab needs. */
interface UiConversationFace {
  binding(id: SessionId): { readonly snapshot: ConversationSource }
}

/** Read the conversation and merge Host-only nested Code Mode mutations. */
export function useFileReviewConversation(
  ctx: Context,
  sessions: ISessions,
  sessionId: string,
  visible: boolean,
  tick: number,
) {
  const reviewStore = useMemo(() => reviewStateFor(sessionId), [sessionId])
  const reviewState = useSyncExternalStore(reviewStore.subscribe, reviewStore.getSnapshot, reviewStore.getSnapshot)
  const { reset, generation } = reviewState
  // A tab can mount before this session is bound or outlive a reconnect.
  const subscribeBinding = useCallback(
    (notify: () => void) => visible ? sessions.retainInfo(sessionId as SessionId).subscribe(notify) : () => {},
    [visible, sessions, sessionId],
  )
  const readBinding = useCallback(() => sessions.binding(sessionId as SessionId), [sessions, sessionId])
  const binding = useSyncExternalStore(subscribeBinding, readBinding, readBinding)
  const [coverage, setCoverage] = useState<{ binding: SessionBinding; generation: string }>()
  const [resetError, setResetError] = useState<string | null>(null)
  const boundarySeq = reset?.boundarySeq
  useEffect(() => {
    setResetError(null)
    if (!visible || !binding) return
    const controller = new AbortController()
    void loadReviewPages(binding, boundarySeq, controller.signal).then(() => {
      if (!controller.signal.aborted && boundarySeq !== undefined) setCoverage({ binding, generation })
    }).catch(cause => {
      // Ordinary pages remain usable after a failure. A reset needs verified coverage.
      if (!controller.signal.aborted && boundarySeq !== undefined) setResetError(String(cause))
    })
    return () => controller.abort()
  }, [binding, visible, generation, boundarySeq, tick])
  const covered = !reset || (!!binding && coverage?.binding === binding && coverage.generation === generation
    && reviewHistoryCovered(binding, reset.boundarySeq))
  // Live target-neutral Conversation projection for THIS session. DSH 0.2
  // keeps Chat-owned transcript state under the `chat` entry of `views`.
  const uiConversation = (ctx as unknown as { get(name: string): unknown }).get(
    'uiConversation',
  ) as UiConversationFace | undefined
  let conversationSource: ConversationSource | undefined
  try {
    conversationSource = uiConversation?.binding(sessionId as SessionId).snapshot
  } catch {
    // The session may not have a binding yet (fresh/archived); the tab shows
    // its empty state and re-derives once a snapshot is available.
    conversationSource = undefined
  }
  const subscribe = useCallback(
    (listener: () => void) => visible ? conversationSource?.subscribe(listener) ?? (() => {}) : () => {},
    [conversationSource, visible],
  )
  const retainedSnapshot = useRef<ConversationSnapshot | null>(null)
  const getSnapshot = useCallback(() => {
    if (visible) retainedSnapshot.current = conversationSource?.getSnapshot() ?? null
    return retainedSnapshot.current
  }, [conversationSource, visible])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)

  // Text streaming changes snapshot identity without changing the Host request.
  const roots = useMemo(() => (snapshot === null ? [] : deriveSessionRoots(snapshot, reset)), [snapshot, boundarySeq, generation])
  const rootsKey = useMemo(() => recordedRootsKey(roots), [roots])
  const [recorded, setRecorded] = useState<{
    binding: SessionBinding
    generation: string
    rootsKey: string
    result: RecordedResult
  } | null>(null)
  useEffect(() => {
    if (!visible || !binding || !rootsKey) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      const remote = binding.ctx.get(FILE_REVIEW_REMOTE_NAMESPACE) as FileReviewRemote | undefined
      if (!remote) return
      void loadRecordedChanges(remote, JSON.parse(rootsKey) as string[], controller.signal)
        .then(result => {
          if (result && !controller.signal.aborted) setRecorded({ binding, generation, rootsKey, result })
        })
        .catch(() => {
          // Keep the previous complete result. Refresh, reopening or new roots retry.
        })
    }, 200)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [visible, rootsKey, tick, binding, generation])

  const currentRecords = recorded && recorded.binding === binding && recorded.generation === generation && recorded.rootsKey === rootsKey ? recorded : null
  const merged = useMemo(
    () => mergeRecordedTurns(deriveSessionChanges(snapshot, reset, generation), roots, currentRecords?.result.mutations ?? []),
    [snapshot, roots, currentRecords, reset?.boundarySeq, generation],
  )
  const ready = !reviewState.invalid && covered && snapshot !== null && (!rootsKey || currentRecords !== null)
  const firstHostTurn = merged[0]?.turn
  useEffect(() => {
    if (!visible || !ready || !reset || reset.baseHostTurn !== null || firstHostTurn === undefined) return
    let active = true
    void reviewStore.establishBase(generation, firstHostTurn).catch(cause => {
      if (active) setResetError(String(cause))
    })
    return () => { active = false }
  }, [visible, ready, generation, reset?.baseHostTurn, firstHostTurn, reviewStore])
  const turns = !reviewState.invalid && covered && (!reset || reset.baseHostTurn !== null) ? merged : []
  return {
    reviewState,
    reviewStore,
    resetError,
    snapshot,
    turns,
    recordedWarnings: currentRecords?.result.warnings ?? [],
    ready,
  }
}
