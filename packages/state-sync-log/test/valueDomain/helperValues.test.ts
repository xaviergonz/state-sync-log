import { expect, it } from "vitest"
import { createOps, type StateSyncLogJSONValue, setList } from "../../src/index"
import { cloneOps } from "../../src/ops/valueDomain"

const codeOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return "no error"
}

type State = { list: StateSyncLogJSONValue[]; map: { [key: string]: StateSyncLogJSONValue } }
const state = (): State => ({ list: [], map: {} })
/** What `update` does with a recipe: its ops, checked against the value domain. */
const update = (recipe: (draft: State) => void) => cloneOps(createOps(state(), recipe).ops)

it("a helper refuses what is not plain data, as an assignment does", () => {
  const date = new Date(0)
  const assigned = codeOf(() =>
    update((draft) => {
      draft.map.when = { at: date } as never
    })
  )
  expect(assigned).toBe("invalidValue")
  // it was copied as an empty object, and written to the log as one
  const added = codeOf(() =>
    update((draft) => {
      setList(draft.list).add({ at: date } as never)
    })
  )
  expect(added).toBe("invalidValue")
})

it("a property that is undefined is not there, in a helper as in an assignment", () => {
  const assigned = createOps(state(), (draft) => {
    draft.map.task = { title: "a", note: undefined } as never
  })
  expect(Object.keys(assigned.nextState.map.task as object)).toEqual(["title"])

  const added = createOps(state(), (draft) => {
    setList(draft.list).add({ title: "a", note: undefined } as never)
  })
  expect(Object.keys(added.nextState.list[0] as object)).toEqual(["title"])
  expect(added.ops).toEqual([{ kind: "addToSet", path: ["list"], value: { title: "a" } }])
})
