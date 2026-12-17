import { expect, it } from "vitest"
import type { StateSyncLogStop } from "../../src/index"
import { draft, update } from "../../src/index"
import { createTestStore, loadDoc, recordStops, settle } from "../utils"

type State = { n: number }

it("stops the document when replaying an entry fails in a way nobody expected", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } satisfies State })
  const boom = new Error("not a rejection, not a failed operation")
  let broken = false
  const stops: StateSyncLogStop[] = []
  const doc = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    applyTx: {
      reset() {},
      batch(run) {
        run()
        if (broken) {
          throw boom
        }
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

  broken = true
  update(() => {
    draft(other).n = 1
  })
  await other.whenSynced()
  await settle()

  // not "live" with a state that will never move again
  expect(doc.getStatus().stopped?.reason).toBe("validatorFault")
  expect(stops).toEqual([{ reason: "validatorFault", error: boom }])
  doc.dispose()
  other.dispose()
})
