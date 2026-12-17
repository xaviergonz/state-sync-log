import { expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  type StateSyncLogPush,
  StateSyncLogStore,
  type StateSyncLogSyncArgs,
} from "../../src/index"
import { appendArgs, headOf, writerOf } from "../utils"

// A call that fails in the storage, and not because the storage refuses it, may have been
// written all the same: the answer of a database that is lost. Nobody was told of what it
// wrote, so the store has everyone read, once per stretch of failures.

const syncArgs: StateSyncLogSyncArgs = {
  version: 1,
  write: false,
  at: "head",
  clients: [],
  limit: 10,
}

async function setup() {
  const storage = new StateSyncLogMemoryStoreStorage()
  const store = new StateSyncLogStore({ storage })
  const storeDoc = await store.createDoc({ initialState: {} })
  const writer = storeDoc.createConnection()
  const other = storeDoc.createConnection()
  const heard: StateSyncLogPush[] = []
  other.subscribe((push) => heard.push(push))
  /** The next call of that kind is written, and its answer is lost. */
  const loseAnswerOf = (
    method: "append" | "commit" | "deleteDoc" | "sync" | "setRequiredVersion"
  ) => {
    const real = storage[method].bind(storage) as (...args: unknown[]) => Promise<unknown>
    ;(storage as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      ;(storage as unknown as Record<string, unknown>)[method] = real
      await real(...args)
      throw new Error("the connection to the database was lost")
    }
  }
  const commitArgs = async (connection: StateSyncLogConnection) => {
    const head = await headOf(connection)
    return {
      ...(await writerOf(store)),
      expectedHeadVersion: head.headVersion,
      root: head.root,
      through: head.lastIndex,
      keep: [],
      drop: [],
    }
  }
  const entry = (n: number) => new Uint8Array([n])
  return { store, storeDoc, storage, writer, other, heard, loseAnswerOf, commitArgs, entry }
}

it("has everyone read when an append may have been written", async () => {
  const { store, writer, heard, loseAnswerOf, entry } = await setup()
  loseAnswerOf("append")
  await expect(writer.append(await appendArgs(store, [entry(1)]))).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])
})

it("has everyone read when a commit may have been written", async () => {
  const { writer, other, heard, loseAnswerOf, commitArgs, store, entry } = await setup()
  await writer.append(await appendArgs(store, [entry(1)]))
  heard.length = 0
  const args = await commitArgs(writer)
  loseAnswerOf("commit")
  await expect(writer.commit(args)).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])
  expect((await headOf(other)).headVersion).toBe(args.expectedHeadVersion + 1)
})

it("has everyone read when a deletion may have been done", async () => {
  const { storeDoc, heard, loseAnswerOf } = await setup()
  loseAnswerOf("deleteDoc")
  await expect(storeDoc.delete()).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])
})

it("has everyone read when a read that may raise the version the document requires fails", async () => {
  const { writer, heard, loseAnswerOf } = await setup()
  loseAnswerOf("sync")
  await expect(writer.sync({ ...syncArgs, version: 2, write: true })).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])
})

it("says it once while the storage goes on failing, and once more when it answers again", async () => {
  const { store, writer, other, heard, loseAnswerOf, entry } = await setup()
  loseAnswerOf("append")
  await expect(writer.append(await appendArgs(store, [entry(1)]))).rejects.toThrow()
  loseAnswerOf("append")
  await expect(
    writer.append(await appendArgs(store, [entry(2)], undefined, { client: "second" }))
  ).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])

  // the read that finds the storage answering ends it: what failed since the first is told
  await other.sync(syncArgs)
  expect(heard).toEqual([{ kind: "behind" }, { kind: "behind" }])
  await other.sync(syncArgs)
  expect(heard).toHaveLength(2)

  // and the next failure is of another stretch
  loseAnswerOf("append")
  await expect(
    writer.append(await appendArgs(store, [entry(3)], undefined, { client: "third" }))
  ).rejects.toThrow()
  expect(heard).toHaveLength(3)
})

it("says nothing of a call the storage refuses, nor to a document nobody listens to", async () => {
  const { store, storeDoc, storage, writer, heard, loseAnswerOf, entry } = await setup()
  storage.append = () => Promise.reject(new StateSyncLogError("versionRequired"))
  await expect(writer.append(await appendArgs(store, [entry(1)]))).rejects.toMatchObject({
    code: "versionRequired",
  })
  expect(heard).toEqual([])
  const lonely = await store.createDoc({ initialState: {} })
  loseAnswerOf("append")
  await expect(
    lonely.createConnection().append(await appendArgs(lonely, [entry(1)]))
  ).rejects.toThrow()
  expect(store.inDoubt.size).toBe(0)
  expect(storeDoc.docId).not.toBe(lonely.docId)
})

it("still tells of a failure that was kept quiet when a commit lands before a read is answered", async () => {
  const { store, storage, writer, other, heard, loseAnswerOf, commitArgs, entry } = await setup()
  const args = await commitArgs(writer)
  loseAnswerOf("append")
  await expect(writer.append(await appendArgs(store, [entry(1)]))).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])

  // the one that was told reads, and its answer is on its way
  const real = storage.sync.bind(storage)
  let release = () => {}
  let held = false
  storage.sync = async (...syncArgs) => {
    storage.sync = real
    const answer = await real(...syncArgs)
    held = true
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return answer
  }
  const reading = other.sync(syncArgs)
  while (!held) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  // one more entry that nobody is told of, which that read did not find
  loseAnswerOf("append")
  const second = await appendArgs(store, [entry(2)], undefined, { client: "second" })
  await expect(writer.append(second)).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])

  // a commit lands: the one that made it does not read for its own head
  expect((await writer.commit(args)).ok).toBe(true)
  release()
  await reading
  expect(heard.filter((push) => push.kind === "behind")).toHaveLength(2)
})

it("has everyone read when the version the document requires may have been changed", async () => {
  const { storeDoc, other, heard, loseAnswerOf } = await setup()
  loseAnswerOf("setRequiredVersion")
  await expect(storeDoc.setRequiredVersion(2)).rejects.toThrow()
  expect(heard).toEqual([{ kind: "behind" }])
  // and the read says what became of it
  expect(await other.sync(syncArgs)).toMatchObject({ kind: "versionRequired", requiredVersion: 2 })
  // asked for again, it changes nothing: nobody is told twice
  heard.length = 0
  await storeDoc.setRequiredVersion(2)
  expect(heard).toEqual([])
})
