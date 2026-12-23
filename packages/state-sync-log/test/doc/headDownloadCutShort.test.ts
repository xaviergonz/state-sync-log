import { expect, it } from "vitest"
import { HEAD_READ_ATTEMPTS } from "../../src/contracts/connection"
import { chunkToBytes } from "../../src/encoding/chunkAssembly"
import { TAG_REF } from "../../src/encoding/chunkTree"
import type { StateSyncLogPush } from "../../src/index"
import { createTestStore, flakyConnection, loadDoc, settle } from "../utils"

type State = { items: string[] }

const items = Array.from({ length: 60_000 }, (_, i) => `item ${i} ${"x".repeat(40)}`)

/**
 * A connection that gives `pushes` as each call for chunks is answered. `again` are the chunks
 * asked for when they had come already: only what was still in course may be asked for twice.
 */
function cutConnection(
  storeDoc: Parameters<typeof flakyConnection>[0],
  pushes: readonly StateSyncLogPush[]
) {
  const connection = flakyConnection(storeDoc)
  const { getBlobs } = connection
  const asked: string[] = []
  const again: string[] = []
  connection.getBlobs = async (keys) => {
    const came = new Set(asked)
    again.push(...keys.filter((key) => came.has(key)))
    const answer = await getBlobs(keys)
    asked.push(...keys.slice(0, answer.length))
    // it stops at some point, for the download to end in any case
    if (asked.length < 20_000) for (const push of pushes) connection.push(push)
    return answer
  }
  return { connection, asked, again }
}

it("a load ends, and asks again for no chunk that came, though its connection says behind during each call for chunks", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { items } })
  // the pushes of a slow link are dropped while the chunks go through it
  const { connection, again } = cutConnection(storeDoc, [{ kind: "behind" }])
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  expect(doc.getState().items).toHaveLength(items.length)
  expect(again).toEqual([])
  doc.dispose()
  store.dispose()
})

it("a document that has to jump to a large head gets to it, asking again for no chunk that came, though its connection is lost during each call for chunks", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  // a connection that is lost and is back at once
  const { connection, asked, again } = cutConnection(storeDoc, [
    { kind: "disconnected" },
    { kind: "behind" },
  ])
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  connection.setOnline(false)
  connection.push({ kind: "disconnected" })
  const other = await loadDoc<State>({ connection: storeDoc.createConnection(), autoCommit: false })
  for (let i = 0; i < items.length; i += 10_000) {
    const inserts = items.slice(i, i + 10_000)
    other.emit([{ kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts }])
  }
  await other.commit()

  asked.length = 0
  connection.setOnline(true)
  connection.push({ kind: "behind" })
  await expect.poll(() => doc.getStatus().connection).toBe("live")
  expect(doc.getState().items).toHaveLength(items.length)
  expect(asked.length).toBeGreaterThan(500)
  expect(again).toEqual([])
  doc.dispose()
  other.dispose()
  store.dispose()
})

it("a document gets to a head though a chunk of it came wrong once, and named one that is nowhere", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  connection.setOnline(false)
  connection.push({ kind: "disconnected" })
  const other = await loadDoc<State>({ connection: storeDoc.createConnection(), autoCommit: false })
  const inserts = items.slice(0, 1000)
  other.emit([{ kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts }])
  await other.commit()

  const { getBlobs } = connection
  let calls = 0
  connection.getBlobs = async (keys) => {
    const answer = await getBlobs(keys)
    if (calls++ === 0) answer[0] = chunkToBytes(JSON.stringify([TAG_REF, "nowhere"]))
    return answer
  }
  connection.setOnline(true)
  await expect
    .poll(async () => {
      connection.push({ kind: "behind" })
      await settle()
      return doc.getStatus().connection
    })
    .toBe("live")
  expect(calls).toBeGreaterThan(1)
  expect(doc.getState().items).toEqual(inserts)
  doc.dispose()
  other.dispose()
  store.dispose()
})

it("a document that has to jump to a large head keeps the chunks that came, though one head after another loses some", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  connection.setOnline(false)
  connection.push({ kind: "disconnected" })
  const other = await loadDoc<State>({ connection: storeDoc.createConnection(), autoCommit: false })
  const add = (inserts: string[]) =>
    other.emit([{ kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts }])
  for (let i = 0; i < items.length; i += 10_000) add(items.slice(i, i + 10_000))
  await other.commit()

  // once half of it is here, each head loses chunks to the commit that comes after it, for as
  // many heads as a read goes through
  const { sync, getBlobs } = connection
  const asked: string[] = []
  let lost = 0
  let whole = true
  connection.sync = (args) => {
    whole = true
    return sync(args)
  }
  connection.getBlobs = async (keys) => {
    if (asked.length > 400 && whole && lost < HEAD_READ_ATTEMPTS) {
      whole = false
      lost++
      add([`after head ${lost}`])
      await other.commit()
      return keys.map(() => null)
    }
    const answer = await getBlobs(keys)
    asked.push(...keys.slice(0, answer.length))
    return answer
  }
  connection.setOnline(true)
  await expect
    .poll(
      () => {
        // not while it reads, which would start another read
        if (doc.getStatus().connection === "offline") connection.push({ kind: "behind" })
        return doc.getStatus().connection
      },
      { timeout: 10_000 }
    )
    .toBe("live")
  expect(lost).toBe(HEAD_READ_ATTEMPTS)
  expect(doc.getState().items).toHaveLength(items.length + lost)
  expect(asked.length).toBeLessThan(new Set(asked).size * 1.2)
  doc.dispose()
  other.dispose()
  store.dispose()
})
