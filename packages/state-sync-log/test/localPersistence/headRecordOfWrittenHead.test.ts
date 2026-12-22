import { expect, it } from "vitest"
import { DiskDriver, Inputs } from "../../src/doc/drivers"
import { LocalCopy } from "../../src/doc/localCopy"
import { localHeadKey } from "../../src/doc/localRecords"
import { MemoryLocalPersistence } from "../utils"

it("writes a head with what its record said last, whatever a later head without state says", async () => {
  const persistence = new MemoryLocalPersistence()
  const inputs = new Inputs()
  const copy = new LocalCopy(new DiskDriver(persistence, "doc", inputs), {
    input: (run) => inputs.handle(run),
    history: () => "g/k",
    reportFault: (fault) => {
      throw new Error(`unexpected fault: ${fault.kind}`)
    },
    disposed: () => false,
    fenced: () => false,
  })
  const record = (text: string) => new TextEncoder().encode(text)

  // in one batch: a head with its state, what its record says after that (the server changed
  // what this client may do), and a later head that was taken without its state
  copy.queue({
    kind: "head",
    version: 2,
    through: 4,
    bytes: record("head 2"),
    state: { root: { n: 1 }, keys: new Set() },
  })
  copy.queue({
    kind: "head",
    version: 2,
    through: 4,
    bytes: record("head 2, read only"),
    state: null,
  })
  copy.queue({ kind: "head", version: 3, through: 6, bytes: record("head 3"), state: null })
  await new Promise<void>((resolve) => copy.whenPersisted(() => resolve()))

  const heads = (await persistence.load("doc")).filter(({ key }) => key.startsWith("h/"))
  expect(heads.map(({ key }) => key)).toEqual([localHeadKey("g/k", 2)])
  expect(new TextDecoder().decode(heads[0].bytes)).toBe("head 2, read only")
})
