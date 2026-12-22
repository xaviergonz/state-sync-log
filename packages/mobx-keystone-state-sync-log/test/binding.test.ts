import { autorun } from "mobx"
import { getSnapshot, runUnprotected } from "mobx-keystone"
import {
  check,
  draft,
  editText,
  failValidation,
  StateSyncLogDoc,
  type StateSyncLogJSONValue,
  StateSyncLogStore,
  sortList,
  update,
} from "state-sync-log"
import { describe, expect, it } from "vitest"
import { type StateSyncLogMobxKeystoneOptions, stateSyncLogMobxKeystoneLoader } from "../src/index"
import { Todo, TodoList } from "./models"
import { openTree, settle } from "./openTree"

const treeRules = (list: TodoList) => {
  if (list.todos.length > 3) failValidation("at most 3 todos")
  if (list.todos.some((todo) => todo.text.length === 0)) failValidation("a todo needs a text")
}
const jsonRules = (state: any) => {
  if (state.todos.length > 3) failValidation("at most 3 todos")
  if (state.todos.some((todo: any) => todo.text.length === 0)) failValidation("a todo needs a text")
}

for (const mode of ["validateTree", "validateSnapshot"] as const) {
  describe(`binding with ${mode}`, () => {
    async function setup() {
      const store = new StateSyncLogStore()
      // whoever creates the document does not need mobx-keystone: it is the snapshot of a list
      const storeDoc = await store.createDoc({
        initialState: { $modelType: "todos/TodoList", todos: [] },
      })
      const rejected: unknown[] = []
      const open = (extra: Partial<StateSyncLogMobxKeystoneOptions<TodoList>> = {}) =>
        openTree<TodoList>({
          connection: storeDoc.createConnection(),
          rootType: TodoList,
          autoCommit: false,
          onLocalChangeRejected: (error) => rejected.push(error),
          ...(mode === "validateTree"
            ? { validateTree: treeRules }
            : { validateSnapshot: jsonRules }),
          ...extra,
        } as StateSyncLogMobxKeystoneOptions<TodoList>)
      return { storeDoc, open, rejected }
    }

    it("one root action is one tx, and the other side keeps its instances", async () => {
      const { open, storeDoc } = await setup()
      const alice = await open()
      const bob = await open()
      const seen: number[] = []
      const stop = autorun(() => seen.push(bob.root.pending))

      const bread = alice.root.add("buy bread")
      await alice.doc.whenSynced()
      expect(bob.root.todos.map((todo) => todo.text)).toEqual(["buy bread"])
      const bobBread = bob.root.todos[0]

      bobBread.toggle()
      await bob.doc.whenSynced()
      expect(bread.done).toBe(true)
      expect(alice.root.todos[0]).toBe(bread)

      alice.root.addMany(["a", "b"])
      await alice.doc.whenSynced()
      expect(bob.root.todos[0]).toBe(bobBread)
      expect(seen).toEqual([0, 1, 0, 2]) // one reaction per batch

      // the load wrote the default title back, once; then 3 txs
      expect((await storeDoc.readCommittedState()).lastIndex).toBe(4)
      expect(alice.doc.getState()).toEqual(getSnapshot(alice.root))
      expect(bob.doc.getState()).toEqual(alice.doc.getState())
      stop()
    })

    it("a change of a todo's id, with an edit of it in the same action, reaches the other side", async () => {
      const { open, rejected } = await setup()
      const alice = await open()
      const bob = await open()
      const todo = alice.root.add("buy bread")
      await alice.doc.whenSynced()
      runUnprotected(() => {
        todo.id = "renamed"
        todo.text = "buy milk"
      })
      await alice.doc.whenSynced()
      await settle()

      expect(rejected).toEqual([])
      expect(alice.root.todos.map(({ id, text }) => ({ id, text }))).toEqual([
        { id: "renamed", text: "buy milk" },
      ])
      expect(bob.doc.getState()).toEqual(getSnapshot(alice.root))
    })

    it("puts the tree back when the document refuses a local change", async () => {
      const { open, rejected } = await setup()
      const alice = await open()
      alice.root.add("")
      expect(alice.root.todos.length).toBe(0)
      expect(rejected).toEqual([expect.objectContaining({ code: "validation" })])

      const reader = await open({ readOnly: true })
      reader.root.add("mine")
      expect(reader.root.todos.length).toBe(0)
      expect(rejected[1]).toMatchObject({ code: "readOnly" })
    })

    it("keeps the instances of pending txs through what arrives meanwhile", async () => {
      const { open, storeDoc } = await setup()
      const alice = await open()
      const bob = await open()
      await settle()

      // bob is cut off: pushes do not reach him and what he sends waits
      const offline = storeDoc.createConnection()
      const bobOffline = await open({
        connection: {
          ...offline,
          subscribe: () => () => {},
          append: () => new Promise(() => {}),
        },
      })
      const mine = bobOffline.root.add("mine, pending")
      alice.root.add("from alice")
      await alice.doc.whenSynced()
      bobOffline.doc.resync()
      await settle()

      // alice's tx went under his pending one (an insert at index 0), and his todo is the same object
      expect(bobOffline.root.todos.map((todo) => todo.text)).toEqual([
        "mine, pending",
        "from alice",
      ])
      expect(bobOffline.root.todos[0]).toBe(mine)
      expect(bob.root.todos.length).toBe(1)
    })

    it("keeps the instances of a list that another client sorts or reverses", async () => {
      const { open } = await setup()
      const alice = await open()
      const bob = await open()
      alice.root.addMany(["b", "c", "a"])
      await alice.doc.whenSynced()
      await settle()
      const [b, c, a] = bob.root.todos

      update(() => {
        sortList(draft(alice.doc).todos as { text: string }[], { by: (todo) => todo.text })
      })
      await alice.doc.whenSynced()
      await settle()
      expect(bob.root.todos.map((todo) => todo.text)).toEqual(["a", "b", "c"])
      expect(bob.root.todos[0]).toBe(a)
      expect(bob.root.todos[1]).toBe(b)
      expect(bob.root.todos[2]).toBe(c)

      update(() => {
        ;(draft(alice.doc).todos as StateSyncLogJSONValue[]).reverse()
      })
      await alice.doc.whenSynced()
      await settle()
      expect(bob.root.todos.map((todo) => todo.text)).toEqual(["c", "b", "a"])
      expect(bob.root.todos[0]).toBe(c)
      expect(bob.root.todos[2]).toBe(a)
    })

    it("follows txs emitted on the document directly", async () => {
      const { open } = await setup()
      const alice = await open()
      const todo = getSnapshot(new Todo({ text: "raw" }))
      update(() => {
        ;(draft(alice.doc).todos as StateSyncLogJSONValue[]).push(todo as StateSyncLogJSONValue)
      })
      expect(alice.root.todos.map((item) => item.text)).toEqual(["raw"])
      alice.root.todos[0].setText("edited")
      await alice.doc.whenSynced()
      expect((alice.doc.getState().todos as any[])[0].text).toBe("edited")
    })

    it("sees a text edited on the document as a new text of the same instance", async () => {
      const { open } = await setup()
      const alice = await open()
      const bob = await open()
      alice.root.add("buy bread")
      await alice.doc.whenSynced()
      await settle()
      const bread = bob.root.todos[0]
      const texts: string[] = []
      const stop = autorun(() => texts.push(bread.text))

      update(() => {
        editText(() => (draft(alice.doc).todos as { text: string }[])[0].text).splice(
          4,
          0,
          "brown "
        )
      })
      expect(alice.root.todos[0].text).toBe("buy brown bread")
      await alice.doc.whenSynced()
      await settle()
      expect(bob.root.todos[0]).toBe(bread)
      expect(texts).toEqual(["buy bread", "buy brown bread"])

      // both edit the text they see: the one the log orders second was made on another text,
      // and goes back
      update(() => {
        editText(() => (draft(alice.doc).todos as { text: string }[])[0].text).set("buy rye bread")
      })
      update(() => {
        editText(() => (draft(bob.doc).todos as { text: string }[])[0].text).set("buy bread rolls")
      })
      await alice.doc.whenSynced()
      await bob.doc.whenSynced()
      await settle()
      // whichever the log ordered first stays, on both
      expect(["buy rye bread", "buy bread rolls"]).toContain(bread.text)
      expect(alice.root.todos[0].text).toBe(bread.text)
      expect(bob.root.todos[0]).toBe(bread)
      expect(bob.doc.getState()).toEqual(getSnapshot(bob.root))
      stop()
    })

    it("rejects the same txs as a client without the tree would", async () => {
      const { open, storeDoc } = await setup()
      const alice = await open()
      const bob = await open()
      // two clients that fill the list at the same time, each within the rules on its own
      const cut = { ...storeDoc.createConnection(), subscribe: () => () => {} }
      const other = await open({ connection: cut })
      alice.root.addMany(["1", "2"])
      other.root.addMany(["3", "4"])
      await alice.doc.whenSynced()
      other.doc.resync()
      await settle()

      for (const client of [alice, bob, other]) {
        expect(client.root.todos.map((todo) => todo.text)).toEqual(["1", "2"])
        expect(client.doc.getState()).toEqual(getSnapshot(client.root))
      }
    })
  })
}

describe("binding with validateTree", () => {
  it("rejects a tx that does not fit the types of the models", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({
      initialState: { $modelType: "todos/TodoList", title: "t", todos: [] },
    })
    const alice = await openTree({
      connection: storeDoc.createConnection(),
      rootType: TodoList,
      validateTree: () => {},
    })
    // a client with no models and no rules of its own writes something the models cannot hold
    const raw = await StateSyncLogDoc.load<any>({
      connection: storeDoc.createConnection(),
    })
    raw.emit([{ kind: "set", path: [], key: "title", value: 42 }])
    raw.emit([{ kind: "set", path: [], key: "title", value: "fine" }])
    await settle()
    expect(alice.root.title).toBe("fine")
    expect(alice.doc.getSyncedState().title).toBe("fine")
  })
})

describe("stateSyncLogMobxKeystoneLoader", () => {
  const setup = async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({
      initialState: { $modelType: "todos/TodoList", title: "t", todos: [] },
    })
    const loader = stateSyncLogMobxKeystoneLoader({
      connection: storeDoc.createConnection(),
      rootType: TodoList,
    })
    return { storeDoc, loader }
  }

  it("is heard while it loads, and gives the same binding when asked again", async () => {
    const { loader } = await setup()
    const heard: string[] = []
    loader.subscribeStatus((status) => heard.push(status.connection))
    const first = loader.load()
    expect(loader.load()).toBe(first)
    const { root, doc } = await first
    expect(root.title).toBe("t")
    expect(heard).toContain("live")
    expect(loader.getStatus()).toBe(doc.getStatus())
    loader.dispose()
  })

  it("gives the status as something MobX observes, while it loads and after", async () => {
    const { loader } = await setup()
    const seen: string[] = []
    const stop = autorun(() => seen.push(loader.status.connection))
    const binding = await loader.load()
    expect(seen[0]).not.toBe("live")
    expect(seen[seen.length - 1]).toBe("live")
    expect(binding.status).toBe(binding.doc.getStatus())

    const pending: number[] = []
    const stopPending = autorun(() => pending.push(binding.status.pendingTxs))
    binding.root.add("buy bread")
    await settle()
    expect(pending).toEqual([0, 1, 0])
    stop()
    stopPending()
    loader.dispose()
  })

  it("disposed of while loading, rejects with stopped", async () => {
    const { loader } = await setup()
    const loading = loader.load()
    loader.dispose()
    await expect(loading).rejects.toMatchObject({ code: "stopped" })
  })

  it("disposed of once loaded, stops following and disposes of the document", async () => {
    const { storeDoc, loader } = await setup()
    const { root, doc } = await loader.load()
    loader.dispose()
    expect(
      check(() => {
        draft(doc).title = "x"
      })?.code
    ).toBe("stopped")
    // what the others write no longer reaches the tree
    const other = await StateSyncLogDoc.load<any>({ connection: storeDoc.createConnection() })
    update(() => {
      draft(other).title = "changed"
    })
    await other.whenSynced()
    await settle()
    expect(root.title).toBe("t")
    // and an edit of the tree is not sent
    root.add("mine")
    await settle()
    expect(other.getState().todos).toEqual([])
    other.dispose()
  })
})
