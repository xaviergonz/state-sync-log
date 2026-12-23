# state-sync-log

A **server-ordered, validated state synchronization library**: a server that never reads the data
puts opaque transactions in one order, and every client replays that log through the same
validation rules, so all of them accept and reject the same transactions, offline edits included.

A pnpm + Turborepo monorepo. The main package is `packages/state-sync-log`; the bindings for MobX,
mobx-keystone and React are in the other `packages/`, and `apps/websocket-example` is a whole
application.

## Where to read

- [docs/README.md](docs/README.md): the public API, page by page.
- [algorithm.md](algorithm.md): the design. It is long: read "How it works" and the section of what
  you touch, not the whole.

  | You touch | Section |
  | --- | --- |
  | `src/store/`, `src/sqlite/`, the connection contract, `src/protocol/` | 1 |
  | `src/ops/`, `src/encoding/`, the value domain | 2 |
  | Replay, `src/validation/`, the optimistic view | 3 |
  | The outbox, receipts, expiry, discarded work | 4 |
  | Commits, heads, restored stores | 5 |
  | Local persistence | 6 |
  | Versions and migrations | 7 |
  | The states of `StateSyncLogDoc` | 8 |
- Before proposing an improvement or reporting a limit as a bug: [section 11](algorithm.md#11-accepted-limits)
  (accepted limits).

## Commands

From the root:

- `pnpm -w check`: lint and format (Biome). Run it before finishing a task.
- `pnpm -w typecheck`: every package and app, and their tests.
- `pnpm -w test`: every test. `pnpm -w lib:test`: only the main package. `pnpm -w lib:fuzz`: only its
  fuzz tests, whose seeds are new each time (when one fails, use the `fuzz-failure` skill).
- `pnpm --filter state-sync-log exec vitest run test/chunks/editCost.test.ts`: one test file.

## Rules of the code

- **`src/doc/` is synchronous.** `StateSyncLogDoc` and its parts are event handlers; what takes time
  goes through `src/doc/drivers.ts`. No `async`, `await`, `.then`/`.catch`/`.finally` or direct calls
  to the connection or the persistence outside it and the promises given to the application
  (`load`, `whenLoaded`, `commit`). `test/doc/waits.test.ts` checks it.
- **Every client reaches the same decision.** Anything that decides an outcome (replay, ops,
  validation) is deterministic and depends only on the log, the head and the version. A change of
  the chunk texts or roots is a new `CODEC_ID` (`test/chunks/chunkFixtures.test.ts`).
- **What the server may know.** Never the validator, the data or the migrations: those are the
  application's. The protocol (client ids, sequence numbers, receipts, versions) it may know and
  use. Keep its memory and CPU low.
- **Errors.** What a correct program can meet is a `StateSyncLogError`; misuse by the calling code
  is a `TypeError`. A validator rejects with `failValidation`; anything else it throws is a
  `validatorFault`.
- **No barrels.** Import from the file that defines the symbol. Only the entry points at the root of
  `src/` re-export, and `test/sourceLayout.test.ts` checks the layers below them.
- **No backward compatibility.** The library is alpha: a change of the public API, the wire protocol
  or a storage contract is not a cost to weigh or to ask about. Update everything that uses it (the
  `api-change` skill).
- Keep changes small and focused, with no speculative abstractions and no new dependencies unless
  necessary. `unknown` over `any`.
- Never edit or import what is generated (`dist/`, `api-docs/`, `coverage/`, and the `README.md`,
  `LICENSE` and `CHANGELOG.md` copied into `packages/`, except the READMEs of the bindings).

## Tests

- A bug fix comes with a test in the folder of its topic under `packages/state-sync-log/test/`. See
  it fail without the fix, then run the whole suite.
- Name files and tests by what they prove, with no tracking codes (`F65`, `H1`).
- To change a copy of a state as a plain expectation, clone it with `JSON.parse(JSON.stringify(state))`.
  States share subtrees and `structuredClone` keeps them shared, so a change shows in two places.

## Docs

- What users see goes in `docs/`, the README of its package and `CHANGELOG.md` (under "Unreleased").
- In the examples of docs, READMEs and JSDoc, every `if` and `else` has braces.

## Git and releases

Don't commit, change branches, touch the stashes, bump versions or publish unless asked.
