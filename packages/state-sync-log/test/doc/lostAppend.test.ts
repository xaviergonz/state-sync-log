import { describe, expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  type StateSyncLogPush,
  StateSyncLogStore,
} from "../../src/index"
import { appendArgs, readLog, storedHead, writerOf } from "../utils"

/** A storage whose next append fails: after it wrote, or before. */
async function setup() {
  const inner = new StateSyncLogMemoryStoreStorage()
  const control = {
    fail: "no" as "no" | "afterWriting" | "beforeWriting" | "refused",
    /** The next `sync` reads, and its answer waits until this is called. */
    holdSync: false,
    syncHeld: false,
    releaseSync: () => {},
  }
  const storage = new Proxy(inner, {
    get(target, name) {
      const method = Reflect.get(target, name)
      if (name === "sync" && typeof method === "function") {
        return async (...args: unknown[]) => {
          const result = await method.apply(target, args)
          if (control.holdSync) {
            control.holdSync = false
            control.syncHeld = true
            await new Promise<void>((resolve) => {
              control.releaseSync = resolve
            })
          }
          return result
        }
      }
      if (name !== "append" || typeof method !== "function") return method
      return async (...args: unknown[]) => {
        const fail = control.fail
        control.fail = "no"
        if (fail === "beforeWriting") throw new Error("the database is down")
        if (fail === "refused") throw new StateSyncLogError("versionRequired")
        const result = await method.apply(target, args)
        if (fail === "afterWriting") throw new Error("the answer of the database was lost")
        return result
      }
    },
  })
  const store = new StateSyncLogStore({ storage })
  store.dispose()
  const storeDoc = await store.createDoc({ initialState: {} })
  return { control, storeDoc }
}

function listen(connection: StateSyncLogConnection) {
  const pushes: StateSyncLogPush[] = []
  connection.subscribe((push) => pushes.push(push))
  return pushes
}

const entry = (value: number) => new Uint8Array([value])

describe("an append that the storage did and then failed", () => {
  it("is told to every connection, which reads and finds it", async () => {
    const { control, storeDoc } = await setup()
    const author = storeDoc.createConnection()
    const authorPushes = listen(author)
    const others = listen(storeDoc.createConnection())

    control.fail = "afterWriting"
    await expect(author.append(await appendArgs(storeDoc, [entry(1)]))).rejects.toThrow()
    // whether it was written is not known: whoever listens reads, and finds out
    expect(others).toEqual([{ kind: "behind" }])
    // the one that appended too: it is not known to be the only one behind this connection
    expect(authorPushes).toEqual([{ kind: "behind" }])

    // the author tries again: it reads first, and its entry is there
    const read = await readLog(author, 0, 10, 1, 1)
    expect(read.entries.length).toBe(1)

    // once
    await readLog(author, 0, 10, 1, 1)
    expect(others).toEqual([{ kind: "behind" }])
  })

  it("is not left untold by a commit that lands before anybody reads: the one that committed reads too", async () => {
    const { control, storeDoc } = await setup()
    const author = storeDoc.createConnection()
    const committer = storeDoc.createConnection()
    const heard = listen(committer)

    control.fail = "afterWriting"
    await expect(author.append(await appendArgs(storeDoc, [entry(1)]))).rejects.toThrow()
    expect(heard).toEqual([{ kind: "behind" }])

    // a commit of what the committer has, which is not that entry
    const result = await committer.commit({
      ...(await writerOf(storeDoc)),
      expectedHeadVersion: 1,
      root: (await storedHead(storeDoc))!.root,
      through: 0,
      keep: [],
      drop: [],
    })
    expect(result.ok).toBe(true)
    // the head is pushed to it as to everyone: it reads, and the read has the entry
    const { incarnation } = await writerOf(storeDoc)
    expect(heard).toEqual([{ kind: "behind" }, { kind: "head", headVersion: 2, incarnation }])
    const read = await readLog(committer, 0, 10, 1, 2)
    expect(read.entries.map((found) => found.index)).toEqual([1])
  })

  it("is not taken as read by a read that was made before it", async () => {
    const { control, storeDoc } = await setup()
    const author = storeDoc.createConnection()
    const slow = storeDoc.createConnection()
    const slowPushes = listen(slow)

    // a read of another connection has been made, and its answer is on its way
    control.holdSync = true
    const early = slow.sync({ version: 1, write: false, at: "head", clients: [], limit: 10 })
    while (!control.syncHeld) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    control.fail = "afterWriting"
    await expect(author.append(await appendArgs(storeDoc, [entry(1)]))).rejects.toThrow()
    expect(slowPushes).toEqual([{ kind: "behind" }])
    control.releaseSync()
    expect(await early).toMatchObject({ kind: "ok", entries: [] })

    // that read says nothing of a storage that answers again: one more failure is of the same
    // stretch, and is told once a read made after it is answered
    control.fail = "afterWriting"
    const second = await appendArgs(storeDoc, [entry(2)], undefined, { client: "second" })
    await expect(author.append(second)).rejects.toThrow()
    expect(slowPushes).toEqual([{ kind: "behind" }])
    await readLog(author, 0, 10, 1, 1)
    expect(slowPushes).toEqual([{ kind: "behind" }, { kind: "behind" }])
  })

  it("costs the others one read at most when the append was not done", async () => {
    const { control, storeDoc } = await setup()
    const author = storeDoc.createConnection()
    const others = listen(storeDoc.createConnection())
    // from where it is, and not from the head: a head is something a read finds
    const { generation, incarnation } = await writerOf(storeDoc)
    const read = () =>
      author.sync({
        version: 1,
        write: false,
        at: { generation, incarnation, headVersion: 1, after: 0 },
        clients: [],
        limit: 10,
      })

    control.fail = "beforeWriting"
    await expect(author.append(await appendArgs(storeDoc, [entry(1)]))).rejects.toThrow()
    // the store does not know that the doubt was over nothing: the others are told to read
    expect(others).toEqual([{ kind: "behind" }])
    // the author reads, finds nothing and appends again: nothing more is said of the failure
    await read()
    await author.append(await appendArgs(storeDoc, [entry(1)]))
    await read()
    expect(others.map((push) => push.kind)).toEqual(["behind", "entries"])
  })

  it("is not kept in mind for an append that was refused", async () => {
    const { control, storeDoc } = await setup()
    const author = storeDoc.createConnection()
    const others = listen(storeDoc.createConnection())
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [entry(1)]))
    others.length = 0

    control.fail = "refused"
    await expect(author.append(await appendArgs(storeDoc, [entry(2)]))).rejects.toThrow(
      StateSyncLogError
    )
    await readLog(author, 0, 10, 1, 1)
    expect(others).toEqual([])
  })

  it("is forgotten when nobody listens to the document any longer", async () => {
    const { control, storeDoc } = await setup()
    const author = storeDoc.createConnection()
    const other = storeDoc.createConnection()
    const unsubscribe = other.subscribe(() => {})

    control.fail = "afterWriting"
    await expect(author.append(await appendArgs(storeDoc, [entry(1)]))).rejects.toThrow()
    unsubscribe()
    // whoever comes now reads the log from where it is
    const late = listen(other)
    await readLog(author, 0, 10, 1, 1)
    expect(late).toEqual([])
  })
})
