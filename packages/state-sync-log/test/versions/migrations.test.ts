import { describe, expect, it } from "vitest"
import {
  applyOps,
  draft,
  failValidation,
  type StateSyncLogApplyTx,
  type StateSyncLogDiscardInfo,
  StateSyncLogDoc,
  type StateSyncLogDocOptions,
  type StateSyncLogSchema,
  update,
} from "../../src/index"
import {
  appendArgs,
  createTestStore,
  flakyConnection,
  handTx,
  type LoadOptions,
  loadDoc,
  MemoryLocalPersistence,
  settle,
  storedHead,
} from "../utils"

// version 1: a list of names. Version 2: a list of items. Version 3: the list is called `items`
type V1 = { tags: string[] }
type V2 = { tags: { name: string }[] }
type V3 = { items: { name: string }[] }

const v2: Partial<LoadOptions<V2>> = {
  version: 2,
  migrations: {
    2: (draft) => {
      draft.tags = draft.tags.map((name: string) => ({ name }))
    },
  },
  validate: (state) => {
    if (state.tags.some((tag) => tag.name === "")) failValidation("empty name")
  },
}

const v3: Partial<LoadOptions<V3>> = {
  // the rules of version 2 are gone: only the ones of the code that runs are there
  version: 3,
  migrations: {
    2: v2.migrations![2],
    3: (draft) => {
      draft.items = draft.tags
      delete draft.tags
    },
  },
}

async function setup(initialState: object = { tags: [] }, version?: number) {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState, version })
  const persistence = new MemoryLocalPersistence()
  const open = async <State extends object = V1>(
    options: Partial<LoadOptions<State>> = {},
    online = true
  ) => {
    const connection = flakyConnection(storeDoc)
    connection.setOnline(online)
    const doc = await loadDoc<State>({
      connection,
      autoCommit: false,
      ...options,
    } as StateSyncLogDocOptions<State>)
    return { doc, connection }
  }
  return { storeDoc, persistence, open }
}

const tag = (doc: StateSyncLogDoc<V1>, name: string) =>
  update(() => {
    draft(doc).tags.push(name)
  })

const item = (doc: StateSyncLogDoc<V2>, name: string) =>
  update(() => {
    draft(doc).tags.push({ name })
  })

/** What old code wrote before it heard of the new version: a connection that says nothing of its own. */
const oldTx = (seq: number, name: string) =>
  handTx({
    client: "old",
    seq,
    ops: [{ kind: "splice", path: ["tags"], index: seq - 1, deleteCount: 0, inserts: [name] }],
    ver: 1,
  })

describe("migrations", () => {
  it("reads the state as new code sees it without stopping the clients on old code", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    tag(old, "a")
    tag(old, "")
    await old.whenSynced()

    // the server hands out bytes, and whoever has the code of the application reads them
    const read = async () =>
      // synchronous once it has the bytes
      StateSyncLogDoc.readState<V2>({
        snapshot: await storeDoc.readSnapshot(),
        ...(v2 as StateSyncLogSchema<V2>),
      })
    // migrated, and decided with the rules of version 2
    expect(await read()).toEqual({ tags: [{ name: "a" }] })
    await settle()
    expect(old.getStatus().stopped).toBe(null)
    expect(await storeDoc.readCommittedState()).toMatchObject({ lastIndex: 2, version: 1 })
    expect((await storedHead(storeDoc))!.requiredVersion).toBe(1)

    // old code goes on, and the next read has what it wrote
    tag(old, "b")
    await old.whenSynced()
    expect(await read()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })

    // a document that has moved on cannot be read by old code
    await open(v2)
    const snapshot = await storeDoc.readSnapshot()
    expect(() => StateSyncLogDoc.readState<V1>({ snapshot })).toThrow(
      expect.objectContaining({ code: "versionRequired" })
    )
    expect(() => StateSyncLogDoc.readState<V1>({ snapshot: new Uint8Array([1, 2, 3]) })).toThrow(
      expect.objectContaining({ code: "invalidValue" })
    )
    // a migration that throws is what the caller gets
    const boom = new Error("boom")
    expect(() =>
      StateSyncLogDoc.readState({
        snapshot,
        version: 3,
        migrations: {
          2: v2.migrations![2],
          3: () => {
            throw boom
          },
        },
      })
    ).toThrow(boom)
  })

  it("shows the state migrated to new code, and stops old code", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    tag(old, "a")
    tag(old, "")
    await old.whenSynced()

    const { doc: fresh } = await open<V2>(v2)
    // each old edit is decided on what it leaves once migrated
    expect(fresh.getState()).toEqual({ tags: [{ name: "a" }] })
    expect(fresh.getSyncedState()).toEqual({ tags: [{ name: "a" }] })
    await settle()
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
    expect(old.getState()).toEqual({ tags: ["a", ""] })
    // nothing was written in the log: a head of the new code covers all of it
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }] },
      version: 2,
      lastIndex: 2,
      uncommittedEntries: 0,
    })
  })

  it("commits the document migrated as soon as new code that may write opens it", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    tag(old, "a")
    tag(old, "")
    await old.whenSynced()

    // one that only reads leaves it as it is, and shows it migrated
    const { doc: early } = await open<V2>({ ...v2, readOnly: true })
    expect(early.getState()).toEqual({ tags: [{ name: "a" }] })
    early.dispose()
    await settle()
    expect((await storeDoc.readCommittedState()).version).toBe(1)
    expect(old.getStatus().stopped).toBe(null)

    // whatever it commits by itself
    const { doc: committer } = await open<V2>(v2)
    expect(committer.getState()).toEqual({ tags: [{ name: "a" }] })
    await settle()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }] },
      version: 2,
      uncommittedEntries: 0,
    })
    const { doc: fresh } = await open<V2>(v2)
    const { doc: reader } = await open<V2>({ ...v2, readOnly: true })
    item(committer, "b")
    await committer.whenSynced()
    await settle()
    for (const doc of [fresh, reader, committer]) {
      expect(doc.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
      expect(doc.getStatus().stopped).toBe(null)
    }

    // from the head, nothing is left to migrate
    const { doc: late } = await open(v2)
    expect(late.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
    item(late, "c")
    await late.whenSynced()
    await settle()
    expect(fresh.getState().tags).toHaveLength(3)
  })

  it("commits the migration of a document with nothing new in its log", async () => {
    const { open, storeDoc } = await setup({ tags: ["a"] })
    const { doc } = await open<V2>({ ...v2, autoCommit: {} })
    await settle()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }] },
      version: 2,
      lastIndex: 0,
      uncommittedEntries: 0,
    })
    item(doc, "b")
    await doc.whenSynced()
    expect(doc.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
    // and by hand
    const other = await setup({ tags: ["a"] })
    const { doc: manual } = await other.open<V2>(v2)
    await manual.commit()
    expect((await other.storeDoc.readCommittedState()).version).toBe(2)
  })

  it("leaves a log of one shape: what new code writes comes after the head that migrates it", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    tag(old, "a")
    tag(old, "")
    await old.whenSynced()
    const { doc: fresh } = await open(v2)
    item(fresh, "b")
    await fresh.whenSynced()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }] },
      version: 2,
      lastIndex: 3,
      uncommittedEntries: 1,
    })

    const { doc: late } = await open(v2)
    expect(late.getState()).toEqual(fresh.getState())
    expect(late.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
  })

  it("takes no edit from old code once new code has opened the document", async () => {
    const { storeDoc } = await setup()
    const raw = storeDoc.createConnection()
    await raw.append(await appendArgs(storeDoc, [oldTx(1, "a")]))
    // new code that has not committed yet: the log is closed meanwhile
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
    const fresh = await loadDoc<V2>({ ...v2, connection, autoCommit: false } as LoadOptions<V2>)
    await expect(raw.append(await appendArgs(storeDoc, [oldTx(2, "b")], 1))).rejects.toMatchObject({
      code: "versionRequired",
      requiredVersion: 2,
    })
    // not even from new code
    await expect(raw.append(await appendArgs(storeDoc, [oldTx(2, "b")], 2))).rejects.toMatchObject({
      code: "unavailable",
    })
    release()
    await fresh.whenSynced()
    await settle()
    await expect(raw.append(await appendArgs(storeDoc, [oldTx(2, "b")], 1))).rejects.toMatchObject({
      code: "versionRequired",
      requiredVersion: 2,
    })
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }] },
      version: 2,
      lastIndex: 1,
    })
  })

  it("migrates what old code wrote while the server had lowered the version again", async () => {
    const { open, storeDoc } = await setup()
    const raw = storeDoc.createConnection()
    await raw.append(await appendArgs(storeDoc, [oldTx(1, "a")]))
    // new code whose first commit finds the version lowered, and old code writing again
    const connection = flakyConnection(storeDoc)
    const { commit } = connection
    let lowered = false
    const late = await appendArgs(storeDoc, [oldTx(2, "b")], 1)
    connection.commit = async (args) => {
      if (!lowered) {
        lowered = true
        // both before new code hears of it, and says its version again
        const lowering = storeDoc.setRequiredVersion(1)
        const appending = raw.append(late)
        await Promise.all([lowering, appending])
      }
      return commit(args)
    }
    const fresh = await loadDoc<V2>({ ...v2, connection, autoCommit: false } as LoadOptions<V2>)
    expect(fresh.getState()).toEqual({ tags: [{ name: "a" }] })
    // it says its version again, reads what it had not, and commits all of it
    await settle()
    await fresh.whenSynced()
    expect(fresh.getStatus().stopped).toBe(null)
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }, { name: "b" }] },
      version: 2,
      lastIndex: 2,
      uncommittedEntries: 0,
    })
    expect(fresh.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
    const { doc: other } = await open<V2>(v2)
    expect(other.getState()).toEqual(fresh.getState())
  })

  it("lets two clients on new code migrate the document at once: one head, the same for both", async () => {
    const { open, storeDoc } = await setup()
    const raw = storeDoc.createConnection()
    await raw.append(await appendArgs(storeDoc, [oldTx(1, "a"), oldTx(2, ""), oldTx(3, "b")]))
    const faults: unknown[] = []
    const both = await Promise.all(
      [1, 2].map(() =>
        open<V2>({
          ...v2,
          whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)),
        })
      )
    )
    await settle()
    expect(faults).toEqual([])
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }, { name: "b" }] },
      headVersion: 2,
      version: 2,
    })
    item(both[0].doc, "c")
    item(both[1].doc, "d")
    await Promise.all(both.map(({ doc }) => doc.whenSynced()))
    await settle()
    expect(both[0].doc.getState()).toEqual(both[1].doc.getState())
    expect(both[0].doc.getState().tags).toHaveLength(4)
  })

  it("takes the head that migrated the document from a later head than its own without a fault", async () => {
    const { open, persistence, storeDoc } = await setup()
    const raw = storeDoc.createConnection()
    await raw.append(await appendArgs(storeDoc, [oldTx(1, "a"), oldTx(2, "")]))
    // old code keeps the log on its disk, after the head the document was created with
    const { doc: before } = await open({ persistence })
    await before.whenPersisted()
    before.dispose()
    // old code commits it: the empty name is in that head
    const { doc: old } = await open()
    await old.commit()
    old.dispose()
    // new code migrates that head
    const { doc: committer } = await open<V2>(v2)
    await settle()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { tags: [{ name: "a" }, { name: "" }] },
      version: 2,
    })
    committer.dispose()

    // new code on the disk of old code decides the log after the older head by its rules, which
    // take the empty name out: the head another client migrated from a later one is not its own
    const faults: unknown[] = []
    const { doc } = await open<V2>({
      ...v2,
      persistence,
      whileLoading: (loader) => loader.subscribeFault((fault) => faults.push(fault)),
    })
    await doc.whenSynced()
    await settle()
    expect(faults).toEqual([])
    expect(doc.getState()).toEqual({ tags: [{ name: "a" }, { name: "" }] })
    expect(doc.getStatus().stopped).toBe(null)
  })

  it("agrees with everybody when edits of both shapes land while it commits the migration", async () => {
    const { open, storeDoc } = await setup()
    const raw = storeDoc.createConnection()
    await raw.append(await appendArgs(storeDoc, [oldTx(1, "a")]))
    const { doc: fresh, connection } = await open<V2>(v2)
    const { doc: other } = await open<V2>(v2)
    const { commit } = connection
    connection.commit = async (args) => {
      // one more edit of the shape before, and then the first one of the new shape
      await raw.append(await appendArgs(storeDoc, [oldTx(2, "b")]))
      await settle()
      item(other, "c")
      await other.whenSynced()
      await settle()
      return commit(args)
    }
    await fresh.commit()
    await settle()

    const { doc: late } = await open<V2>(v2)
    expect((await storeDoc.readCommittedState()).version).toBe(2)
    expect(fresh.getSyncedState()).toEqual(late.getState())
    expect(other.getSyncedState()).toEqual(late.getState())
  })

  it("drops the outbox an earlier session left in the shape before, after telling and without sending it", async () => {
    const { open, persistence, storeDoc } = await setup()
    const { doc: old, connection } = await open({ persistence })
    tag(old, "a")
    await old.whenSynced()
    connection.setOnline(false)
    tag(old, "offline")
    await old.whenPersisted()
    old.dispose()
    const { lastIndex } = (await storedHead(storeDoc))!

    const discards: StateSyncLogDiscardInfo<V2>[] = []
    const { doc: fresh } = await open<V2>({
      ...v2,
      persistence,
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
      },
    })
    await fresh.whenSynced()
    // an entry of a shape that is not the one of the log is never in it: that is on the client
    expect((await storedHead(storeDoc))!.lastIndex).toBe(lastIndex)
    expect(discards).toHaveLength(1)
    expect(discards[0]).toMatchObject({
      reason: "outdatedVersion",
      optimisticState: { tags: [{ name: "a" }] },
      syncedState: { tags: [{ name: "a" }] },
    })
    expect(discards[0].transactions).toHaveLength(1)
    expect(fresh.getStatus().pendingTxs).toBe(0)
    expect(fresh.getState()).toEqual({ tags: [{ name: "a" }] })

    // and nothing of it is left on disk
    await fresh.whenPersisted()
    fresh.dispose()
    const { doc: again } = await open<V2>({ ...v2, persistence })
    expect(again.getStatus().pendingTxs).toBe(0)
  })

  it("leaves the outbox newer code left on disk for a session of that code", async () => {
    const { open, persistence } = await setup()
    // newer code with the same shape: a tab of the older code can still open on its disk
    const newer = { version: 2, persistence }
    const { doc: first } = await open({ persistence })
    await first.whenSynced()
    await first.whenPersisted()
    first.dispose()
    // the newer code opens offline, on the head the older one left
    const { doc: fresh } = await open(newer, false)
    tag(fresh, "offline")
    await fresh.whenPersisted()
    fresh.dispose()

    // a tab that has not been reloaded since the deploy opens on the same disk
    const discards: StateSyncLogDiscardInfo<V1>[] = []
    const { doc: old } = await open(
      {
        persistence,
        beforeDiscardLocalChanges: (info) => {
          discards.push(info)
        },
      },
      false
    )
    expect(old.getStatus().pendingTxs).toBe(0)
    await old.whenPersisted()
    old.dispose()
    expect(discards).toEqual([])

    // the next session of the newer code sends it
    const { doc: again } = await open(newer)
    await again.whenSynced()
    const { doc: reader } = await open(newer)
    expect(reader.getState()).toEqual({ tags: ["offline"] })
  })

  it("runs every migration in between, in order", async () => {
    const { open, storeDoc } = await setup({ tags: ["a"] })
    const { doc: old } = await open()
    tag(old, "b")
    await old.whenSynced()

    const { doc: fresh } = await open<V3>(v3)
    expect(fresh.getState()).toEqual({ items: [{ name: "a" }, { name: "b" }] })
    update(() => {
      draft(fresh).items.push({ name: "c" })
    })
    await fresh.commit()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { items: [{ name: "a" }, { name: "b" }, { name: "c" }] },
      version: 3,
    })
  })

  it("follows a document that goes up one version while this code is two ahead", async () => {
    const { open, storeDoc } = await setup({ tags: ["a"] })
    const { doc: middle } = await open<V2>(v2)
    item(middle, "b")
    await middle.whenSynced()
    // the document is of version 2 now, head and log
    const { doc: newest } = await open<V3>(v3)
    expect(newest.getState()).toEqual({ items: [{ name: "a" }, { name: "b" }] })
    await settle()
    expect(middle.getStatus().stopped?.reason).toBe("versionRequired")

    update(() => {
      draft(newest).items.push({ name: "c" })
    })
    await newest.whenSynced()
    const { doc: late } = await open<V3>(v3)
    expect(late.getState().items.map((entry) => entry.name)).toEqual(["a", "b", "c"])
    await late.commit()
    expect((await storeDoc.readCommittedState()).version).toBe(3)
    await settle()
    expect(newest.getState()).toEqual(late.getState())
  })

  it("opens from the local copy a document that is still to be upgraded", async () => {
    const { open, persistence, storeDoc } = await setup()
    const raw = storeDoc.createConnection()
    await raw.append(await appendArgs(storeDoc, [oldTx(1, "a"), oldTx(2, "b")]))

    // new code that never gets to commit
    const connection = flakyConnection(storeDoc)
    connection.commit = () => new Promise(() => {})
    const first = await loadDoc<V2>({
      ...v2,
      connection,
      persistence,
      autoCommit: false,
    } as LoadOptions<V2>)
    expect(first.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
    await first.whenPersisted()
    first.dispose()
    // the copy holds the head and the entries of the old code: they are migrated again
    const { doc: offline } = await open<V2>({ ...v2, persistence }, false)
    expect(offline.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
    offline.dispose()

    const { doc: second } = await open<V2>({ ...v2, persistence })
    await second.whenSynced()
    await settle()
    await second.whenPersisted()
    second.dispose()
    const { doc: third } = await open<V2>({ ...v2, persistence }, false)
    expect(third.getState()).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
  })

  it("gives a mirror the edits of old code as ops on the state of this code", async () => {
    const { open, storeDoc } = await setup()
    const raw = storeDoc.createConnection()
    await raw.append(await appendArgs(storeDoc, [oldTx(1, "a"), oldTx(2, ""), oldTx(3, "b")]))

    const mirror = { state: null as V2 | null }
    const applyTx: StateSyncLogApplyTx<V2> = {
      reset(state) {
        mirror.state = state
      },
      apply(ops, { candidate }) {
        const next = applyOps(mirror.state!, ops)
        expect(next).toStrictEqual(candidate)
        if (next.tags.some((entry) => entry.name === "")) {
          failValidation()
        }
        mirror.state = next
      },
      revert(inverseOps) {
        mirror.state = applyOps(mirror.state!, inverseOps)
      },
    }
    const migrate = v2.migrations![2]
    const { doc: fresh } = await open<V2>({ version: 2, migrations: { 2: migrate }, applyTx })
    expect(mirror.state).toEqual({ tags: [{ name: "a" }, { name: "b" }] })
    expect(fresh.getState()).toEqual(mirror.state)

    item(fresh, "c")
    await fresh.whenSynced()
    expect(mirror.state).toEqual({ tags: [{ name: "a" }, { name: "b" }, { name: "c" }] })
  })

  it("does not migrate a document created in the shape of this code", async () => {
    const { open, storeDoc } = await setup({ tags: [{ name: "a" }] }, 2)
    const { doc } = await open<V2>(v2)
    expect(doc.getState()).toEqual({ tags: [{ name: "a" }] })
    expect((await storeDoc.readCommittedState()).version).toBe(2)
  })

  it("fails to load when a migration throws", async () => {
    const { open } = await setup()
    const boom = new Error("boom")
    await expect(
      open({
        version: 2,
        migrations: {
          2: () => {
            throw boom
          },
        },
      })
    ).rejects.toBe(boom)
  })

  it("leaves a document closed when its migration throws, until the version is lowered or code that migrates it opens it", async () => {
    const { open, storeDoc } = await setup()
    const { doc: old } = await open()
    tag(old, "a")
    await old.whenSynced()
    const boom = new Error("boom")
    const broken = {
      version: 2,
      migrations: {
        2: () => {
          throw boom
        },
      },
    }
    await expect(open(broken)).rejects.toBe(boom)
    await settle()

    // it said its version before it failed: the document requires it, and nobody has upgraded it
    expect(await storedHead(storeDoc)).toMatchObject({ requiredVersion: 2, version: 1 })
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
    const raw = storeDoc.createConnection()
    await expect(raw.append(await appendArgs(storeDoc, [oldTx(1, "b")], 1))).rejects.toMatchObject({
      code: "versionRequired",
    })
    // nor does that code get in by opening it again
    await expect(open(broken)).rejects.toBe(boom)
    expect(await storedHead(storeDoc)).toMatchObject({
      requiredVersion: 2,
      version: 1,
      lastIndex: 1,
    })

    // lowered again, old code writes
    await storeDoc.setRequiredVersion(1)
    const { doc: again } = await open()
    tag(again, "c")
    await again.whenSynced()
    expect(again.getSyncedState()).toEqual({ tags: ["a", "c"] })

    // and code whose migration works upgrades it, with all of it
    const { doc: fixed } = await open<V2>(v2)
    await fixed.commit()
    expect(fixed.getSyncedState()).toEqual({ tags: [{ name: "a" }, { name: "c" }] })
    expect(await storedHead(storeDoc)).toMatchObject({ requiredVersion: 2, version: 2 })
  })

  it("refuses a schema that makes no sense", async () => {
    const { open } = await setup()
    // a migration is of a version from 2 to the one of the code
    const wrong: Record<number, () => void>[] = [
      { 1: () => {} },
      { 3: () => {} },
      { 2.5: () => {} },
    ]
    for (const migrations of wrong) {
      await expect(open({ version: 2, migrations })).rejects.toBeInstanceOf(TypeError)
    }
    // what the types refuse, for a caller without them
    for (const version of [0, -1, 1.5, Number.NaN, "2"]) {
      await expect(open({ version: version as never })).rejects.toBeInstanceOf(TypeError)
    }
    const applyTx = { reset() {}, apply() {}, revert() {} }
    await expect(open({ validate: () => {}, applyTx } as never)).rejects.toBeInstanceOf(TypeError)
  })
})
