import { type DependencyList, useEffect, useState } from "react"
import {
  StateSyncLogDoc,
  type StateSyncLogDocLoader,
  type StateSyncLogDocOptions,
} from "state-sync-log"

/** What `useStateSyncLogDoc` gives: `doc` once it has loaded, or `error` if it could not. */
export type StateSyncLogDocLoad<State extends object> = {
  /** The document, once it has a state to show. */
  doc: StateSyncLogDoc<State> | null
  /** What the load failed with: a `StateSyncLogError`, unless the rules threw something else. */
  error: unknown
  /**
   * What loads the document: for `useStateSyncLogStatus`, which then shows the status while it
   * loads too. Null in the first render, and in the one in which `deps` change.
   */
  loader: StateSyncLogDocLoader<State> | null
}

/**
 * Loads a document for as long as the component is mounted, and disposes of it when it
 * unmounts or `deps` change (then another one is loaded). `options` is called once per load,
 * so a connection made in it is made once.
 *
 * ```tsx
 * function BoardPage({ docId }: { docId: string }) {
 *   const { doc, error, loader } = useStateSyncLogDoc<Board>(
 *     () => ({ connection: client.createConnection(docId), validate, persistence }),
 *     [docId]
 *   )
 *   if (error) {
 *     return <LoadFailed error={error} />
 *   }
 *   if (!doc) {
 *     return <Loading loader={loader} />
 *   }
 *   return <Tasks doc={doc} />
 * }
 * ```
 *
 * Disposing does not commit and does not close the connection: what was not sent yet stays in
 * local persistence, if the document has one.
 */
export function useStateSyncLogDoc<State extends object>(
  options: () => StateSyncLogDocOptions<State>,
  deps: DependencyList
): StateSyncLogDocLoad<State> {
  const [load, setLoad] = useState<Load<State> | null>(null)

  useEffect(() => {
    const loader = StateSyncLogDoc.loader(options())
    let mounted = true
    const show = (doc: StateSyncLogDoc<State> | null, error: unknown) => {
      if (mounted) setLoad({ deps, loader, doc, error })
    }
    show(null, null)
    loader.load().then(
      (doc) => show(doc, null),
      (error: unknown) => show(null, error)
    )
    return () => {
      mounted = false
      loader.dispose()
    }
    // biome-ignore lint/correctness/useExhaustiveDependencies: `deps` say when the document is another one
  }, deps)

  // the document of other `deps` is one that is being disposed of
  if (load === null || !sameDeps(load.deps, deps)) return NOT_LOADED
  return load
}

const NOT_LOADED = { doc: null, error: null, loader: null }

type Load<State extends object> = StateSyncLogDocLoad<State> & { deps: DependencyList }

const sameDeps = (a: DependencyList, b: DependencyList) =>
  a.length === b.length && a.every((dep, i) => Object.is(dep, b[i]))
