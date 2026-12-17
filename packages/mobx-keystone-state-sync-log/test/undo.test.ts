import { getSnapshot, runUnprotected } from "mobx-keystone"
import {
  StateSyncLogDoc,
  type StateSyncLogOp,
  StateSyncLogStore,
  type StateSyncLogTx,
} from "state-sync-log"
import { createUndoManager } from "state-sync-log/undo"
import { describe, expect, it } from "vitest"
import type { StateSyncLogMobxKeystoneOptions } from "../src/index"
import { TodoList } from "./models"
import { openTree, settle } from "./openTree"

for (const mode of ["validateTree", "validateSnapshot"] as const) {
  describe(`undo with a tree bound with ${mode}`, () => {
    async function setup() {
      const store = new StateSyncLogStore()
      const storeDoc = await store.createDoc({
        initialState: { $modelType: "todos/TodoList", title: "t", todos: [] },
      })
      const open = () =>
        openTree<TodoList>({
          connection: storeDoc.createConnection(),
          rootType: TodoList,
          autoCommit: false,
          ...(mode === "validateTree"
            ? { validateTree: () => {} }
            : { validateSnapshot: () => {} }),
        } as StateSyncLogMobxKeystoneOptions<TodoList>)
      const alice = await open()
      const bob = await open()
      /** The ops of every tx alice emits from here on. */
      const emitted: StateSyncLogOp[][] = []
      const emit = alice.doc.emit
      ;(alice.doc as { emit: (ops: readonly StateSyncLogOp[]) => StateSyncLogTx }).emit = (ops) => {
        emitted.push([...ops])
        return emit(ops)
      }
      return { storeDoc, alice, bob, emitted }
    }

    const texts = (list: TodoList) => list.todos.map((todo) => todo.text)

    it("a rename of a model's id in a list is undone and redone, after another client inserted before it", async () => {
      const { alice, bob } = await setup()
      const undo = createUndoManager(alice.doc)
      const milk = undo.withoutUndo(() => alice.root.add("milk"))
      await settle()
      const old = milk.id
      runUnprotected(() => {
        milk.id = "renamed"
      })
      await settle()
      bob.root.addFirst("bread")
      await settle()
      expect(bob.root.todos.map((todo) => todo.id)).toContain("renamed")

      expect(undo.undo().kind).toBe("applied")
      await settle()
      expect(alice.root.todos.map(({ id, text }) => ({ id, text }))[1]).toEqual({
        id: old,
        text: "milk",
      })
      expect(bob.doc.getState()).toEqual(getSnapshot(alice.root))

      expect(undo.redo().kind).toBe("applied")
      await settle()
      expect(alice.root.todos[1].id).toBe("renamed")
      expect(bob.doc.getState()).toEqual(getSnapshot(alice.root))
    })

    it("an edit of a model in a list goes by its id, and its undo lands on it after another client inserted before it", async () => {
      const { alice, bob, emitted } = await setup()
      const undo = createUndoManager(alice.doc)
      const milk = undo.withoutUndo(() => alice.root.add("milk"))
      await settle()
      expect(undo.undoStack.length).toBe(0)

      milk.setText("oat milk")
      expect(emitted.at(-1)).toEqual([
        { kind: "set", path: ["todos", { id: milk.id }], key: "text", value: "oat milk" },
      ])
      await settle()
      bob.root.addFirst("bread")
      await settle()
      expect(texts(alice.root)).toEqual(["bread", "oat milk"])

      expect(undo.undo().kind).toBe("applied")
      await settle()
      expect(texts(alice.root)).toEqual(["bread", "milk"])
      expect(texts(bob.root)).toEqual(["bread", "milk"])
      // the same instance, changed in place
      expect(alice.root.todos[1]).toBe(milk)
    })

    it("a model added to a list goes at its end, or first, or after the one before it, and its undo takes it out by its id", async () => {
      const { alice, bob, emitted } = await setup()
      const undo = createUndoManager(alice.doc)
      // the first one, into an empty list
      const milk = alice.root.add("milk")
      expect(emitted.at(-1)).toEqual([
        {
          kind: "splice",
          path: ["todos"],
          index: 0,
          deleteCount: 0,
          inserts: [getSnapshot(milk)],
          keyField: "id",
        },
      ])
      const eggs = alice.root.add("eggs")
      expect(emitted.at(-1)).toEqual([
        {
          kind: "splice",
          path: ["todos"],
          index: "end",
          deleteCount: 0,
          inserts: [getSnapshot(eggs)],
          keyField: "id",
        },
      ])
      const jam = alice.root.insertAt(1, "jam")
      expect(emitted.at(-1)).toEqual([
        {
          kind: "splice",
          path: ["todos"],
          index: { after: { id: milk.id } },
          deleteCount: 0,
          inserts: [getSnapshot(jam)],
          keyField: "id",
        },
      ])
      await settle()
      bob.root.addFirst("bread")
      await settle()
      expect(texts(bob.root)).toEqual(["bread", "milk", "jam", "eggs"])

      expect(undo.undo().kind).toBe("applied")
      expect(undo.undo().kind).toBe("applied")
      await settle()
      expect(texts(bob.root)).toEqual(["bread", "milk"])
      expect(undo.redo().kind).toBe("applied")
      await settle()
      expect(texts(bob.root)).toEqual(["bread", "milk", "eggs"])
      expect(undo.undo().kind).toBe("applied")
      expect(undo.undo().kind).toBe("applied")
      await settle()
      expect(texts(bob.root)).toEqual(["bread"])
      expect(texts(alice.root)).toEqual(["bread"])
    })

    it("a model added at the end while another client removes the last one gets in", async () => {
      const { alice, bob, storeDoc } = await setup()
      const milk = alice.root.add("milk")
      await settle()
      // a third client, whose appends wait until it is let go
      const inner = storeDoc.createConnection()
      let release = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const carol = await openTree<TodoList>({
        connection: {
          ...inner,
          append: async (args) => {
            await gate
            return inner.append(args)
          },
        },
        rootType: TodoList,
        autoCommit: false,
        ...(mode === "validateTree" ? { validateTree: () => {} } : { validateSnapshot: () => {} }),
      } as StateSyncLogMobxKeystoneOptions<TodoList>)
      await settle()
      const undo = createUndoManager(carol.doc)
      carol.root.add("eggs")
      bob.root.remove(bob.root.todos.find((todo) => todo.id === milk.id)!)
      await settle()
      release()
      await settle()
      expect(texts(alice.root)).toEqual(["eggs"])
      expect(texts(carol.root)).toEqual(["eggs"])
      expect(undo.undo().kind).toBe("applied")
      await settle()
      expect(texts(alice.root)).toEqual([])
      carol.dispose()
    })

    it("a model taken out and put back elsewhere in one action is undone by its id", async () => {
      const { alice, bob } = await setup()
      const undo = createUndoManager(alice.doc)
      const milk = undo.withoutUndo(() => alice.root.add("milk"))
      undo.withoutUndo(() => alice.root.add("eggs"))
      undo.withoutUndo(() => alice.root.add("tea"))
      await settle()
      alice.root.moveToEnd(milk)
      await settle()
      expect(texts(bob.root)).toEqual(["eggs", "tea", "milk"])
      bob.root.addFirst("bread")
      await settle()
      undo.undo()
      await settle()
      expect(texts(bob.root)).toEqual(["bread", "milk", "eggs", "tea"])
      expect(texts(alice.root)).toEqual(["bread", "milk", "eggs", "tea"])
    })

    it("an edit undone before the log decided it goes out with its undo, and both trees end where they started", async () => {
      const { alice, bob } = await setup()
      const undo = createUndoManager(alice.doc)
      alice.root.setTitle("offline")
      undo.undo()
      expect(alice.root.title).toBe("t")
      await settle()
      expect(bob.root.title).toBe("t")
      expect(alice.doc.getStatus().pendingTxs).toBe(0)
    })

    it("what the tree adds by itself to a model another client wrote is not recorded", async () => {
      const { alice, storeDoc } = await setup()
      const undo = createUndoManager(alice.doc)
      // a client with no models writes a todo without the default value of "done"
      const raw = await StateSyncLogDoc.load<any>({ connection: storeDoc.createConnection() })
      raw.emit([
        {
          kind: "splice",
          path: ["todos"],
          index: "end",
          deleteCount: 0,
          inserts: [{ $modelType: "todos/Todo", id: "raw", text: "from raw" }],
        },
      ])
      await settle()
      expect(alice.root.todos[0].done).toBe(false)
      // the tree wrote the default back to the document, and nobody can undo that
      expect(alice.doc.getState()).toMatchObject({ todos: [{ id: "raw", done: false }] })
      expect(undo.undoStack.length).toBe(0)
      raw.dispose()
    })
  })
}
