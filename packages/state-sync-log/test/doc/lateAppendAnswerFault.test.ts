import { expect, it } from "vitest"
import type {
  StateSyncLogConnection,
  StateSyncLogPush,
  StateSyncLogStop,
  StateSyncLogSyncResult,
} from "../../src/index"
import { draft, update } from "../../src/index"
import { createTestStore, forgetIdleWriters, loadDoc, recordStops, settle } from "../utils"

type State = { n: number }

it("stops the document when the view cannot be made again after a late answer to an append", async () => {
  const WINDOW = 60_000
  const { store, clock } = createTestStore(WINDOW)
  const storeDoc = await store.createDoc({ initialState: { n: 0 } satisfies State })
  const inner = storeDoc.createConnection()

  // a link that loses the pushes, reads the log one entry at a time, and answers late: the
  // answer to the append comes while the second page of a read is on its way
  let listener: ((push: StateSyncLogPush) => void) | null = null
  let held = false
  let syncs = 0
  let releaseAppend: (() => void) | null = null
  const connection: StateSyncLogConnection = {
    ...inner,
    subscribe: (to) => {
      listener = to
      return inner.subscribe((push) => {
        if (!held) to(push)
      })
    },
    sync: (request) => {
      if (!held) return inner.sync(request)
      if (syncs++ > 0) return new Promise<StateSyncLogSyncResult>(() => {})
      return inner.sync({ ...request, limit: 1 })
    },
    append: async (request) => {
      const answer = await inner.append(request)
      if (held) {
        await new Promise<void>((resolve) => {
          releaseAppend = resolve
        })
      }
      return answer
    },
  }

  const boom = new Error("not a rejection, not a failed operation")
  let broken = false
  const stops: StateSyncLogStop[] = []
  const doc = await loadDoc<State>({
    connection,
    applyTx: {
      reset() {
        if (broken) {
          throw boom
        }
      },
      batch(run) {
        run()
      },
      apply() {},
      revert() {},
    },
    autoCommit: false,
    whileLoading: (loading) => recordStops(loading, stops),
  })
  const other = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  const unhandled: unknown[] = []
  const onUnhandled = (error: unknown) => unhandled.push(error)
  process.on("unhandledRejection", onUnhandled)
  process.on("uncaughtException", onUnhandled)

  held = true
  // the edit gets in, and its answer is on its way
  update(() => {
    draft(doc).n = 1
  })
  await settle()
  expect(releaseAppend).not.toBeNull()
  // a head covers it, the store forgets who wrote it, and the log goes on
  clock.now += 2 * WINDOW
  await forgetIdleWriters(storeDoc)
  for (const n of [2, 3]) {
    update(() => {
      draft(other).n = n
    })
  }
  await other.whenSynced()
  // the read starts again from that head, which says nothing of the edit, and is not over
  ;(listener as unknown as (push: StateSyncLogPush) => void)({ kind: "behind" })
  await settle()
  expect(syncs).toBe(2)
  expect(doc.getSyncedState()).toEqual({ n: 2 })
  expect(doc.getStatus().stopped).toBeNull()
  expect(doc.getStatus().pendingTxs).toBe(1)

  broken = true
  ;(releaseAppend as unknown as () => void)()
  await settle()
  await settle()

  process.off("unhandledRejection", onUnhandled)
  process.off("uncaughtException", onUnhandled)
  expect(unhandled).toEqual([])
  expect(doc.getStatus().stopped?.reason).toBe("validatorFault")
  expect(stops).toEqual([{ reason: "validatorFault", error: boom }])
  doc.dispose()
  other.dispose()
})
