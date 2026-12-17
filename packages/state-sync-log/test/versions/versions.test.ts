import { describe, expect, it } from "vitest"
import {
  draft,
  failValidation,
  type StateSyncLogDoc,
  StateSyncLogError,
  update,
} from "../../src/index"
import {
  appendArgs,
  createTestStore,
  flakyConnection,
  type LoadOptions,
  loadDoc,
  settle,
  storedHead,
  writerOf,
} from "../utils"

type State = { values: number[] }

async function setup(version?: number) {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { values: [] }, version })
  const open = async (options: Partial<LoadOptions<State>> = {}) => {
    const connection = flakyConnection(storeDoc)
    const required: (number | null)[] = []
    const doc = await loadDoc<State>({
      connection,
      autoCommit: false,
      whileLoading: (doc) =>
        doc.subscribeStatus(({ stopped }) => {
          if (stopped?.reason === "versionRequired") {
            required.push(stopped.requiredVersion)
          }
        }),
      ...options,
    } as LoadOptions<State>)
    return { doc, connection, required }
  }
  return { storeDoc, open }
}

const push = (doc: StateSyncLogDoc<State>, value: number) =>
  update(() => {
    draft(doc).values.push(value)
  })

// version 1 accepts anything; version 2 rejects odd numbers
const v2 = {
  version: 2,
  validate: (state: State) => {
    if (state.values.some((v) => v % 2 !== 0)) failValidation()
  },
}

describe("versions", () => {
  it("stops when the server no longer speaks to this version of the library", async () => {
    const { open, storeDoc } = await setup()
    const { doc, connection, required } = await open()
    push(doc, 1)
    await doc.whenSynced()

    const refuse = () => Promise.reject(new StateSyncLogError("versionRequired"))
    connection.append = refuse
    connection.sync = refuse
    push(doc, 2)
    await settle()

    expect(doc.getStatus()).toMatchObject({ stopped: { reason: "versionRequired" }, pendingTxs: 1 })
    expect(required).toEqual([null])
    expect(doc.getState().values).toEqual([1, 2])
    expect((await storeDoc.readCommittedState()).lastIndex).toBe(1)

    // and a document cannot be loaded at all
    await expect(loadDoc<State>({ connection })).rejects.toMatchObject({
      code: "versionRequired",
    })
  })

  it("stops old code as soon as new code opens the document, and decides with the new rules", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old, required } = await open()
    push(old, 1)
    push(old, 2)
    await old.whenSynced()
    expect(old.getState().values).toEqual([1, 2])

    const { doc: fresh } = await open(v2)
    // what is not committed yet is decided with the rules of this code
    expect(fresh.getState().values).toEqual([2])
    await settle()
    expect(required).toEqual([2])
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
    expect(() => push(old, 4)).toThrow()
    // opening wrote nothing in the log: it left a head of the new code that covers all of it
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { values: [2] },
      lastIndex: 2,
      uncommittedEntries: 0,
      version: 2,
    })
    expect((await storedHead(storeDoc))!.requiredVersion).toBe(2)

    push(fresh, 4)
    await fresh.commit()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { values: [2, 4] },
      version: 2,
    })

    // old code cannot open it any more, and is told why by the error, and by the status
    const lateRequired: (number | null)[] = []
    await expect(
      open({
        whileLoading: (doc) =>
          doc.subscribeStatus(({ stopped }) => {
            if (stopped?.reason === "versionRequired") {
              lateRequired.push(stopped.requiredVersion)
            }
          }),
      })
    ).rejects.toMatchObject({ code: "versionRequired", requiredVersion: 2 })
    expect(lateRequired).toEqual([2])

    const { doc: another } = await open(v2)
    expect(another.getState().values).toEqual([2, 4])
    expect(another.getStatus().uncommittedEntries).toBe(0)
  })

  it("requires nothing new when the document is already on its version", async () => {
    const { open, storeDoc } = await setup(2)
    const { doc, required } = await open(v2)
    await doc.whenSynced()
    expect(required).toEqual([])
    expect((await storeDoc.readCommittedState()).lastIndex).toBe(0)
    expect((await storedHead(storeDoc))!.requiredVersion).toBe(2)
  })

  it("keeps the pending txs of old code, to be sent after it reloads", async () => {
    const { open } = await setup()
    const { doc: old, connection, required } = await open()
    connection.setOnline(false)
    push(old, 6)
    const { doc: fresh } = await open(v2)
    push(fresh, 8)
    await fresh.whenSynced()
    connection.setOnline(true)
    await settle()
    expect(old.getStatus()).toMatchObject({ stopped: { reason: "versionRequired" }, pendingTxs: 1 })
    expect(required).toEqual([2])
    expect(fresh.getState().values).toEqual([8])
  })

  it("refuses the appends and commits of old code that has not heard yet", async () => {
    const { open, storeDoc } = await setup()
    // old code that misses pushes
    const inner = storeDoc.createConnection()
    const required: (number | null)[] = []
    const old = await loadDoc<State>({
      connection: { ...inner, subscribe: () => () => {} },
      autoCommit: false,
      whileLoading: (doc) =>
        doc.subscribeStatus(({ stopped }) => {
          if (stopped?.reason === "versionRequired") {
            required.push(stopped.requiredVersion)
          }
        }),
    })
    push(old, 1)
    await settle()

    const { doc: fresh } = await open(v2)
    expect(fresh.getState().values).toEqual([])
    expect(old.getStatus().stopped).toBe(null)

    push(old, 2)
    await settle()
    expect(old.getStatus()).toMatchObject({ stopped: { reason: "versionRequired" }, pendingTxs: 1 })
    expect(required).toEqual([2])
    expect((await storeDoc.readCommittedState()).lastIndex).toBe(1)

    // nor can it register a head
    await expect(
      inner.commit({
        ...(await writerOf(storeDoc, 1)),
        expectedHeadVersion: 1,
        root: "root",
        through: 1,
        keep: [],
        drop: [],
      })
    ).rejects.toMatchObject({ code: "versionRequired" })
  })

  it("does not let a reader on new code stop anybody: it reads the document as its code does", async () => {
    const { open, storeDoc } = await setup()
    const { doc: writer, required } = await open()
    push(writer, 2)
    push(writer, 4)
    await writer.whenSynced()

    // neither one the server lets only read, nor one that chose to
    const readers = [
      { connection: storeDoc.createConnection({ readOnly: true }) },
      { connection: storeDoc.createConnection(), readOnly: true },
    ]
    const early: StateSyncLogDoc<State>[] = []
    for (const reader of readers) {
      const doc = await loadDoc<State>({ ...reader, ...v2 })
      expect(doc.getState().values).toEqual([2, 4])
      early.push(doc)
    }
    await settle()
    expect(required).toEqual([])
    expect(writer.getStatus().stopped).toBe(null)
    expect(await storeDoc.readCommittedState()).toMatchObject({ lastIndex: 2, version: 1 })
    expect((await storedHead(storeDoc))!.requiredVersion).toBe(1)
    // and goes on reading it while old code writes and commits it
    push(writer, 6)
    await writer.whenSynced()
    await settle()
    for (const doc of early) {
      expect(doc.getState().values).toEqual([2, 4, 6])
    }
    await writer.commit()
    push(writer, 3)
    await writer.whenSynced()
    await settle()
    for (const doc of early) {
      // what follows the head old code committed is decided by the rules of its code
      expect(doc.getState().values).toEqual([2, 4, 6])
      expect(doc.getStatus().stopped).toBe(null)
      doc.dispose()
    }
    expect(writer.getStatus().stopped).toBe(null)
    expect((await storedHead(storeDoc))!.requiredVersion).toBe(1)

    const { doc: upgrader } = await open(v2)
    await settle()
    expect(writer.getStatus().stopped?.reason).toBe("versionRequired")
    const reader = await loadDoc<State>({ ...readers[0], ...v2 })
    expect(reader.getState().values).toEqual([2, 4, 6])
    push(upgrader, 8)
    await upgrader.whenSynced()
    await settle()
    expect(reader.getState().values).toEqual([2, 4, 6, 8])
  })

  it("holds what new code writes until the head that upgrades the document is in place", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    push(old, 2)
    await old.whenSynced()

    const connection = flakyConnection(storeDoc)
    const { commit } = connection
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    connection.commit = async (args) => {
      await held
      return commit(args)
    }
    const fresh = await loadDoc<State>({ connection, autoCommit: false, ...v2 })
    // what the document will hold is shown, and edited, at once
    expect(fresh.getState().values).toEqual([2])
    push(fresh, 4)
    await settle()
    expect(fresh.getStatus()).toMatchObject({ pendingTxs: 1, stopped: null })
    expect(await storeDoc.readCommittedState()).toMatchObject({ lastIndex: 1, version: 1 })

    release()
    await fresh.whenSynced()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { values: [2] },
      lastIndex: 2,
      uncommittedEntries: 1,
      version: 2,
    })
    expect(fresh.getState().values).toEqual([2, 4])
  })

  it("lets two clients on new code upgrade the document at once: one head, the same for both", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    push(old, 1)
    push(old, 2)
    await old.whenSynced()

    const faults: unknown[] = []
    const both = await Promise.all(
      [1, 2].map(() =>
        open({ ...v2, whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)) })
      )
    )
    await settle()
    expect(faults).toEqual([])
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { values: [2] },
      headVersion: 2,
      version: 2,
    })
    push(both[0].doc, 4)
    push(both[1].doc, 6)
    await Promise.all(both.map(({ doc }) => doc.whenSynced()))
    await settle()
    expect(both[0].doc.getState()).toEqual(both[1].doc.getState())
    expect(both[0].doc.getState().values.toSorted()).toEqual([2, 4, 6])
  })

  it("lets the server lower the version a client required and never upgraded the document to", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    // new code that never gets to commit
    const connection = flakyConnection(storeDoc)
    connection.commit = () => Promise.reject(new StateSyncLogError("unavailable"))
    const mistaken = await loadDoc<State>({
      connection,
      autoCommit: false,
      version: 3,
    })
    await settle()
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
    expect(await storedHead(storeDoc)).toMatchObject({ requiredVersion: 3, version: 1 })
    // nobody writes to it meanwhile
    const { doc: late } = await open().then(
      () => ({ doc: null }),
      (error: unknown) => ({ doc: error })
    )
    expect(late).toMatchObject({ code: "versionRequired", requiredVersion: 3 })

    // while the newer client is there, its version goes on being the one required
    await storeDoc.setRequiredVersion(1)
    await settle()
    expect((await storedHead(storeDoc))!.requiredVersion).toBe(3)

    mistaken.dispose()
    await storeDoc.setRequiredVersion(1)
    const { doc: again } = await open()
    push(again, 1)
    await again.whenSynced()
    expect(again.getStatus().stopped).toBe(null)
    expect((await storeDoc.readCommittedState()).lastIndex).toBe(1)
  })

  it("does not let the server lower the version below the one the document was upgraded to", async () => {
    const { open, storeDoc } = await setup()
    const { doc } = await open(v2)
    await doc.whenSynced()
    await settle()
    expect(await storedHead(storeDoc)).toMatchObject({ requiredVersion: 2, version: 2 })
    await expect(storeDoc.setRequiredVersion(1)).rejects.toMatchObject({ code: "invalidValue" })
    expect((await storedHead(storeDoc))!.requiredVersion).toBe(2)
    // raising it leaves the document for a client of that version to upgrade
    await storeDoc.setRequiredVersion(3)
    await settle()
    expect(doc.getStatus().stopped?.reason).toBe("versionRequired")
  })

  it("tells the server its version again after each reconnection", async () => {
    const { storeDoc } = await setup()
    const connection = flakyConnection(storeDoc)
    const declared: number[] = []
    const { sync } = connection
    connection.sync = (args) => {
      declared.push(args.version)
      return sync(args)
    }
    const doc = await loadDoc<State>({
      connection,
      autoCommit: false,
      ...v2,
    })
    expect(declared).toEqual([2])
    // the head that upgrades the document to 2 is in: no read starts again for it
    await expect.poll(async () => (await storedHead(storeDoc))?.version).toBe(2)
    await settle()
    const before = declared.length
    connection.setOnline(false)
    connection.setOnline(true)
    await doc.whenSynced()
    expect(declared.slice(before)).toEqual([2])
  })

  it("stops, and does not skip, at an entry written in a newer format", async () => {
    const { open, storeDoc } = await setup()
    const { doc, required } = await open()
    push(doc, 1)
    await doc.whenSynced()
    await storeDoc
      .createConnection()
      .append(await appendArgs(storeDoc, [new Uint8Array([200, 1, 2, 3])]))
    await settle()
    expect(required).toEqual([null])
    expect(doc.getStatus()).toMatchObject({
      stopped: { reason: "versionRequired" },
      uncommittedEntries: 1,
    })
  })

  it("treats garbage and unknown records as no-ops", async () => {
    const { open, storeDoc } = await setup()
    const { doc } = await open()
    const raw = storeDoc.createConnection()
    await raw.append(
      await appendArgs(storeDoc, [
        new Uint8Array([0]),
        new TextEncoder().encode("\u0001{}"),
        new Uint8Array([1]),
      ])
    )
    push(doc, 1)
    await doc.whenSynced()
    expect(doc.getStatus()).toMatchObject({ stopped: null, uncommittedEntries: 4 })
    const { doc: other } = await open()
    expect(other.getState()).toStrictEqual(doc.getState())
  })
})
