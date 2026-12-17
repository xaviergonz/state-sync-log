# Instructions for state-sync-log

This repository is a pnpm workspace + Turborepo monorepo. The main deliverable is the `state-sync-log` package under `packages/state-sync-log`, alongside optional MobX bindings (`packages/mobx-state-sync-log`, `packages/mobx-keystone-state-sync-log`), React hooks (`packages/react-state-sync-log`) and an end-to-end demo (`apps/websocket-example`).

## Overview

`state-sync-log` is a **server-ordered, validated state synchronization library**. A data-blind server orders opaque transaction bytes in a log, holds one compare-and-swap head pointer, and stores content-addressed state chunks. Every client replays the log deterministically through the same validation rules, accepting and rejecting the exact same transactions — including optimistic offline edits.

For the complete design and accepted limits, read [algorithm.md](algorithm.md) and [docs/README.md](docs/README.md).

## Repository Structure

- `packages/state-sync-log/src`: core library source with 7 entry points:
  - `src/index.ts` — `StateSyncLogDoc`, `StateSyncLogStore`, `createOps`, ops, validation helpers.
  - `src/protocol.ts` — binary framing RPC protocol (`StateSyncLogProtocolClient`, `StateSyncLogProtocolServer`).
  - `src/websocket.ts` — reconnecting WebSocket transport (`StateSyncLogWebSocketClient`, `StateSyncLogWebSocketServer`, `backoff`).
  - `src/indexeddb.ts` — browser IndexedDB local persistence.
  - `src/sqlite.ts` — `node:sqlite` store storage and local persistence.
  - `src/undo.ts` — the undo and redo manager (`createUndoManager`, `withoutUndo`).
  - `src/ephemeral.ts` — what is shared but never saved, such as cursors (`ephemeralState`).
- `packages/state-sync-log/test`: Vitest test suite organized by topic (`chunks/`, `commit/`, `createOps/`, `deletion/`, `discard/`, `doc/`, `ephemeral/`, `fuzz/`, `localPersistence/`, `ops/`, `protocol/`, `restore/`, `state/`, `store/`, `undo/`, `validation/`, `valueDomain/`, `versions/`, `websocket/`).
- `packages/mobx-state-sync-log`: zero-copy MobX observable mirror (`createStateSyncLogObservable`).
- `packages/mobx-keystone-state-sync-log`: two-way `mobx-keystone` model tree binding (`stateSyncLogMobxKeystoneLoader`).
- `packages/react-state-sync-log`: React hooks (`useStateSyncLogDoc`, `useStateSyncLogState`, `useStateSyncLogStatus`), tested against React 19 and 18 (`react18/` only holds React 18).
- `apps/websocket-example`: shared todo-list app using WebSocket + IndexedDB + SQLite.
- Root-level `README.md`, `LICENSE`, `CHANGELOG.md` are copied into packages during builds.

## Tech Stack

- **Language**: TypeScript (strict, shared `tsconfig.base.json`).
- **Build**: Vite + `vite-plugin-dts` (outputs ESM `.mjs` + CJS `.cjs` + `.d.ts`).
- **Testing**: Vitest.
- **Lint/Format**: Biome.
- **Monorepo**: pnpm workspaces + Turborepo.
- **Runtime dependencies** (`state-sync-log`): `nanoid` only.

## Key Architectural Invariants

Keep these invariants intact when changing code:
- **Synchronous document state machine (`src/doc/`)**: `StateSyncLogDoc` and its parts in `src/doc/` are synchronous event handlers driven by three async drivers in `src/doc/drivers.ts` (`Inputs`, `ChunksDriver`, `DiskDriver`). **Never introduce `async`, `await`, `.then`/`.catch`/`.finally`, or direct `connection`/`persistence` calls in `src/doc/`** outside `drivers.ts` and the three public promise faces (`load`, `whenLoaded`, `commit`). Enforced by `test/doc/waits.test.ts`.
- **Operations & Value Domain (`src/ops/`)**: Strict JSON only (no `undefined`, array holes, `NaN`, `±Infinity`, `-0`, unsafe integers, `__proto__`, keys > 4096 chars, depth > 1024). Copy-on-write replay with optional `wideObject` optimization for objects >= 1024 keys.
- **Draft API (`src/createOps/`)**: Proxy-based eager operation recording (`createOps`, `recordOps`, `keyedList`, `orderedMap`, `setList`, `sortList`, `reconcile`, `replace`, `expectUnchanged`, `setIf`, `setIfMissing`, `increment`).
- **Validation (`src/validation/`)**: Deterministic `validate(state, { previous })` functions that reject by throwing `failValidation(...)` (`StateSyncLogError("validation")`), with read-tracked memoization (`memoValidation`, `trackedValidator`). Any other throw is a `validatorFault`.
- **Store & Storage (`src/store/`, `src/sqlite/`)**: Data-blind server contract (`StateSyncLogStore`, `StateSyncLogStoreStorage`) with shared rules in `src/store/storageRules.ts`.
- **Chunking & Framing (`src/encoding/`)**: Canonical JSON + Murmur128 Merkle chunking with content-defined array grouping and HAMT object bucketing (`chunks.ts`), compact op-tuple entry codec (`codec.ts`), and binary-parts framing (`frame.ts`).
- **Errors (`src/contracts/error.ts`)**: Use `StateSyncLogError` for operational errors: outcomes a correct program can meet (never throw raw strings). Misuse by the calling code (a wrong argument, a call where it is not allowed) throws a `TypeError`.

## Commands

Use `pnpm` from the repository root:

- `pnpm -w lint` / `pnpm -w check` — lint / lint + format check with Biome.
- `pnpm -w typecheck` — typecheck all packages and apps.
- `pnpm -w build` / `pnpm -w lib:build` — build workspace packages via Turbo.
- `pnpm -w test` / `pnpm -w lib:test` — run Vitest tests.
- `pnpm -w lib:test:ci` — run core tests with coverage.
- `pnpm -w lib:fuzz` — run fuzz tests.
- `pnpm -w lib:build-docs` — generate TypeDoc output (`api-docs/`).

## Standards

- **Linting**: Let Biome handle formatting and lint checks automatically. Always run `pnpm -w lint` before finishing a task.
- **Minimal, surgical changes**: Keep changes clean and focused; avoid speculative abstractions.
- **TypeScript**: Keep types precise; prefer `unknown` over `any` and use `import type` for type-only imports.
- **Public API stability**: Treat exports from `src/index.ts`, `src/protocol.ts`, `src/websocket.ts`, `src/indexeddb.ts`, and `src/sqlite.ts` as public surface.
- **Build artifacts**: Never edit generated files in `dist/`, `api-docs/`, `coverage/`. Always change source and regenerate.
- Don't bump package versions or publish to npm unless explicitly requested.
- Don't import from `dist/` or generated type output; always work against `src/`.
- For bug fixes, add a focused regression test in the appropriate topic directory under `packages/state-sync-log/test/`.
- Update root `README.md` / `docs/` / `CHANGELOG.md` when user-facing behavior changes.
- Don't add new dependencies unless necessary; prefer existing utilities already in the repo.
- Never ever do git commits, change of branch or mess up with the stashed changes.
