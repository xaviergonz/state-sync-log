import { expect, it } from "vitest"
import { type StateSyncLogPush, type StateSyncLogStop, StateSyncLogStore } from "../../src/index"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"
import { codeOf, loadDoc, recordStops, settle, storedHead } from "../utils"

// A client of newer code that loses the chunks of the head it was loading, because the document
// was deleted and created again under its id meanwhile (by another server of the same database),
// asks for the head again. It still knows which document it was on, so what it declares raises
// nothing of the new one.

type State = { n: number }

it("does not raise the version the new document requires when a client reloads the head of the old one", async () => {
  const inner = new StateSyncLogMemoryStoreStorage()
  // the first chunk read is held until the document has been replaced
  const held = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  let holding = true
  const storage = new Proxy(inner, {
    get(target, key) {
      if (key !== "getBlob") return Reflect.get(target, key).bind(target)
      return async (...args: Parameters<StateSyncLogMemoryStoreStorage["getBlob"]>) => {
        if (holding) {
          holding = false
          reading.resolve()
          await held.promise
        }
        return target.getBlob(...args)
      }
    },
  })
  const store = new StateSyncLogStore({ storage })
  const other = new StateSyncLogStore({ storage: inner })
  const old = await store.createDoc<State>({ docId: "x", initialState: { n: 0 } })
  const stops: StateSyncLogStop[] = []
  const loading = loadDoc<State>({
    connection: old.createConnection(),
    autoCommit: false,
    version: 2,
    migrations: { 2: () => {} },
    whileLoading: (loader) => recordStops(loader, stops),
  })
  await reading.promise

  await other.doc("x").delete()
  await other.createDoc<State>({ docId: "x", initialState: { n: 1 } })
  const pushes: StateSyncLogPush[] = []
  store
    .doc("x")
    .createConnection()
    .subscribe((push) => pushes.push(push))
  held.resolve()
  expect(await codeOf(loading)).toBe("stopped")
  await settle()

  expect(await storedHead(store.doc("x"))).toMatchObject({ requiredVersion: 1 })
  expect(pushes.filter((push) => push.kind === "versionRequired")).toEqual([])
  expect(stops.map((stop) => stop.reason)).toEqual(["historyReplaced"])
  store.dispose()
  other.dispose()
})
