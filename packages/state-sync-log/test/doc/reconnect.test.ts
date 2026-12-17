import { afterEach, expect, it, vi } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogPush,
  StateSyncLogStore,
  update,
} from "../../src/index"

type State = { a: number; b: number }

afterEach(() => {
  vi.useRealTimers()
})

const flush = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}

/**
 * A connection that follows its contract, whose server can be slow to answer a read and can
 * answer one append with "unavailable" (a busy server, a storage hiccup, a call that timed out).
 */
function slowConnection(inner: StateSyncLogConnection) {
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  inner.subscribe((push) => {
    for (const listener of [...listeners]) listener(push)
  })
  const control = {
    holdReads: false,
    releaseReads: [] as (() => void)[],
    failAppend: null as null | (() => void),
    holdAppend: false,
    push(push: StateSyncLogPush) {
      for (const listener of [...listeners]) listener(push)
    },
  }
  const connection: StateSyncLogConnection = {
    ...inner,
    sync: async (args) => {
      if (control.holdReads)
        await new Promise<void>((resolve) => control.releaseReads.push(resolve))
      return inner.sync(args)
    },
    append: (entries) => {
      if (!control.holdAppend) return inner.append(entries)
      control.holdAppend = false
      // not written, and refused later
      return new Promise((_, reject) => {
        control.failAppend = () => reject(new StateSyncLogError("unavailable"))
      })
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return { connection, control }
}

it("a document does not stay offline with a healthy connection", async () => {
  vi.useFakeTimers()
  const store = new StateSyncLogStore()
  store.dispose()
  const storeDoc = await store.createDoc<State>({ initialState: { a: 0, b: 0 } })
  const { connection, control } = slowConnection(storeDoc.createConnection())
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
  })
  const other = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  await flush()
  expect(doc.getStatus().connection).toBe("live")

  // 1. an edit whose append the server will refuse with "unavailable"
  control.holdAppend = true
  update(() => {
    draft(doc).a = 1
  })
  await flush()
  expect(control.failAppend).not.toBeNull()

  // 2. meanwhile the document catches up (a "behind" push), and the read is slow to answer
  control.holdReads = true
  control.push({ kind: "behind" })
  await flush()
  expect(control.releaseReads).toHaveLength(1)
  expect(doc.getStatus().connection).toBe("catchingUp")

  // 3. the append is refused: the document is offline, with a retry due in 500 ms
  control.failAppend!()
  await flush()
  expect(doc.getStatus().connection).toBe("offline")

  // 4. somebody else writes: the push takes the retry timer away ("the server is there")
  update(() => {
    draft(other).b = 1
  })
  await flush()

  // 5. the slow read is answered, and the catch-up ends well
  control.holdReads = false
  for (const release of control.releaseReads.splice(0)) release()
  await flush()

  // the connection works, nothing is in flight, and a minute goes by
  await vi.advanceTimersByTimeAsync(60_000)
  await flush()
  expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
  expect(other.getState()).toEqual({ a: 1, b: 1 })
})
