import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

// How the source is laid out: the root of `src` holds the entry points alone, and the layers
// below them import only downwards.

const src = fileURLToPath(new URL("../src/", import.meta.url))

/** The `.ts` files under `dir`, as paths from `src`. */
function filesUnder(dir: string): string[] {
  return readdirSync(join(src, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(dir, name))
}

/** What the file at `file` (a path from `src`) imports, as paths from `src`. */
function importsOf(file: string): string[] {
  const code = readFileSync(join(src, file), "utf8")
  return [...code.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]*)"/g)].map((match) =>
    relative(src, resolve(dirname(join(src, file)), match[1]))
  )
}

/** The imports of the files under `dirs` that go into `into`, as `file -> import`. */
function importsInto(dirs: readonly string[], into: string): string[] {
  return dirs.flatMap((dir) =>
    filesUnder(dir).flatMap((file) =>
      importsOf(file)
        .filter((path) => path === into || path.startsWith(`${into}/`))
        .map((path) => `${file} -> ${path}`)
    )
  )
}

it("the root of src holds only the seven entry files", () => {
  const files = readdirSync(src, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
  expect(files).toEqual([
    "ephemeral.ts",
    "index.ts",
    "indexeddb.ts",
    "protocol.ts",
    "sqlite.ts",
    "undo.ts",
    "websocket.ts",
  ])
})

it("the ops import nothing from the encoding", () => {
  expect(filesUnder("ops").length).toBeGreaterThan(3)
  expect(importsInto(["ops"], "encoding")).toEqual([])
})

it("the layers under the state import nothing from it", () => {
  const layers = ["doc", "validation", "createOps", "ops", "encoding", "contracts", "utils"]
  expect(importsInto(layers, "state")).toEqual([])
  // the check sees imports: the document does import from the validation
  expect(importsInto(["doc"], "validation").length).toBeGreaterThan(0)
})
