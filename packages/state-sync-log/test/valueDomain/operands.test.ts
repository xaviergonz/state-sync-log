import { expect, it } from "vitest"
import { applyOps, createOps, increment, StateSyncLogDoc, StateSyncLogStore } from "../../src/index"

it("the operands of setIf and add are held to the value domain, and emit agrees with applyOps on depth", async () => {
  expect(() =>
    applyOps({ n: 5 }, [
      { kind: "setIf", path: [], key: "n", if: { "<": Number.POSITIVE_INFINITY }, value: 10 },
    ])
  ).toThrow()

  expect(() =>
    applyOps({ n: -10 }, [{ kind: "add", path: [], key: "n", by: Number.MAX_SAFE_INTEGER + 1 }])
  ).toThrow()

  const deep: Record<string, unknown> = {}
  let cur = deep
  const path: string[] = []
  for (let i = 0; i < 1023; i++) {
    const next: Record<string, unknown> = {}
    cur.a = next
    cur = next
    path.push("a")
  }
  cur.v = 1
  const op = { kind: "setIf" as const, path, key: "v", if: { "<": 5 } as const, value: 2 }
  expect(() => applyOps(deep, [op])).not.toThrow()

  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: deep })
  const doc = await StateSyncLogDoc.load({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  try {
    expect(() => doc.emit([op])).not.toThrow()
  } finally {
    doc.dispose()
    store.dispose()
  }
})

it("an item key and the amount of increment are held to the value domain too", () => {
  // -0 is not a number of the value domain: as a key it is refused, not taken for 0
  expect(() =>
    applyOps({ list: [{ id: 0, x: 1 }] }, [
      { kind: "set", path: ["list", { id: -0 }], key: "x", value: 2 },
    ])
  ).toThrow()

  expect(() =>
    createOps({ n: 1 }, (draft) => {
      increment(() => draft.n, Number.MAX_SAFE_INTEGER + 3)
    })
  ).toThrow("increment()")
})
