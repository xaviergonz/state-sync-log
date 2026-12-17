import { expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { infoOf, merkleRoot } from "../../src/encoding/chunkTree"
import { applyOps, StateSyncLogDoc } from "../../src/index"
import { applyOpsCopyOnWrite } from "../../src/ops/applyOps"
import { copyOriginOf } from "../../src/ops/copyOrigin"
import { plainOf } from "../../src/ops/wideObject"
import { createTestStore, expectSameAsFresh, leafGroupsOf as leavesOf } from "../utils"

// The copies of arrays that ops make are noted as copies, so that hashing one takes the leaf
// groups of the array it was made from instead of hashing it whole.

/** How many leaves of `after` were made, and not taken from `before`. */
function made(before: StateSyncLogJSONValue[], after: StateSyncLogJSONValue[]): number {
  const kept = new Set(leavesOf(before))
  return leavesOf(after).filter((leaf) => !kept.has(leaf)).length
}

type State = { list: StateSyncLogJSONValue[] }

/** A list of 20,000 items, two of which hold an object of very many keys. */
function bigState(): State {
  const many = (n: number) =>
    Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`k${i}`, n + i]))
  return {
    list: Array.from(
      { length: 20_000 },
      (_, i): StateSyncLogJSONValue => (i % 10_000 === 5 ? { many: many(i) } : { id: i })
    ),
  }
}

it("a list copied by ops is hashed from the list it was copied from", () => {
  const before = bigState()
  merkleRoot(before)
  const after = applyOps(before, [
    { kind: "splice", path: ["list"], index: 3, deleteCount: 1, inserts: [{ id: -1 }] },
  ])
  expectSameAsFresh(after)
  expect(made(before.list, after.list)).toBeLessThanOrEqual(2)
})

it("a list that holds a wide object is hashed, as plain, from the plain list before it", () => {
  const before = bigState()
  merkleRoot(before)
  // with wide objects, as a replay makes them, and then plain, as a batch leaves the state
  const { state } = applyOpsCopyOnWrite(
    before,
    [
      { kind: "set", path: ["list", 5, "many"], key: "k7", value: -7 },
      { kind: "set", path: ["list"], key: 12_000, value: { id: -12 } },
    ],
    true,
    true
  )
  const after = plainOf(state)
  expect(after.list).not.toBe(state.list)
  expectSameAsFresh(after)
  expect(made(before.list, after.list)).toBeLessThanOrEqual(4)
})

it("the list a commit hashes after a replay is known to come from the one it hashed before", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: bigState() })
  const doc = await StateSyncLogDoc.load<State>({
    autoCommit: false,
    connection: sd.createConnection(),
  })
  try {
    doc.emit([{ kind: "set", path: ["list", 5, "many"], key: "k1", value: 1 }])
    await doc.commit()
    const first = doc.getSyncedState().list
    expect(infoOf(first).wide).not.toBeNull()

    doc.emit([{ kind: "set", path: ["list", 5, "many"], key: "k2", value: 2 }])
    doc.emit([{ kind: "splice", path: ["list"], index: 0, deleteCount: 0, inserts: [{ id: -1 }] }])
    doc.emit([{ kind: "set", path: ["list"], key: 15_000, value: { id: -2 } }])
    await doc.commit()
    const second = doc.getSyncedState().list
    expect(copyOriginOf(second)).toBe(first)
    expect(made(first, second)).toBeLessThanOrEqual(6)
    expect((await sd.readCommittedState()).state).toEqual(doc.getSyncedState())
  } finally {
    doc.dispose()
  }
})
