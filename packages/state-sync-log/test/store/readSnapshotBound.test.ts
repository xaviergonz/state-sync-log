import { expect, it } from "vitest"
import { StateSyncLogMemoryStoreStorage, StateSyncLogStore } from "../../src/index"
import { appendArgs } from "../utils"

it("a snapshot whose cut keeps being overtaken by commits is given up on", async () => {
  const inner = new StateSyncLogMemoryStoreStorage()
  let reads = 0
  const storage = new Proxy(inner, {
    get(target, name) {
      const method = Reflect.get(target, name)
      if (name !== "sync" || typeof method !== "function") return method
      return async (...args: Parameters<typeof inner.sync>) => {
        const result = await inner.sync(...args)
        if (args[1].version !== null || result.log === null) return result
        // as if a commit had got in between the head and the log, ten times over
        if (++reads > 10) return result
        const head = await inner.getHead(args[0])
        return {
          ...result,
          log: { ...result.log, head: { ...head!, version: head!.headVersion + 1 } },
        }
      }
    },
  })
  const store = new StateSyncLogStore({ storage })
  const storeDoc = await store.createDoc({ initialState: {} })
  await storeDoc.createConnection().append(await appendArgs(storeDoc, [new Uint8Array([1])]))

  await expect(storeDoc.readSnapshot()).rejects.toMatchObject({ code: "unavailable" })
  // not once per commit, for as long as they come
  expect(reads).toBe(4)
  // and it is read whole once they stop
  reads = 10
  expect((await storeDoc.readSnapshot()).length).toBeGreaterThan(0)
  store.dispose()
})
