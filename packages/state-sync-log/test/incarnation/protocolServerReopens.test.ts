import { expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  type StateSyncLogPush,
  StateSyncLogStore,
  type StateSyncLogSyncArgs,
} from "../../src/index"
import { StateSyncLogProtocolClient, StateSyncLogProtocolServer } from "../../src/protocol"
import { createLink } from "../protocol/testLink"
import { appendArgs, headOf, loadDoc, settle, storedHead, wrappedStore } from "../utils"

// What `access` decides for an id is for the document there was under it: a socket that keeps
// using the id after that document was deleted and another created under it gets what `access`
// decides for the new one, whatever it does in between.

type State = { items: string[] }

const head: StateSyncLogSyncArgs = { version: 1, write: false, at: "head", clients: [], limit: 10 }

/**
 * A socket of a user whose right to edit "board" is `acl.canEdit` at the moment `access` is asked.
 * `wrap` may change the connection the server makes after each `access`, by the number of the
 * `access`; the first `access` answers only once `firstOpen` resolves.
 */
async function setup(
  wrap = (connection: StateSyncLogConnection, _n: number) => connection,
  firstOpen?: Promise<void>
) {
  const store = new StateSyncLogStore()
  const first = await store.createDoc<State>({ docId: "board", initialState: { items: [] } })
  const link = createLink()
  const acl = { canEdit: true }
  const opens: string[] = []
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store: wrappedStore(store, (connection) => wrap(connection, opens.length)),
    access: async () => {
      opens.push(acl.canEdit ? "rw" : "ro")
      if (opens.length === 1) await firstOpen
      return { readOnly: !acl.canEdit }
    },
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs: 0 })
  /** Deletes the document and creates another under its id, which the user may only read. */
  const replace = async () => {
    await first.delete()
    acl.canEdit = false
    await store.createDoc<State>({ docId: "board", initialState: { items: ["secret"] } })
  }
  const close = () => {
    server.dispose()
    client.dispose()
    store.dispose()
  }
  return { store, first, opens, client, replace, close }
}

it("opens again for the document created under an id that a socket only calls", async () => {
  const { opens, client, replace, close } = await setup()
  const connection = client.createConnection("board")
  expect(await connection.sync(head)).toMatchObject({ kind: "ok" })
  await replace()

  const answer = await connection.sync(head)
  expect(answer).toMatchObject({ kind: "ok", readOnly: true })
  expect(opens).toEqual(["rw", "ro"])
  close()
})

it("opens again for a document loaded on the same socket after the one it had was deleted", async () => {
  const { opens, client, replace, close } = await setup()
  const doc = await loadDoc<State>({ connection: client.createConnection("board") })
  await replace()
  await settle()
  expect(doc.getStatus().stopped?.reason).toBe("documentDeleted")
  doc.dispose()

  const again = await loadDoc<State>({ connection: client.createConnection("board") })
  expect(again.getStatus().readOnly).toBe(true)
  expect(again.getState()).toEqual({ items: ["secret"] })
  // the socket was subscribed, so it may have opened the id while it held no document too: what
  // serves the new one is what `access` decided for it
  expect(opens[0]).toBe("rw")
  expect(opens.at(-1)).toBe("ro")
  again.dispose()
  close()
})

it("subscribes a socket that only called an id through what `access` decides for the document there is then", async () => {
  const { store, opens, client, replace, close } = await setup()
  const connection = client.createConnection("board")
  expect(await connection.sync(head)).toMatchObject({ kind: "ok" })
  // deleted while the socket is not subscribed: nothing tells it, and nothing of the deleted
  // one is kept once its call was answered
  await replace()
  const pushes: StateSyncLogPush[] = []
  connection.subscribe((push) => pushes.push(push))
  await settle()
  expect(opens).toEqual(["rw", "ro"])

  const writer = store.doc("board").createConnection()
  await writer.append(
    await appendArgs(store.doc("board"), [new Uint8Array([1])], undefined, { client: "other" })
  )
  await settle()
  expect(pushes.map((push) => push.kind)).toEqual(["entries"])
  expect(await connection.sync(head)).toMatchObject({ kind: "ok", readOnly: true })
  expect(opens).toEqual(["rw", "ro"])
  close()
})

it("tells a subscriber to read, instead of forwarding, what is written to the document created under the id it opened for another", async () => {
  // a read of blobs keeps what was opened for the first document while it is replaced
  const held = Promise.withResolvers<void>()
  const { store, first, opens, client, replace, close } = await setup((connection, n) =>
    n > 1
      ? connection
      : {
          ...connection,
          getBlobs: async (keys) => {
            await held.promise
            return connection.getBlobs(keys)
          },
        }
  )
  const root = (await headOf(first.createConnection())).root
  const connection = client.createConnection("board")
  const blobs = connection.getBlobs([root])
  await settle()
  expect(opens).toEqual(["rw"])
  await replace()
  // subscribed through it once the first document is gone: no `deleted` comes
  const pushes: StateSyncLogPush[] = []
  connection.subscribe((push) => pushes.push(push))
  await settle()

  const writer = store.doc("board").createConnection()
  await writer.append(
    await appendArgs(store.doc("board"), [new Uint8Array([1])], undefined, { client: "other" })
  )
  await settle()
  expect(pushes.map((push) => push.kind)).toEqual(["behind"])
  // nothing is decided for the new document until the subscriber reads
  expect(opens).toEqual(["rw"])
  expect(await connection.sync(head)).toMatchObject({ kind: "ok", readOnly: true })
  // and it is subscribed again, through what `access` decides for the new document
  expect(opens).toEqual(["rw", "ro"])
  await writer.append(
    await appendArgs(store.doc("board"), [new Uint8Array([2])], undefined, {
      client: "other",
      firstSeq: 2,
    })
  )
  await settle()
  expect(pushes.map((push) => push.kind)).toEqual(["behind", "entries"])
  held.resolve()
  await expect(blobs).rejects.toMatchObject({ code: "historyMismatch" })
  close()
})

it("asks `access` about the document created under the id of a deleted one only at the next call", async () => {
  const { opens, client, replace, close } = await setup()
  const connection = client.createConnection("board")
  const pushes: StateSyncLogPush[] = []
  connection.subscribe((push) => pushes.push(push))
  expect(await connection.sync(head)).toMatchObject({ kind: "ok" })
  await replace()
  await settle()
  expect(pushes.map((push) => push.kind)).toEqual(["deleted"])
  expect(opens).toEqual(["rw"])

  expect(await connection.sync(head)).toMatchObject({ kind: "ok", readOnly: true })
  expect(opens).toEqual(["rw", "ro"])
  close()
})

it("tells the other documents of an id on the socket to read when a write of a stale one is refused for its history", async () => {
  const { store, first, client, replace, close } = await setup()
  const stale = client.createConnection("board")
  expect(await stale.sync(head)).toMatchObject({ kind: "ok" })
  const staleArgs = await appendArgs(first, [new Uint8Array([1])])
  await replace()
  const other = client.createConnection("board")
  const pushes: StateSyncLogPush[] = []
  other.subscribe((push) => pushes.push(push))
  expect(await other.sync(head)).toMatchObject({ kind: "ok", readOnly: true })
  await settle()
  pushes.length = 0

  // the refusal lets go of what the pushes of the other one came through
  await expect(stale.append(staleArgs)).rejects.toMatchObject({ code: "historyMismatch" })
  await settle()
  expect(pushes.map((push) => push.kind)).toEqual(["behind"])
  expect(await other.sync(head)).toMatchObject({ kind: "ok", readOnly: true })
  const writer = store.doc("board").createConnection()
  await writer.append(
    await appendArgs(store.doc("board"), [new Uint8Array([2])], undefined, { client: "other" })
  )
  await settle()
  expect(pushes.map((push) => push.kind)).toEqual(["behind", "entries"])
  close()
})

it("tells a subscriber of an id with no document nothing when its read is answered that there is none", async () => {
  const { first, client, close } = await setup()
  await first.delete()
  const connection = client.createConnection("board")
  const pushes: StateSyncLogPush[] = []
  connection.subscribe((push) => pushes.push(push))
  expect(await connection.sync(head)).toMatchObject({ kind: "notFound" })
  expect(await connection.sync(head)).toMatchObject({ kind: "notFound" })
  await settle()
  expect(pushes).toEqual([])
  close()
})

it("opens again after a write is refused for the history it was made for", async () => {
  const { first, opens, client, replace, close } = await setup()
  const connection = client.createConnection("board")
  expect(await connection.sync(head)).toMatchObject({ kind: "ok" })
  const stale = await appendArgs(first, [new Uint8Array([1])])
  await replace()

  const append = connection.append(stale)
  await expect(append).rejects.toMatchObject({ code: "historyMismatch" })
  expect(await connection.sync(head)).toMatchObject({ kind: "ok", readOnly: true })
  // a socket that only calls has `access` asked at each call: each is for the new document
  expect(opens).toEqual(["rw", "ro", "ro"])
  close()
})

it("asks a read again when its answer is of another document, also once the id was opened again", async () => {
  // the first read of the second one is held until another read has opened the id again
  const held = Promise.withResolvers<void>()
  let reads = 0
  const { opens, client, replace, close } = await setup((connection, n) =>
    n > 1
      ? connection
      : {
          ...connection,
          sync: async (args) => {
            reads++
            if (reads === 2) await held.promise
            return connection.sync(args)
          },
        }
  )
  const connection = client.createConnection("board")
  expect(await connection.sync(head)).toMatchObject({ kind: "ok" })
  await replace()

  const slow = connection.sync(head)
  await settle()
  expect(await connection.sync(head)).toMatchObject({ kind: "ok", readOnly: true })
  held.resolve()
  expect(await slow).toMatchObject({ kind: "ok", readOnly: true })
  // the slow read is asked again through the entry the other read opened, which is let go of
  // once it is answered: a third `access`, for the new document too
  expect(opens).toEqual(["rw", "ro", "ro"])
  close()
})

it("does not answer a first read through what was decided for the document deleted meanwhile", async () => {
  // `access` decides for the first document, which is replaced before the read reaches the store
  const decided = Promise.withResolvers<void>()
  const { opens, client, replace, close } = await setup(undefined, decided.promise)
  const connection = client.createConnection("board")
  const read = connection.sync(head)
  await settle()
  expect(opens).toEqual(["rw"])
  await replace()
  decided.resolve()

  expect(await read).toMatchObject({ kind: "ok", readOnly: true })
  expect(opens).toEqual(["rw", "ro"])
  close()
})

it("does not raise the version the document created under the id requires through what was decided for the deleted one", async () => {
  const decided = Promise.withResolvers<void>()
  const { store, opens, client, replace, close } = await setup(undefined, decided.promise)
  const connection = client.createConnection("board")
  const read = connection.sync({ ...head, version: 2, write: true })
  await settle()
  await replace()
  decided.resolve()

  // asked again through a connection that may only read, which raises nothing
  expect(await read).toMatchObject({ kind: "ok", readOnly: true })
  expect(opens).toEqual(["rw", "ro"])
  expect(await storedHead(store.doc("board"))).toMatchObject({ requiredVersion: 1 })
  close()
})

it("does not answer a first read through what was decided while there was no document", async () => {
  const decided = Promise.withResolvers<void>()
  const { first, opens, client, close, store } = await setup(undefined, decided.promise)
  await first.delete()
  const connection = client.createConnection("board")
  const read = connection.sync(head)
  await settle()
  expect(opens).toEqual(["rw"])
  await store.createDoc<State>({ docId: "board", initialState: { items: ["new"] } })
  decided.resolve()

  const answer = await read
  expect(answer).toMatchObject({ kind: "ok" })
  expect(opens).toEqual(["rw", "rw"])
  close()
})

it("answers a read of a missing document with the generation of the store", async () => {
  const { first, client, close, store } = await setup()
  await first.delete()
  const answer = await client.createConnection("board").sync(head)
  expect(answer).toEqual({ kind: "notFound", generation: await store.generation() })
  close()
})

it("refuses a read of blobs for the history once another document is under the id, and reads through what is decided for the new one", async () => {
  const decided = Promise.withResolvers<void>()
  const { store, first, opens, client, replace, close } = await setup(undefined, decided.promise)
  const oldRoot = (await headOf(first.createConnection())).root
  const connection = client.createConnection("board")
  const blobs = connection.getBlobs([oldRoot])
  await settle()
  await replace()
  decided.resolve()

  // not asked again: the client is told, and reads the head again
  await expect(blobs).rejects.toMatchObject({ code: "historyMismatch" })
  expect(opens).toEqual(["rw"])
  // a key of the new document is read through what was decided for it
  const newRoot = (await headOf(store.doc("board").createConnection())).root
  const [bytes] = await connection.getBlobs([newRoot])
  expect(bytes).toEqual((await store.doc("board").createConnection().getBlobs([newRoot]))[0])
  expect(bytes).not.toBeNull()
  expect(opens).toEqual(["rw", "ro"])
  close()
})

it("refuses a read of blobs, without reading, through what was decided while there was no document", async () => {
  const decided = Promise.withResolvers<void>()
  let reads = 0
  const { first, opens, client, close, store } = await setup(
    (connection) => ({
      ...connection,
      getBlobs: (keys) => {
        reads++
        return connection.getBlobs(keys)
      },
    }),
    decided.promise
  )
  await first.delete()
  const connection = client.createConnection("board")
  const blobs = connection.getBlobs(["k"])
  await settle()
  await store.createDoc<State>({ docId: "board", initialState: { items: ["new"] } })
  decided.resolve()

  await expect(blobs).rejects.toMatchObject({ code: "historyMismatch" })
  expect(reads).toBe(0)
  expect(opens).toEqual(["rw"])
  close()
})

it("refuses a read of blobs when another document is under the id once the blobs were read", async () => {
  // the document is replaced while the first read of its blobs is in course
  let replacing: Promise<void> | undefined
  const { first, client, replace, close } = await setup((connection, n) =>
    n > 1
      ? connection
      : {
          ...connection,
          getBlobs: async (keys) => {
            const blobs = await connection.getBlobs(keys)
            replacing ??= replace()
            await replacing
            return blobs
          },
        }
  )
  const root = (await headOf(first.createConnection())).root
  const connection = client.createConnection("board")

  // what was read is of the document deleted meanwhile: not given as the one under the id
  await expect(connection.getBlobs([root, "missing"])).rejects.toMatchObject({
    code: "historyMismatch",
  })
  close()
})
