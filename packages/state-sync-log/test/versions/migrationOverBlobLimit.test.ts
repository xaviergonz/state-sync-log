import { expect, it } from "vitest"
import { StateSyncLogStore } from "../../src/index"
import { loadDoc, settle, storedHead } from "../utils"

type State = { n: number; big?: string }

// A long string is stored in pieces of about 4 KB (algorithm.md, Long strings), so a string
// longer than the largest blob the store takes is committed like any other.

const big = Array.from({ length: 300_000 }, (_, i) => `line ${i} of the migrated text\n`)
  .join("")
  .slice(0, 9 * 1024 * 1024)

it("a migration that writes a string longer than a blob upgrades the document", async () => {
  expect(big.length).toBe(9 * 1024 * 1024)
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })

  const uploaded: number[] = []
  const connection = storeDoc.createConnection()
  const { putBlobs } = connection
  connection.putBlobs = (args) => {
    for (const { bytes } of args.blobs) uploaded.push(bytes.length)
    return putBlobs(args)
  }
  const doc = await loadDoc<State>({
    version: 2,
    migrations: {
      2: (draft) => {
        draft.big = big
      },
    },
    connection,
  })
  await expect.poll(async () => (await storedHead(storeDoc))?.version, { timeout: 6000 }).toBe(2)
  expect(doc.getStatus().stopped).toBe(null)

  // no blob is anywhere near the limit of 8 MiB: the string went up in pieces
  expect(uploaded.length).toBeGreaterThan(1000)
  expect(Math.max(...uploaded)).toBeLessThan(64 * 1024)

  // a client that loads the document reads the string back from its pieces
  const reader = await loadDoc<State>({ version: 2, connection: storeDoc.createConnection() })
  expect(reader.getState().big === big).toBe(true)
  await settle()
})
