import { expect, it } from "vitest"
import type {
  StateSyncLogLocalPersistence,
  StateSyncLogLocalRecord,
  StateSyncLogLocalWrite,
  StateSyncLogLocalWriteRequest,
} from "../src/doc/StateSyncLogLocalPersistence"

const bytes = (...values: number[]) => new Uint8Array(values)
const put = (key: string, ...values: number[]): StateSyncLogLocalWrite => ({
  kind: "put",
  key,
  bytes: bytes(...values),
})
const record = (key: string, ...values: number[]): StateSyncLogLocalRecord => ({
  key,
  bytes: bytes(...values),
})

const byKey = (records: StateSyncLogLocalRecord[]) =>
  [...records].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

/**
 * What every `StateSyncLogLocalPersistence` has to do. `connect` gives another connection to
 * the same storage, as another tab or process would have.
 */
export function itIsALocalPersistence(connect: () => StateSyncLogLocalPersistence): void {
  const stored = async (docId = "doc") => byKey(await connect().load(docId))
  const write = (persistence: StateSyncLogLocalPersistence, ...writes: StateSyncLogLocalWrite[]) =>
    persistence.write("doc", { read: "nothing", plan: () => writes })

  it("loads nothing for an unknown document", async () => {
    const persistence = connect()
    expect(await persistence.load("doc")).toEqual([])
    await persistence.write("doc", { read: "nothing", plan: () => [] })
    expect(await persistence.load("doc")).toEqual([])
  })

  it("stores a record and puts another in its place", async () => {
    const persistence = connect()
    await write(persistence, put("a", 1, 2, 3), put("b"))
    expect(await stored()).toEqual([record("a", 1, 2, 3), record("b")])

    await write(persistence, put("a", 9))
    expect(await stored()).toEqual([record("a", 9), record("b")])
  })

  it("deletes a record, and nothing when there is none", async () => {
    const persistence = connect()
    await write(persistence, put("a", 1), put("ab", 2), put("b", 3))
    await write(persistence, { kind: "delete", key: "a" }, { kind: "delete", key: "missing" })
    expect(await stored()).toEqual([record("ab", 2), record("b", 3)])
  })

  it("tells apart keys that look alike, in no order of its own", async () => {
    const persistence = connect()
    const keys = ["A", "a", "a/", "a/1", "a/10", "a/2", "a0", "_", "-", "~", "0", "e/1", "E/1"]
    await write(persistence, ...keys.map((key, i) => put(key, i)))
    expect(await stored()).toEqual(byKey(keys.map((key, i) => record(key, i))))

    await write(persistence, { kind: "delete", key: "a/1" }, { kind: "delete", key: "e/1" })
    expect((await stored()).map(({ key }) => key)).toEqual(
      byKey(keys.filter((key) => key !== "a/1" && key !== "e/1").map((key) => record(key))).map(
        ({ key }) => key
      )
    )
  })

  it("applies the writes in order", async () => {
    const persistence = connect()
    await write(
      persistence,
      put("a", 1),
      { kind: "delete", key: "a" },
      put("a", 2),
      put("b", 1),
      { kind: "delete", key: "b" },
      put("b", 2),
      put("c", 1),
      put("c", 2)
    )
    expect(await stored()).toEqual([record("a", 2), record("b", 2), record("c", 2)])
  })

  it("hands the plan the keys of the document when asked, also those another connection wrote", async () => {
    const persistence = connect()
    await write(persistence, put("c/a", 1), put("c/b", 2), put("e/1", 3))
    await write(connect(), put("c/c", 3), { kind: "delete", key: "c/a" })
    await connect().write("other", { read: "nothing", plan: () => [put("c/z", 9)] })

    const seen: string[][] = []
    await persistence.write("doc", {
      read: "keys",
      plan: (keys) => {
        seen.push([...keys].sort())
        return [put("c/d", 4)]
      },
    })
    await persistence.write("unknown", {
      read: "keys",
      plan: (keys) => {
        seen.push(keys)
        return []
      },
    })
    expect(seen).toEqual([["c/b", "c/c", "e/1"], []])
    expect((await stored()).map(({ key }) => key)).toEqual(["c/b", "c/c", "c/d", "e/1"])
  })

  it("hands the plan the records whole when asked, also those another connection wrote", async () => {
    const persistence = connect()
    await write(persistence, put("c/a", 1), put("c/b", 2), put("e/1", 3))
    await write(connect(), put("c/c", 3), { kind: "delete", key: "c/a" })
    await connect().write("other", { read: "nothing", plan: () => [put("c/z", 9)] })

    const seen: StateSyncLogLocalRecord[][] = []
    await persistence.write("doc", {
      read: "records",
      plan: (records) => {
        seen.push(byKey(records))
        return [put("c/d", 4), { kind: "delete", key: "e/1" }]
      },
    })
    await persistence.write("unknown", {
      read: "records",
      plan: (records) => {
        seen.push(records)
        return []
      },
    })
    expect(seen).toEqual([[record("c/b", 2), record("c/c", 3), record("e/1", 3)], []])
    expect(await stored()).toEqual([record("c/b", 2), record("c/c", 3), record("c/d", 4)])
  })

  it("reads the records and writes as one step, whoever else is writing", async () => {
    const connections = [connect(), connect(), connect()]
    await write(connections[0], put("count", 0))
    const calls: Promise<void>[] = []
    for (let i = 0; i < 30; i++) {
      // each write adds one to what it read
      calls.push(
        connections[i % connections.length].write("doc", {
          read: "records",
          plan: (records) => [put("count", (records[0].bytes[0] ?? 0) + 1)],
        })
      )
    }
    await Promise.all(calls)
    expect(await stored()).toEqual([record("count", 30)])
  })

  it("reads the keys and writes as one step, whoever else is writing", async () => {
    const connections = [connect(), connect(), connect()]
    const calls: Promise<void>[] = []
    for (let i = 0; i < 30; i++) {
      // each write adds the key that follows the ones it was told about
      calls.push(
        connections[i % connections.length].write("doc", {
          read: "keys",
          plan: (keys) => [put(`n/${String(keys.length).padStart(2, "0")}`, i)],
        })
      )
    }
    await Promise.all(calls)
    expect((await stored()).map(({ key }) => key)).toEqual(
      Array.from({ length: 30 }, (_, i) => `n/${String(i).padStart(2, "0")}`)
    )
  })

  it("leaves the storage as it was when the plan throws", async () => {
    const persistence = connect()
    await write(persistence, put("a", 1))
    const failure = new Error("no plan")
    const plan = () => {
      throw failure
    }
    const requests: StateSyncLogLocalWriteRequest[] = [
      { read: "nothing", plan },
      { read: "keys", plan },
      { read: "records", plan },
    ]
    for (const request of requests) {
      await expect(persistence.write("doc", request)).rejects.toBe(failure)
    }
    await write(persistence, put("b", 2))
    expect(await stored()).toEqual([record("a", 1), record("b", 2)])
  })

  it("applies concurrent calls in the order they were made", async () => {
    const persistence = connect()
    const calls: Promise<unknown>[] = []
    for (let i = 1; i <= 60; i++) {
      calls.push(write(persistence, put("a", 0)), write(persistence, put("a", i)))
      calls.push(write(persistence, put(`k/${i}`, i), { kind: "delete", key: `k/${i - 1}` }))
    }
    const loaded = persistence.load("doc")
    const late = write(persistence, put("z", 1))
    await Promise.all([...calls, late])

    // the load sees every call made before it and none made after
    expect(byKey(await loaded)).toEqual([record("a", 60), record("k/60", 60)])
    expect(await stored()).toEqual([record("a", 60), record("k/60", 60), record("z", 1)])
  })

  it("keeps the documents apart, whatever their ids", async () => {
    const persistence = connect()
    const ids = ["doc", "doc2", "", "a/b", "ñ 文 🙂", "a'b\"c", "%_"]
    for (const [i, docId] of ids.entries()) {
      await persistence.write(docId, {
        read: "nothing",
        plan: () => [put("a", i), put(`only/${i}`, i)],
      })
    }
    for (const [i, docId] of ids.entries()) {
      expect(await stored(docId)).toEqual([record("a", i), record(`only/${i}`, i)])
    }

    await persistence.write("doc", {
      read: "keys",
      plan: (keys) => keys.map((key): StateSyncLogLocalWrite => ({ kind: "delete", key })),
    })
    expect(await stored("doc")).toEqual([])
    expect(await stored("doc2")).toEqual([record("a", 1), record("only/1", 1)])
  })

  it("round-trips the bytes exactly", async () => {
    const persistence = connect()
    const all = new Uint8Array(256).map((_, i) => i)
    const big = new Uint8Array(300_000).map((_, i) => (i * 31) & 0xff)
    // a view of a larger buffer stores just what it shows
    const view = new Uint8Array(new Uint8Array([9, 9, 1, 2, 3, 9, 9]).buffer, 2, 3)
    await persistence.write("doc", {
      read: "nothing",
      plan: () => [
        { kind: "put", key: "all", bytes: all },
        { kind: "put", key: "big", bytes: big },
        { kind: "put", key: "empty", bytes: new Uint8Array(0) },
        { kind: "put", key: "view", bytes: view },
      ],
    })
    // what was written is a copy
    all[0] = 77
    view[0] = 77

    const loaded = byKey(await persistence.load("doc"))
    for (const { bytes: value } of loaded) {
      expect(value).toBeInstanceOf(Uint8Array)
    }
    expect(loaded).toEqual([
      { key: "all", bytes: new Uint8Array(256).map((_, i) => i) },
      { key: "big", bytes: big },
      { key: "empty", bytes: new Uint8Array(0) },
      record("view", 1, 2, 3),
    ])

    // every load gives its own bytes
    loaded[0].bytes[0] = 55
    expect(byKey(await persistence.load("doc"))[0].bytes[0]).toBe(0)
  })
}
