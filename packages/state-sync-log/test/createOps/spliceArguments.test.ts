import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"

type State = { list: number[] }
const cases: [string, (list: number[]) => void, number[]][] = [
  ["splice(-1, 1)", (l) => void l.splice(-1, 1), [0, 1, 2]],
  ["splice(-2)", (l) => void l.splice(-2), [0, 1]],
  ["splice(-1, 0, 9)", (l) => void l.splice(-1, 0, 9), [0, 1, 2, 9, 3]],
  ["splice(1, -1, 7)", (l) => void l.splice(1, -1, 7), [0, 7, 1, 2, 3]],
  ["splice(0, undefined, 7)", (l) => void (l.splice as any)(0, undefined, 7), [7, 0, 1, 2, 3]],
  ["splice()", (l) => void (l.splice as any)(), [0, 1, 2, 3]],
]
for (const [name, recipe, expected] of cases) {
  it(`update with list.${name}`, async () => {
    const store = new StateSyncLogStore()
    store.dispose()
    const storeDoc = await store.createDoc<State>({ initialState: { list: [0, 1, 2, 3] } })
    const doc = await StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    // what the native method does to a plain array
    const native = [0, 1, 2, 3]
    recipe(native)
    expect(native).toEqual(expected)
    update(() => {
      recipe(draft(doc).list)
    })
    expect(doc.getState().list).toEqual(expected)
    doc.dispose()
  })
}
