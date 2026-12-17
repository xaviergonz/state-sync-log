import { Model, model, tProp, types } from "mobx-keystone"
import { expect, it } from "vitest"
import { applyOpsToTree } from "../src/treeOps"

@model("largeSplice/Numbers")
class Numbers extends Model({
  items: tProp(types.array(types.number), () => []),
}) {}

// through the binding this did not show: it fell back to building the tree again
it("a splice of 1,000,000 items is applied to the tree as it is", () => {
  const root = new Numbers({})
  const inserts = Array.from({ length: 1_000_000 }, (_, i) => i)
  applyOpsToTree(
    [{ kind: "splice", path: ["items"], index: 0, deleteCount: 0, inserts, removed: [] }],
    {
      root,
      pool: null,
      change: (_path, _key, run) => run(),
      onModelCreated() {},
    }
  )
  expect(root.items.length).toBe(1_000_000)
  expect(root.items[999_999]).toBe(999_999)
})
