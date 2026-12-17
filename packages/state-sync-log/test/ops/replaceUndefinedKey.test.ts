import { expect, it } from "vitest"
import {
  createOps,
  draft,
  replace,
  StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"

it("replace with a key that is undefined in the target leaves that key out", async () => {
  const base: { a?: number; b: number } = { b: 1 }
  const { ops } = createOps(base, (d) => {
    replace(d, { a: undefined, b: 2 })
  })
  expect(ops).not.toContainEqual({ kind: "set", path: [], key: "a", value: undefined })

  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: base })
  const doc = await StateSyncLogDoc.load({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  try {
    update(() => {
      replace(draft(doc), { a: undefined, b: 2 })
    })
    expect(doc.getState()).toEqual({ b: 2 })
  } finally {
    doc.dispose()
    store.dispose()
  }
})
