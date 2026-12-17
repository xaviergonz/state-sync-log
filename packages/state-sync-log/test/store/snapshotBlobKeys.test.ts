import { expect, it } from "vitest"
import { decodeDocSnapshot, encodeDocSnapshot } from "../../src/encoding/docSnapshot"

it("keeps in a snapshot a chunk under any key, also one that looks like a mark of the frame", () => {
  const head = {
    headVersion: 1,
    version: 1,
    through: 0,
    lastIndex: 0,
    requiredVersion: 1,
    root: "$b",
    codecId: "x",
  }
  // a client chooses the keys of what it puts: nothing says they are hashes
  for (const key of ["$b", "$e", "$w", "__proto__"]) {
    const blobs = [{ key, bytes: new Uint8Array([1, 2, 3]) }]
    const snapshot = decodeDocSnapshot(encodeDocSnapshot({ docId: "d", head, blobs, entries: [] }))
    expect(snapshot.blobs).toEqual(blobs)
  }
})
