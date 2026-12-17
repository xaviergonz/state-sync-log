import { describe, expect, it } from "vitest"
import { decodeEntry } from "../../src/encoding/codec"
import {
  applyOps,
  createOps,
  draft,
  replace,
  StateSyncLogDoc,
  type StateSyncLogJSONValue,
  type StateSyncLogOp,
  update,
} from "../../src/index"
import { appendArgs, createTestStore, rawEntry, settle } from "../utils"

// "__proto__" is not a valid key in the value domain: nothing may write it, and an op that
// carries it is refused.

const KEY = "__proto__"

/** `{ "__proto__": 1, "a": 2 }` with the key as an own property, as JSON.parse gives it. */
const withKey = () => JSON.parse('{"__proto__":1,"a":2}') as Record<string, number>

const invalidValue = expect.objectContaining({ code: "invalidValue" })
const opError = expect.objectContaining({ code: "opError" })

type State = {
  x?: StateSyncLogJSONValue
  byName: Record<string, StateSyncLogJSONValue>
  list: StateSyncLogJSONValue[]
}

const base = (): State => ({ byName: {}, list: [] })

async function open() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: base() })
  const load = () =>
    StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
  return { store, storeDoc, load, doc: await load() }
}

describe("a key named __proto__", () => {
  it("is the own key the tests mean", () => {
    expect(Object.keys(withKey())).toEqual(["__proto__", "a"])
  })

  describe("emit", () => {
    const refused: [string, StateSyncLogOp[]][] = [
      ["a value with the key", [{ kind: "set", path: [], key: "x", value: withKey() }]],
      [
        "a value with the key nested in it",
        [{ kind: "set", path: [], key: "x", value: { a: [{ b: withKey() }] } }],
      ],
      ["the key of a set", [{ kind: "set", path: ["byName"], key: "__proto__", value: 1 }]],
      ["the key of a delete", [{ kind: "delete", path: ["byName"], key: "__proto__" }]],
      [
        "a path through the key",
        [{ kind: "set", path: ["byName", "__proto__"], key: "a", value: 1 }],
      ],
      [
        "an insert with the key",
        [{ kind: "splice", path: ["list"], index: 0, deleteCount: 0, inserts: [withKey()] }],
      ],
      ["a set member with the key", [{ kind: "addToSet", path: ["list"], value: withKey() }]],
      ["an expectation with the key", [{ kind: "expect", path: ["x"], value: withKey() }]],
      [
        "the key as the item key field of a splice",
        [
          {
            kind: "splice",
            path: ["list"],
            index: 0,
            deleteCount: 0,
            inserts: [{ id: 1 }],
            keyField: "__proto__",
          },
        ],
      ],
    ]

    it.each(refused)("throws for %s", async (_name, ops) => {
      const { doc } = await open()
      expect(() => doc.emit(ops)).toThrow(invalidValue)
      expect(doc.getState()).toEqual(base())
      expect(doc.getStatus()).toMatchObject({ stopped: null, pendingTxs: 0 })
    })
  })

  describe("recipes", () => {
    const refused: [string, (draft: State) => void][] = [
      [
        "assigning the key",
        (draft) => {
          draft.byName[KEY] = 1
        },
      ],
      [
        "assigning an object to the key",
        (draft) => {
          draft.byName[KEY] = { polluted: true }
        },
      ],
      [
        "deleting the key",
        (draft) => {
          delete draft.byName[KEY]
        },
      ],
      [
        "assigning a value with the key",
        (draft) => {
          draft.x = withKey()
        },
      ],
      [
        "assigning a value with the key nested in it",
        (draft) => {
          draft.x = { a: [{ b: withKey() }] }
        },
      ],
      [
        "pushing a value with the key",
        (draft) => {
          draft.list.push(withKey())
        },
      ],
      [
        "replace() with a value that has the key",
        (draft) => {
          replace(draft.byName, { inner: withKey() })
        },
      ],
      [
        "replace() with the key at the top",
        (draft) => {
          replace(draft.byName, withKey())
        },
      ],
    ]

    it.each(refused)("createOps throws for %s", (_name, recipe) => {
      expect(() => createOps(base(), recipe)).toThrow(invalidValue)
    })

    it.each(refused)("update throws for %s", async (_name, recipe) => {
      const { doc } = await open()
      expect(() => update(() => recipe(draft(doc)))).toThrow(invalidValue)
      expect(doc.getState()).toEqual(base())
      expect(doc.getStatus()).toMatchObject({ stopped: null, pendingTxs: 0 })
    })

    it("pollutes nothing", () => {
      expect(() =>
        createOps(base(), (draft) => {
          draft.byName[KEY] = { polluted: true }
        })
      ).toThrow(invalidValue)
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
    })
  })

  it("createDoc refuses an initial state that has it", async () => {
    const { store } = createTestStore()
    await expect(store.createDoc({ initialState: withKey() })).rejects.toMatchObject({
      code: "invalidValue",
    })
    await expect(
      store.createDoc({ initialState: { a: [{ b: withKey() }] } })
    ).rejects.toMatchObject({ code: "invalidValue" })
  })

  describe("applyOps", () => {
    const refused: [string, StateSyncLogOp[]][] = [
      ["the key of a set", [{ kind: "set", path: ["byName"], key: "__proto__", value: 1 }]],
      ["the key of a delete", [{ kind: "delete", path: ["byName"], key: "__proto__" }]],
      [
        "a path through the key",
        [{ kind: "set", path: ["byName", "__proto__"], key: "a", value: 1 }],
      ],
      ["a value with the key", [{ kind: "set", path: [], key: "x", value: withKey() }]],
      [
        "a value with the key nested in it",
        [{ kind: "set", path: [], key: "x", value: [{ b: withKey() }] }],
      ],
      [
        "an insert with the key",
        [{ kind: "splice", path: ["list"], index: 0, deleteCount: 0, inserts: [withKey()] }],
      ],
      ["a set member with the key", [{ kind: "addToSet", path: ["list"], value: withKey() }]],
      [
        "a removed set member with the key",
        [{ kind: "deleteFromSet", path: ["list"], value: withKey() }],
      ],
      ["an expectation with the key", [{ kind: "expect", path: ["byName"], value: withKey() }]],
    ]

    it.each(refused)("refuses %s", (_name, ops) => {
      expect(() => applyOps(base(), ops)).toThrow(opError)
    })
  })

  it.each([
    ["as the key of a set", '{"kind":"set","path":[],"key":"__proto__","value":1}'],
    ["in a value", '{"kind":"set","path":[],"key":"x","value":{"a":[{"__proto__":1}]}}'],
    ["in a path", '{"kind":"set","path":["byName","__proto__"],"key":"a","value":1}'],
    ["as the key of a delete", '{"kind":"delete","path":["byName"],"key":"__proto__"}'],
  ])("an entry of the log that carries it %s is refused by every client alike", async (_name, op) => {
    const { storeDoc, load, doc: replayed } = await open()
    const entry = rawEntry([{ kind: "set", path: [], key: "x", value: 7 }, JSON.parse(op)])
    // it reaches replay: the entry is a tx of two ops
    expect(decodeEntry({ client: "x", seq: 1, bytes: entry })).toMatchObject({
      ops: [{ kind: "set" }, { kind: JSON.parse(op).kind }],
    })
    // the tx has an op that is fine too: it must be refused whole
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [entry]))
    await settle()
    expect(replayed.getSyncedState()).toEqual(base())
    expect(Object.keys(replayed.getSyncedState())).toEqual(["byName", "list"])
    await replayed.commit()

    // the same document, read from the head by a client that was not there
    const loaded = await load()
    expect(loaded.getSyncedState()).toEqual(base())

    // and from there on the two decide the same txs the same way
    loaded.emit([
      { kind: "expect", path: ["byName"], value: {} },
      { kind: "set", path: [], key: "x", value: true },
    ])
    await settle()
    expect(loaded.getSyncedState()).toEqual({ ...base(), x: true })
    expect(replayed.getSyncedState()).toEqual(loaded.getSyncedState())
  })
})
