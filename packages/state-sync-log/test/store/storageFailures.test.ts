import { expect, it } from "vitest"
import {
  isStateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  StateSyncLogStore,
} from "../../src/index"
import { appendArgs, writeHistoryOf } from "../utils"

it("gives what a storage throws as unavailable, with the error of the storage as its cause", async () => {
  const inner = new StateSyncLogMemoryStoreStorage()
  let broken: Error | null = null
  // a database that was closed, a full disk: whatever its driver throws
  const storage = new Proxy(inner, {
    get(target, name) {
      const value = Reflect.get(target, name)
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        if (broken) throw broken
        return value.apply(target, args)
      }
    },
  })
  const store = new StateSyncLogStore({ storage })
  const storeDoc = await store.createDoc({ initialState: { n: 0 } })
  const connection = storeDoc.createConnection()
  const append = await appendArgs(storeDoc, [new Uint8Array([1])], 1)
  const history = await writeHistoryOf(storeDoc)
  const sync = {
    version: 1,
    write: true,
    at: "head" as const,
    limit: 10,
    clients: [],
  }
  broken = new Error("database is not open")

  const calls = [
    () => connection.getBlobs(["k"]),
    () => connection.touchBlobs({ ...history, keys: ["k"] }),
    () => connection.putBlobs({ ...history, blobs: [{ key: "k", bytes: new Uint8Array([1]) }] }),
    () => connection.append(append),
    () => connection.sync(sync),
  ]
  for (const call of calls) {
    const error = await call().then(
      () => null,
      (error: unknown) => error
    )
    expect(isStateSyncLogError(error, "unavailable")).toBe(true)
    expect((error as Error).cause).toBe(broken)
    expect((error as Error).message).toBe("database is not open")
  }
  store.dispose()
})
