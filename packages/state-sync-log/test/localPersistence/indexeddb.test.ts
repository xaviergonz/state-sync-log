import "fake-indexeddb/auto"
import { IDBFactory } from "fake-indexeddb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { StateSyncLogLocalWrite } from "../../src/doc/StateSyncLogLocalPersistence"
import { StateSyncLogIndexedDbLocalPersistence } from "../../src/indexeddb"
import { itIsALocalPersistence } from "../localPersistenceContract"

const bytes = (...values: number[]) => new Uint8Array(values)
const put = (key: string, ...values: number[]): StateSyncLogLocalWrite => ({
  kind: "put",
  key,
  bytes: bytes(...values),
})

const opened: StateSyncLogIndexedDbLocalPersistence[] = []
let shared: IDBFactory

function create(indexedDB = shared, databaseName?: string) {
  const persistence = new StateSyncLogIndexedDbLocalPersistence({ indexedDB, databaseName })
  opened.push(persistence)
  return persistence
}

beforeEach(() => {
  shared = new IDBFactory()
})

afterEach(() => {
  for (const persistence of opened.splice(0)) {
    persistence.close()
  }
})

describe("StateSyncLogIndexedDbLocalPersistence", () => {
  itIsALocalPersistence(() => create())

  it("clears one document only, and can write it again", async () => {
    const persistence = create()
    await persistence.write("doc", { read: "nothing", plan: () => [put("a", 1), put("b", 2)] })
    await persistence.write("doc2", { read: "nothing", plan: () => [put("a", 3)] })

    await persistence.clear("doc")
    await persistence.clear("unknown")
    expect(await create().load("doc")).toEqual([])
    expect(await create().load("doc2")).toEqual([{ key: "a", bytes: bytes(3) }])

    await persistence.write("doc", { read: "nothing", plan: () => [put("c", 4)] })
    expect(await create().load("doc")).toEqual([{ key: "c", bytes: bytes(4) }])
  })

  it("keeps the databases of different names apart", async () => {
    const first = create(shared, "custom")
    await first.write("doc", { read: "nothing", plan: () => [put("a", 1)] })
    first.close()

    expect(await create(shared, "custom").load("doc")).toEqual([{ key: "a", bytes: bytes(1) }])
    expect(await create(shared, "other").load("doc")).toEqual([])
    expect(await create(shared).load("doc")).toEqual([])
  })

  it("opens again after close", async () => {
    const first = create()
    const second = create()
    await first.write("doc", { read: "nothing", plan: () => [put("a", 1)] })

    first.close()
    first.close()
    await first.write("doc", { read: "nothing", plan: () => [put("b", 2)] })
    expect((await second.load("doc")).map(({ key }) => key)).toEqual(["a", "b"])
  })

  it("closes its handle when another connection upgrades the database", async () => {
    const persistence = create()
    await persistence.write("doc", { read: "nothing", plan: () => [put("a", 1)] })

    // would stay blocked for ever if the handle were kept open
    await new Promise<void>((resolve, reject) => {
      const request = shared.deleteDatabase("state-sync-log")
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error)
    })

    expect(await persistence.load("doc")).toEqual([])
  })

  describe("a tab on an earlier layout that holds the database open", () => {
    const openOld = () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = shared.open("state-sync-log", 1)
        request.onupgradeneeded = () => {
          request.result.createObjectStore("old")
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })

    /** Until the open has been told that it is blocked, and waits. */
    const blockedOpen = async () => {
      while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve))
    }

    it("fails the calls after a while, and works once that tab is gone", async () => {
      // no "versionchange" handler: it never lets go by itself
      const old = await openOld()
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        const persistence = create()
        const loading = persistence.load("doc")
        const failure = loading.then(
          () => null,
          (error: unknown) => error
        )
        await blockedOpen()
        await vi.advanceTimersByTimeAsync(2999)
        expect(await Promise.race([failure, Promise.resolve("waiting")])).toBe("waiting")
        await vi.advanceTimersByTimeAsync(1)
        expect(await failure).toBeInstanceOf(Error)

        vi.useRealTimers()
        old.close()
        await persistence.write("doc", { read: "nothing", plan: () => [put("a", 1)] })
        expect(await persistence.load("doc")).toEqual([{ key: "a", bytes: bytes(1) }])
      } finally {
        vi.useRealTimers()
      }
    })

    it("waits for one that lets go in time", async () => {
      const old = await openOld()
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        const persistence = create()
        const loading = persistence.load("doc")
        await blockedOpen()
        await vi.advanceTimersByTimeAsync(1000)
        old.close()
        await vi.advanceTimersByTimeAsync(100)
        expect(await loading).toEqual([])
        await vi.advanceTimersByTimeAsync(5000)
        expect(await persistence.load("doc")).toEqual([])
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it("drops what a database of an earlier layout held", async () => {
    await new Promise<void>((resolve, reject) => {
      const request = shared.open("state-sync-log", 2)
      request.onupgradeneeded = () => {
        request.result.createObjectStore("snapshots").put(bytes(1), "doc")
      }
      request.onsuccess = () => {
        request.result.close()
        resolve()
      }
      request.onerror = () => reject(request.error)
    })

    const persistence = create()
    expect(await persistence.load("doc")).toEqual([])
    await persistence.write("doc", { read: "nothing", plan: () => [put("a", 1)] })
    expect(await create().load("doc")).toEqual([{ key: "a", bytes: bytes(1) }])
  })
})
