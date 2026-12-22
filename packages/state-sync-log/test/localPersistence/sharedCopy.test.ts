import { describe, expect, it } from "vitest"
import { decodeLocalHead } from "../../src/doc/localRecords"
import {
  draft,
  StateSyncLogDoc,
  type StateSyncLogDocOptions,
  type StateSyncLogLocalWriteRequest,
  update,
} from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence, settle } from "../utils"

type State = { n: number; section: { i: number; text: string }[] }

const initialState: State = {
  n: 0,
  section: Array.from({ length: 3000 }, (_, i) => ({ i, text: `item ${i}` })),
}

/** A persistence whose next write can be held. */
class GatedPersistence extends MemoryLocalPersistence {
  gate: Promise<void> | null = null

  override async write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    const { gate } = this
    this.gate = null
    if (gate) {
      await gate
    }
    await super.write(docId, request)
  }
}

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const persistence = new GatedPersistence()
  const open = (options: Partial<StateSyncLogDocOptions<State>> & { online?: boolean } = {}) => {
    const { online = true, ...rest } = options
    const connection = flakyConnection(storeDoc)
    connection.setOnline(online)
    return StateSyncLogDoc.load<State>({
      connection,
      persistence,
      autoCommit: false,
      ...rest,
    } as StateSyncLogDocOptions<State>)
  }
  const records = () => persistence.docs.get(storeDoc.docId)!
  const keys = (prefix: string) =>
    persistence.keys(storeDoc.docId).filter((key) => key.startsWith(prefix))
  const headKey = () => keys("h/")[0]
  /** A chunk of the head that is not its root: its parent stays on disk. */
  const childChunk = () => {
    const { root } = decodeLocalHead(records().get(headKey())!)!
    return keys("c/").find((key) => key !== `c/${root}`)!
  }
  const damage = (damaged: string[]) => {
    for (const key of damaged) {
      records().set(key, new Uint8Array([1, 2, 3]))
    }
  }
  const bump = async (doc: StateSyncLogDoc<State>, times: number) => {
    for (let i = 0; i < times; i++) {
      update(() => {
        draft(doc).n++
      })
    }
    await doc.whenSynced()
    await settle()
    await doc.whenPersisted()
  }
  const first = await open()
  await first.whenPersisted()
  first.dispose()
  expect(keys("c/").length).toBeGreaterThan(3)
  const history = persistence.histories(storeDoc.docId)[0]
  return {
    storeDoc,
    persistence,
    open,
    records,
    keys,
    headKey,
    childChunk,
    damage,
    bump,
    history,
  }
}

const v2 = { version: 2 }

describe("a head on disk that cannot be read is written again, whole", () => {
  it("when it lacks a chunk", async () => {
    const { open, records, childChunk } = await setup()
    expect(records().delete(childChunk())).toBe(true)
    // the head is still the one that was there: it is written all the same
    const online = await open()
    await online.whenPersisted()
    online.dispose()
    const offline = await open({ online: false })
    expect(offline.getSyncedState()).toEqual(initialState)
  })

  it("when its record cannot be read", async () => {
    const { open, damage, headKey } = await setup()
    damage([headKey()])
    const online = await open()
    await online.whenPersisted()
    online.dispose()
    const offline = await open({ online: false })
    expect(offline.getSyncedState()).toEqual(initialState)
  })

  it("and what was unsent stays", async () => {
    const { open, damage, headKey, keys } = await setup()
    const editor = await open({ online: false })
    update(() => {
      draft(editor).n = 7
    })
    await editor.whenPersisted()
    editor.dispose()
    damage([headKey()])
    await expect(open({ online: false })).rejects.toMatchObject({ code: "unavailable" })
    await settle()
    expect(keys("h/")).toEqual([])
    expect(keys("c/")).toEqual([])
    expect(keys("o/")).toHaveLength(1)
    const online = await open()
    await online.whenSynced()
    expect(online.getSyncedState().n).toBe(7)
  })
})

describe("the local copy is nobody's", () => {
  it("is opened without the network by code newer than the one that wrote it", async () => {
    const { open, bump, keys, history } = await setup()
    const old = await open()
    await bump(old, 3)
    old.dispose()
    expect(keys("e/")).toEqual([1, 2, 3].map((i) => `e/${history}/${i}`))

    const offline = await open({ ...v2, online: false })
    expect(offline.getState().n).toBe(3)
  })

  it("keeps one head, the latest, and the entries after it", async () => {
    const { open, bump, keys, history } = await setup()
    const doc = await open()
    await bump(doc, 100)
    await doc.commit()
    await doc.whenPersisted()
    await bump(doc, 2)
    expect(keys("h/")).toEqual([`h/${history}/2`])
    expect(keys("e/")).toEqual([101, 102].map((i) => `e/${history}/${i}`))
    doc.dispose()
    const offline = await open({ online: false })
    expect(offline.getSyncedState().n).toBe(102)
  })

  it("is not taken back to an earlier head by a tab that writes late", async () => {
    const { open, keys, records, persistence, history } = await setup()
    const late = await open()
    await late.whenPersisted()
    // its next head is still being written when another tab leaves a later one
    let release = () => {}
    persistence.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    for (let i = 0; i < 70; i++) {
      update(() => {
        draft(late).n++
      })
    }
    await late.whenSynced()
    await late.commit()
    await settle()
    const head = keys("h/")[0]
    const later = `h/${history}/9`
    records().set(later, records().get(head)!)
    records().delete(head)
    release()
    await settle()
    await late.whenPersisted()
    expect(keys("h/")).toEqual([later])
    late.dispose()
  })

  it("writes a later head it took in place off the stride, with the state it fetched", async () => {
    const { open, bump, keys, history, storeDoc } = await setup()
    const doc = await open()
    await bump(doc, 10)
    // another client stays at 10, and commits there once this one is past it
    const inner = storeDoc.createConnection()
    const other = await StateSyncLogDoc.load<State>({
      connection: { ...inner, subscribe: () => () => {} },
      autoCommit: false,
    })
    await bump(doc, 2)
    await other.commit({ force: true })
    await settle()
    await doc.whenPersisted()
    expect((doc as unknown as { canon: { headVersion: number } }).canon.headVersion).toBe(2)
    // off the stride and behind this client: its state was fetched to take it, and is written
    expect(keys("h/")).toEqual([`h/${history}/2`])
    expect(keys("e/")).toHaveLength(2)
    doc.dispose()
    other.dispose()
    const offline = await open({ online: false })
    expect(offline.getSyncedState().n).toBe(12)
  })

  it("leaves the chunks alone while there is a head of another history", async () => {
    const { open, bump, keys, records, headKey } = await setup()
    const before = keys("c/")
    const doc = await open()
    await bump(doc, 70)
    // as a tab that is still on a history the store no longer has would leave it
    records().set("h/other/k/1", records().get(headKey())!)
    await doc.commit()
    await doc.whenPersisted()
    for (const key of before) {
      expect(keys("c/")).toContain(key)
    }
    doc.dispose()
  })
})
