import { expect, it } from "vitest"
import { applyOps, createOps, setIf, setIfMissing } from "../../src/index"

it("setIfMissing and setIf take a key named as a method of Object as missing", () => {
  const base = { byKey: {} as Record<string, string[]> }
  let returned: unknown
  const res1 = createOps(base, (d) => {
    returned = Array.isArray(setIfMissing(() => d.byKey["toString"], ["first"]))
  })
  // what it gives back is the list, to go on with: `.push(x)`
  expect(returned).toBe(true)
  expect(res1.nextState).toEqual({ byKey: { toString: ["first"] } })
  expect(applyOps(base, res1.ops)).toEqual(res1.nextState)

  const res2 = createOps(base, (d) => {
    setIf(() => d.byKey["toString"], "present", ["x"])
  })
  expect(res2.nextState).toEqual({ byKey: {} })
  expect(applyOps(base, res2.ops)).toEqual(res2.nextState)
})
