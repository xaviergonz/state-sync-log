import { describe, expect, it } from "vitest"
import { draft, update } from "../../src/index"
import { createTestStore, loadDoc, settle } from "../utils"

type State = { n: number }

describe("a listener that disposes of the document", () => {
  it("leaves no quiet time counted when it does so on entries of somebody else", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
    const autoCommit = { idleMs: 60_000, maxEntries: 1000, turnDelayMs: { min: 0, max: 0 } }
    const doc = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      autoCommit,
    })
    const other = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    doc.subscribe(() => doc.dispose())

    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()
    await settle()

    // nothing is left running, the count of the quiet time among it
    const { life } = doc as unknown as { life: { kind: string; idle?: unknown } }
    expect(life).toMatchObject({ kind: "ended" })
    expect(life.idle).toBeUndefined()
    other.dispose()
    store.dispose()
  })
})

describe("a status listener that disposes of the document", () => {
  it("leaves no quiet time counted when it does so as the document gets up to date", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
    const other = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    // an entry nobody has committed: the quiet time is counted from the moment it is read
    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()

    // the timers of that quiet time that are still to fire
    const idleMs = 61_234
    const armed = new Set<unknown>()
    const { setTimeout: realSet, clearTimeout: realClear } = globalThis
    globalThis.setTimeout = ((handler: () => void, ms?: number, ...args: unknown[]) => {
      const timer = realSet(handler, ms, ...args)
      if (ms === idleMs) armed.add(timer)
      return timer
    }) as typeof setTimeout
    globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => {
      armed.delete(timer)
      realClear(timer)
    }) as typeof clearTimeout
    try {
      const loading = loadDoc<State>({
        connection: storeDoc.createConnection(),
        autoCommit: { idleMs, maxEntries: 1000, turnDelayMs: { min: 0, max: 0 } },
        whileLoading: (doc) => {
          doc.subscribeStatus((status) => {
            if (status.connection === "live") doc.dispose()
          })
        },
      })
      await expect(loading).rejects.toMatchObject({ code: "stopped" })
      await settle()
      expect(armed.size).toBe(0)
    } finally {
      for (const timer of armed) realClear(timer as Parameters<typeof clearTimeout>[0])
      globalThis.setTimeout = realSet
      globalThis.clearTimeout = realClear
      other.dispose()
      store.dispose()
    }
  })
})

describe("a document disposed of by one of its listeners", () => {
  async function twoDocs() {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
    const open = () =>
      loadDoc<State>({
        connection: storeDoc.createConnection(),
        autoCommit: false,
      })
    return { doc: await open(), other: await open() }
  }

  it("tells the change listeners after it nothing more", async () => {
    const { doc, other } = await twoDocs()
    const heard: number[] = []
    doc.subscribe((state) => {
      heard.push(state.n)
      // an edit of its own queues a change, which is not told either
      update(() => {
        draft(doc).n = 100
      })
      doc.dispose()
    })
    doc.subscribe((state) => heard.push(-state.n))
    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()
    await settle()
    expect(heard).toEqual([1])
  })

  it("tells the status listeners after it nothing more", async () => {
    const { doc } = await twoDocs()
    const heard: string[] = []
    doc.subscribeStatus(() => {
      heard.push("first")
      doc.dispose()
    })
    doc.subscribeStatus(() => heard.push("second"))
    update(() => {
      draft(doc).n = 1
    })
    await settle()
    expect(heard).toEqual(["first"])
  })
})
