import { useSyncExternalStore } from "react"
import type { StateSyncLogDoc, StateSyncLogStatus } from "state-sync-log"

/**
 * The status of a document, or of one that is loading (the `loader` of `useStateSyncLogDoc`,
 * or what `StateSyncLogDoc.loader` gives). Null while there is nothing to ask: the loader of
 * the first render.
 *
 * ```tsx
 * function Connection({ doc }: { doc: StateSyncLogDoc<Board> }) {
 *   const status = useStateSyncLogStatus(doc)
 *   return <span>{status.pendingTxs > 0 ? "saving…" : status.connection}</span>
 * }
 * ```
 */
export function useStateSyncLogStatus(source: StatusSource): StateSyncLogStatus
export function useStateSyncLogStatus(source: StatusSource | null): StateSyncLogStatus | null
export function useStateSyncLogStatus(source: StatusSource | null): StateSyncLogStatus | null {
  const getStatus = source === null ? noStatus : source.getStatus
  return useSyncExternalStore(
    source === null ? subscribeToNothing : source.subscribeStatus,
    getStatus,
    getStatus
  )
}

type StatusSource = Pick<StateSyncLogDoc<object>, "getStatus" | "subscribeStatus">

const noStatus = () => null
const subscribeToNothing = () => () => {}
