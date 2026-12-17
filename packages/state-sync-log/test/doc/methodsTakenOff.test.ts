import { expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogStore } from "../../src/index"

type Board = { tasks: string[] }

it("works with its methods taken off the document, as a store hook is given them", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ initialState: { tasks: [] } })
  const doc = await StateSyncLogDoc.load<Board>({ connection: storeDoc.createConnection() })
  const {
    getState,
    getSyncedState,
    subscribe,
    getStatus,
    subscribeStatus,
    subscribeTxRejected,
    subscribeFault,
    emit,
    check,
    whenSynced,
    whenPersisted,
    commit,
    resync,
    dispose,
  } = doc

  const heard: number[] = []
  const stops = [
    subscribe((state) => heard.push(state.tasks.length)),
    subscribeStatus(() => {}),
    subscribeTxRejected(() => {}),
    subscribeFault(() => {}),
  ]
  expect(
    check([{ kind: "splice", path: ["tasks"], index: 0, deleteCount: 0, inserts: ["a"] }])
  ).toBeNull()
  emit([{ kind: "splice", path: ["tasks"], index: 0, deleteCount: 0, inserts: ["a"] }])
  emit([{ kind: "splice", path: ["tasks"], index: 1, deleteCount: 0, inserts: ["b"] }])
  expect(getState().tasks).toEqual(["a", "b"])
  expect(heard).toEqual([1, 2])
  await whenSynced()
  expect(getSyncedState()).toBe(getState())
  expect(await whenPersisted()).toBe(true)
  await commit()
  resync()
  expect(getStatus().pendingTxs).toBe(0)
  for (const stop of stops) stop()
  dispose()
  expect(getStatus().stopped).toBeNull()
})
