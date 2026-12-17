import { expect, it } from "vitest"
import { check, draft, StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"

type Board = { title: string; tags: string[] }

async function open() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ initialState: { title: "home", tags: [] } })
  const doc = await StateSyncLogDoc.load<Board>({ connection: storeDoc.createConnection() })
  return { doc, store }
}

it("update throws a TypeError for a recipe that returns a promise, and emits nothing", async () => {
  const { doc, store } = await open()
  const before = doc.getState()
  const recipe = async () => {
    draft(doc).title = "changed before the await"
  }
  // @ts-expect-error a recipe has to be synchronous
  expect(() => update(recipe)).toThrow(TypeError)
  expect(doc.getState()).toBe(before)
  expect(doc.getStatus().pendingTxs).toBe(0)
  // the recipe is over: its drafts are gone, and a draft can be asked for outside it no more
  expect(() => draft(doc)).toThrow(TypeError)
  doc.dispose()
  store.dispose()
})

it("check throws a TypeError for a recipe that returns a promise", async () => {
  const { doc, store } = await open()
  const recipe = () => {
    draft(doc).tags.push("x")
    return Promise.resolve()
  }
  // @ts-expect-error a recipe has to be synchronous
  expect(() => check(recipe)).toThrow(TypeError)
  expect(doc.getState().tags).toEqual([])
  doc.dispose()
  store.dispose()
})

it("update takes a recipe that returns what is not a promise", async () => {
  const { doc, store } = await open()
  const tx = update(() => (draft(doc).title = "renamed"))
  expect(tx).not.toBeNull()
  expect(doc.getState().title).toBe("renamed")
  doc.dispose()
  store.dispose()
})

it("update and check take a recipe that returns one of its drafts", async () => {
  const { doc, store } = await open()
  update(() => {
    draft(doc).tags.push("b", "a")
  })
  expect(() => check(() => draft(doc).tags.sort())).not.toThrow()
  expect(() => update(() => draft(doc).tags.reverse())).not.toThrow()
  expect(doc.getState().tags).toEqual(["a", "b"])
  doc.dispose()
  store.dispose()
})
