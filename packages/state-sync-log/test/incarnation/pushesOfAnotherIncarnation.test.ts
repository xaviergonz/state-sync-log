import { expect, it } from "vitest"
import { draft, StateSyncLogStore, update } from "../../src/index"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"
import { loadDoc, settle } from "../utils"

// A push says which incarnation of the document it is of: what was written to a document that
// was deleted, and pushed only after another one took its id, is never taken for the new one's.

type State = { n: number }

it("does not apply the entries of a deleted document, pushed after another took its id", async () => {
  const inner = new StateSyncLogMemoryStoreStorage()
  // the answer of an append is held: its push goes out when it is let through
  const held = Promise.withResolvers<void>()
  let holding = false
  const storage = new Proxy(inner, {
    get(target, key) {
      if (key !== "append") return Reflect.get(target, key).bind(target)
      return async (...args: Parameters<StateSyncLogMemoryStoreStorage["append"]>) => {
        const result = await target.append(...args)
        if (holding) await held.promise
        return result
      }
    },
  })
  const store = new StateSyncLogStore({ storage })
  const a = await store.createDoc<State>({ docId: "x", initialState: { n: 0 } })
  const docA = await loadDoc<State>({ connection: a.createConnection(), autoCommit: false })
  holding = true
  update(() => {
    draft(docA).n = 101
  })
  for (let i = 0; i < 50 && ((await inner.getHead("x"))?.lastIndex ?? 0) === 0; i++) await null
  expect((await inner.getHead("x"))?.lastIndex).toBe(1)

  await a.delete()
  const b = await store.createDoc<State>({ docId: "x", initialState: { n: 0 } })
  const docB = await loadDoc<State>({ connection: b.createConnection(), autoCommit: false })
  held.resolve()
  await settle()

  expect(docB.getState()).toEqual({ n: 0 })
  expect(docB.getStatus().stopped).toBeNull()
  expect((await b.readCommittedState()).lastIndex).toBe(0)
  docA.dispose()
  docB.dispose()
  store.dispose()
})
