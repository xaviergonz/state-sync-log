import { expect, it } from "vitest"
import { applyOps, createOps } from "../../src/index"

it("rejects non-canonical array indices so draft state never diverges from ops", () => {
  const base = { list: [1, 2, 3] }
  for (const bad of ["", "   ", "01", " 1 ", "-0", "1e1", "1.0", "4294967295"]) {
    expect(() =>
      createOps(base, (draft) => {
        ;(draft.list as unknown as Record<string, number>)[bad] = 99
      })
    ).toThrow(/array indices/)
  }

  const { nextState, ops } = createOps(base, (draft) => {
    draft.list[1] = 42
    draft.list[3] = 7
  })
  expect(applyOps(base, ops)).toEqual(nextState)
  expect(nextState).toEqual({ list: [1, 42, 3, 7] })
})
