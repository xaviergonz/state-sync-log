import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { StateSyncLogSqliteLocalPersistence } from "../../src/sqlite"
import { itIsALocalPersistence } from "../localPersistenceContract"

const bytes = (...values: number[]) => new Uint8Array(values)
const put = (key: string, ...values: number[]) =>
  ({ kind: "put", key, bytes: bytes(...values) }) as const

let directory: string
let opened: StateSyncLogSqliteLocalPersistence[] = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "state-sync-log-local-"))
})

afterEach(async () => {
  for (const persistence of opened) {
    persistence.close()
  }
  opened = []
  await rm(directory, { recursive: true, force: true })
})

/** Another connection to the same file. */
const create = () => {
  const persistence = new StateSyncLogSqliteLocalPersistence({ path: join(directory, "local.db") })
  opened.push(persistence)
  return persistence
}

describe("StateSyncLogSqliteLocalPersistence", () => {
  itIsALocalPersistence(create)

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

  it("rolls back a write that fails half way", async () => {
    const persistence = create()
    await persistence.write("doc", {
      read: "nothing",
      plan: () => [{ kind: "put", key: "a", bytes: bytes(1) }],
    })

    await expect(
      persistence.write("doc", {
        read: "nothing",
        plan: () => [
          { kind: "put", key: "b", bytes: bytes(2) },
          { kind: "delete", key: "a" },
          { kind: "put", key: "c", bytes: {} as never },
        ],
      })
    ).rejects.toThrow()
    await persistence.write("doc", {
      read: "nothing",
      plan: () => [{ kind: "put", key: "d", bytes: bytes(4) }],
    })

    expect((await create().load("doc")).map(({ key }) => key).sort()).toEqual(["a", "d"])
  })

  it("uses a database it is given, and leaves it open on close", async () => {
    const database = new DatabaseSync(":memory:")
    const persistence = new StateSyncLogSqliteLocalPersistence({ database })
    await persistence.write("doc", {
      read: "nothing",
      plan: () => [{ kind: "put", key: "a", bytes: bytes(1) }],
    })
    persistence.close()

    expect(database.isOpen).toBe(true)
    expect(await persistence.load("doc")).toEqual([{ key: "a", bytes: bytes(1) }])
    database.close()
  })

  it("fails after it is closed", async () => {
    const persistence = create()
    await persistence.write("doc", {
      read: "nothing",
      plan: () => [{ kind: "put", key: "a", bytes: bytes(1) }],
    })
    persistence.close()
    persistence.close()
    await expect(persistence.load("doc")).rejects.toThrow()
  })
})
