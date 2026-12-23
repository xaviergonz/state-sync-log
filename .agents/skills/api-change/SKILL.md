---
name: api-change
description: What to update when the public API of state-sync-log or of its bindings changes, so that types, docs, examples and bindings stay in step. Use when adding, renaming, removing or changing the behaviour of anything exported from the packages (an option, a method, a type, an error code, an entry point), or of the connection, protocol or storage contracts. Not for internal changes nobody outside src/ can see.
---

# Changing the API

There are no users to keep compatible with: change it outright, with no aliases or deprecated
versions. The cost is in what already uses it.

## Design it by using it

Write the new API as real TypeScript and judge it in code that runs, before polishing it. These are
the usages that find the problems prose does not:

- `apps/websocket-example`: a whole application, with real sockets and a browser test.
- `packages/mobx-keystone-state-sync-log`: a binding that needs most of the API.
- `packages/react-state-sync-log` and `packages/mobx-state-sync-log`.

If one of them gets longer or needs a cast, the API is what is wrong. When you report, say what each
of them showed.

## What to update

Search for the old name in the whole repo, markdown included. Then, for what applies:

| | |
| --- | --- |
| The JSDoc of the symbol | It is what the editor shows |
| `src/index.ts`, or the entry point it belongs to | A type the user has to name is exported too |
| `test/publicTypes.test.ts` | If what changed is a type |
| The page of `docs/`, and its test in `test/tutorial.test.ts` | Each example of the docs is mirrored there: change both |
| The root `README.md`, and `test/readme.test.ts` | If it is in the quick start, the entries or the gotchas |
| The README of each binding | If what they use or offer changed |
| `docs/README.md` | A new page, entry point or piece |
| `docs/10-errors.md` | A new error code, fault or stop reason, or a new misuse that throws |
| `docs/11-custom-transport-and-storage.md`, `test/storeStorageContract.ts`, `test/localPersistenceContract.ts` | If a contract changed: what an adapter must do goes in the page and in the suite |
| `algorithm.md` | If the change is of the design and not only of its surface: the section, the defaults (10) and the limits (11) |
| `CHANGELOG.md` | Under "Unreleased" |

A new entry point also goes in `exports` and `build-docs` of `package.json`, the build configuration
and `test/sourceLayout.test.ts`. A change of the messages raises the version of the protocol.

In the examples, every `if` and `else` has braces.

## Check

`pnpm -w typecheck`, `pnpm -w test` and `pnpm -w check`. The type check includes the example and the
bindings, so it finds the usages that were missed; nothing checks the markdown, so read the
examples you changed against the code.
