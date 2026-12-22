import { describe, expect, it } from "vitest"
import {
  draft,
  failValidation,
  isStateSyncLogError,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  update,
} from "../../src/index"
import {
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  readOnlyWhile,
  recordHeard,
  settle,
} from "../utils"

type Todo = { id: string; text: string; tags: string[] }
type Todos = { todos: Todo[] }

const todo = (id: string): Todo => ({ id, text: `todo ${id}`, tags: [] })
const atMostTwo = (state: Todos) => {
  if (state.todos.length > 2) failValidation()
}

async function setup(storeOptions: ConstructorParameters<typeof StateSyncLogStore>[0] = {}) {
  const store = new StateSyncLogStore(storeOptions)
  const storeDoc = await store.createDoc<Todos>({ initialState: { todos: [] } })
  return { store, storeDoc }
}

describe("the state cannot be changed in place", () => {
  it("throws on a write to the state, to what a tx inserted and to what a rule gets", async () => {
    const { storeDoc } = await setup()
    let ruleCouldWrite = false
    const doc = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
      validate: (state) => {
        try {
          state.todos.push(todo("from the rule"))
          ruleCouldWrite = true
        } catch {}
      },
    })
    expect(() => doc.getState().todos.push(todo("x"))).toThrow(TypeError)

    const mine = todo("a")
    update(() => {
      draft(doc).todos.push(mine)
    })
    const state = doc.getState()
    expect(ruleCouldWrite).toBe(false)
    expect(() => {
      state.todos[0].text = "changed"
    }).toThrow(TypeError)
    expect(() => state.todos[0].tags.push("t")).toThrow(TypeError)
    expect(doc.getState()).toStrictEqual({ todos: [todo("a")] })
    // what the application passed in is still its own
    mine.tags.push("mine")
    expect(doc.getState().todos[0].tags).toEqual([])

    // and so is what arrives from the log, and what a document loads
    const other = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
    })
    await doc.whenSynced()
    await settle()
    expect(other.getState()).toStrictEqual(doc.getState())
    expect(Object.isFrozen(other.getState().todos[0].tags)).toBe(true)
    await doc.commit()
    const fresh = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
    })
    expect(() => fresh.getState().todos.pop()).toThrow(TypeError)

    // unless the application asks for it not to be
    const loose = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
      freezeState: false,
    })
    update(() => {
      draft(loose).todos.push(todo("b"))
    })
    expect(Object.isFrozen(loose.getState())).toBe(false)
    expect(Object.isFrozen(loose.getState().todos[1])).toBe(false)
  })
})

describe("whenDecided", () => {
  it("tells what the log decided about one tx", async () => {
    const { storeDoc } = await setup()
    const open = () =>
      loadDoc<Todos>({
        connection: storeDoc.createConnection(),
        validate: atMostTwo,
      })
    const alice = await open()
    const bob = await open()
    const add = (doc: StateSyncLogDoc<Todos>, id: string) =>
      update(() => {
        draft(doc).todos.push(todo(id))
      })!

    const first = add(alice, "a1")
    expect(first.decision).toBeNull()
    expect(first.id).toMatch(/:1$/)
    const decision = await first.whenDecided()
    expect(decision).toEqual({ kind: "accepted" })
    // the decision is what was decided, the same object every time it is read
    expect(first.decision).toBe(decision)
    expect(first.decision).toBe(first.decision)
    // asked again, or late
    expect(await first.whenDecided()).toBe(decision)
    await settle()

    // both take the last free place
    const alices = add(alice, "a2")
    const bobs = add(bob, "l1")
    expect(await alices.whenDecided()).toEqual({ kind: "accepted" })
    expect(await bobs.whenDecided()).toEqual({
      kind: "rejected",
      reason: "validation",
      message: undefined,
    })
    expect(bobs.decision).toMatchObject({ kind: "rejected", reason: "validation" })
    expect(bob.getState().todos.map((t) => t.id)).toEqual(["a1", "a2"])
  })

  it("says so when the tx is discarded, and rejects when the document stops", async () => {
    const { storeDoc } = await setup()
    const inner = storeDoc.createConnection()
    // the server stops taking what this client writes, and says so in its reads from then on
    let canEdit = true
    const refused = await loadDoc<Todos>({
      connection: {
        ...inner,
        sync: readOnlyWhile(inner.sync, () => !canEdit),
        append: () => {
          canEdit = false
          return Promise.reject(new StateSyncLogError("unauthorized"))
        },
      },
    })
    const txId = update(() => {
      draft(refused).todos.push(todo("never sent"))
    })!
    expect(await txId.whenDecided()).toEqual({ kind: "rejected", reason: "discarded" })
    expect(refused.getStatus()).toMatchObject({ readOnly: true, pendingTxs: 0 })

    const connection = flakyConnection(storeDoc)
    const doc = await loadDoc<Todos>({ connection })
    connection.setOnline(false)
    const tx = update(() => {
      draft(doc).todos.push(todo("a"))
    })!
    const pending = tx.whenDecided()
    doc.dispose()
    await expect(pending).rejects.toMatchObject({ code: "stopped" })
    // and asked afterwards: nothing will decide it here
    await expect(tx.whenDecided()).rejects.toMatchObject({ code: "stopped" })
    expect(tx.decision).toBeNull()
  })
})

describe("loader", () => {
  it("gives what loads a document, which can be subscribed to and told to load", async () => {
    const { storeDoc } = await setup()
    const states: Todos[] = []
    const loader = StateSyncLogDoc.loader<Todos>({
      connection: storeDoc.createConnection(),
    })
    expect(Object.keys(loader).sort()).toEqual([
      "dispose",
      "getStatus",
      "load",
      "subscribe",
      "subscribeFault",
      "subscribeStatus",
      "subscribeTxRejected",
    ])
    loader.subscribe((state) => states.push(state))
    expect(loader.getStatus().stopped).toBe(null)
    const doc = await loader.load()
    // what was subscribed there goes on after the load
    update(() => {
      draft(doc).todos.push(todo("a"))
    })
    expect(states.at(-1)).toBe(doc.getState())
    expect(loader.getStatus()).toBe(doc.getStatus())
  })

  it("asks nothing of the connection until it is told to load, and loads once", async () => {
    const { storeDoc } = await setup()
    const inner = storeDoc.createConnection()
    let calls = 0
    const connection: StateSyncLogConnection = {
      ...inner,
      subscribe: (listener) => {
        calls++
        return inner.subscribe(listener)
      },
      sync: (args) => {
        calls++
        return inner.sync(args)
      },
    }
    const loader = StateSyncLogDoc.loader<Todos>({ connection })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(0)
    const first = loader.load()
    expect(calls).toBeGreaterThan(0)
    // told again, it is the same load
    expect(loader.load()).toBe(first)
    const doc = await first
    expect(await loader.load()).toBe(doc)
    doc.dispose()
  })

  it("is what load does: the same document, and the same error", async () => {
    const { storeDoc } = await setup()
    const doc = await StateSyncLogDoc.load<Todos>({
      connection: storeDoc.createConnection(),
    })
    expect(doc.getState()).toEqual({ todos: [] })
    doc.dispose()

    const missing = new StateSyncLogStore().doc("missing").createConnection()
    const options = { connection: missing }
    await expect(StateSyncLogDoc.load<Todos>(options)).rejects.toMatchObject({ code: "notFound" })
    const loader = StateSyncLogDoc.loader<Todos>(options)
    await expect(loader.load()).rejects.toMatchObject({ code: "notFound" })
  })

  it("throws what is wrong with the options at once, and load rejects with it", async () => {
    const { storeDoc } = await setup()
    const options = { version: 0, connection: storeDoc.createConnection() }
    expect(() => StateSyncLogDoc.loader<Todos>(options)).toThrow(TypeError)
    await expect(StateSyncLogDoc.load<Todos>(options)).rejects.toBeInstanceOf(TypeError)
  })

  it("does not load once it is disposed of, and a load in course ends", async () => {
    const { storeDoc } = await setup()
    const options = { connection: storeDoc.createConnection() }
    const never = StateSyncLogDoc.loader<Todos>(options)
    never.dispose()
    await expect(never.load()).rejects.toMatchObject({ code: "stopped" })

    const loader = StateSyncLogDoc.loader<Todos>(options)
    const loaded = loader.load()
    loader.dispose()
    await expect(loaded).rejects.toMatchObject({ code: "stopped" })
  })
})

describe("events for whoever arrives after the load", () => {
  it("what is subscribed while loading hears the same as what is subscribed after", async () => {
    const { storeDoc } = await setup()
    const fromOption: string[] = []
    const fromSubscription: string[] = []
    const doc = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
      validate: (state) => {
        if (state.todos.some((t) => t.id === "boom")) throw new Error("bug")
      },
      whileLoading: (doc) => recordHeard(doc, fromOption),
    })
    recordHeard(doc, fromSubscription)
    const versions: (number | null)[] = []
    const old = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
    })
    old.subscribeStatus(({ stopped }) => {
      if (stopped?.reason === "versionRequired") {
        versions.push(stopped.requiredVersion)
      }
    })

    update(() => {
      draft(old).todos.push(todo("boom"))
    })
    await old.whenSynced()
    const newer = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
      version: 2,
    })
    update(() => {
      draft(newer).todos.push(todo("from the new code"))
    })
    await newer.whenSynced()
    await settle()

    expect(fromOption).toEqual(["validatorFault"])
    expect(fromSubscription).toEqual(["validatorFault"])
    expect(versions).toEqual([2])
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
  })
})

describe("the entry limit of the store", () => {
  it("is learned from the server, and remembered for opening offline", async () => {
    const { storeDoc } = await setup({ maxEntryBytes: 400 })
    const persistence = new MemoryLocalPersistence()
    const connection = flakyConnection(storeDoc)
    const doc = await loadDoc<Todos>({ connection, persistence })
    const big = { ...todo("big"), text: "x".repeat(1000) }
    const addBig = (target: StateSyncLogDoc<Todos>) => () =>
      update(() => {
        draft(target).todos.push(big)
      })

    // refused here, before it is sent: the document does not stop
    expect(addBig(doc)).toThrow(expect.objectContaining({ code: "tooLarge" }))
    expect(doc.getStatus()).toMatchObject({ stopped: null, pendingTxs: 0 })
    update(() => {
      draft(doc).todos.push(todo("small"))
    })
    await doc.whenSynced()
    await doc.whenPersisted()
    doc.dispose()

    const offline = flakyConnection(storeDoc)
    offline.setOnline(false)
    const reopened = await loadDoc<Todos>({
      connection: offline,
      persistence,
    })
    try {
      addBig(reopened)()
      expect.unreachable()
    } catch (error) {
      expect(isStateSyncLogError(error, "tooLarge")).toBe(true)
    }

    // a limit of the application, below the one of the store
    const strict = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
      maxEntryBytes: 20,
    })
    expect(() =>
      update(() => {
        draft(strict).todos.push(todo("more than twenty bytes"))
      })
    ).toThrow(expect.objectContaining({ code: "tooLarge" }))
  })
})
