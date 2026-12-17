import { expect, it } from "vitest"
import type { StateSyncLogFault } from "../../src/index"
import { appendArgs, createTestStore, handTx, loadDoc, settle } from "../utils"

type State = { list: number[] }

it("replays a splice with many inserts that fits in one entry", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { list: [] } satisfies State })
  const faults: StateSyncLogFault[] = []
  const load = () =>
    loadDoc<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
      whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)),
    })
  const a = await load()

  // a valid tx below the default entry limit (256 KB), as an engine that takes more arguments
  // in a call than this one emits it
  const bytes = handTx({
    client: "other",
    seq: 1,
    ops: [
      {
        kind: "splice",
        path: ["list"],
        index: 0,
        deleteCount: 0,
        inserts: new Array(126_000).fill(0),
      },
    ],
    ver: 1,
  })
  expect(bytes.length).toBeLessThan(256 * 1024)
  await storeDoc.createConnection().append(await appendArgs(store, [bytes]))
  await settle()

  // the client that was connected has decided the entry, one way or the other
  expect(a.getStatus()).toMatchObject({ uncommittedEntries: 1, stopped: null })
  // and the document can still be opened
  const b = await load()
  expect(b.getSyncedState()).toStrictEqual(a.getSyncedState())
})
