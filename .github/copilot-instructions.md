# Copilot Instructions for state-sync-log

See `.agent/rules/instructions.md` for the full architectural guide. Summary:

This repository is a pnpm workspace + Turborepo monorepo (`packages/state-sync-log`, `packages/mobx-state-sync-log`, `packages/mobx-keystone-state-sync-log`, `packages/react-state-sync-log`, `apps/websocket-example`).

## Overview

`state-sync-log` is a **server-ordered, validated state synchronization library**. A data-blind server (`StateSyncLogStore`) orders opaque transaction entries, holds one compare-and-swap head pointer, and stores content-addressed chunks. Clients (`StateSyncLogDoc`) replay the log deterministically through the same validation function (`failValidation` throws `StateSyncLogError("validation")`), with optimistic offline edits and local persistence (IndexedDB / SQLite).

See [algorithm.md](../algorithm.md) and [docs/README.md](../docs/README.md) for full details.

## Key Invariants

- **`src/doc/` is synchronous**: Never add `async`/`await`, `.then`/`.catch`/`.finally`, or direct `connection`/`persistence` calls inside `src/doc/` outside `drivers.ts` and the 3 Promise faces (`load`, `whenLoaded`, `commit`). Verified by `test/doc/waits.test.ts`.
- **Strict JSON value domain**: No `undefined`, array holes, `NaN`, `±Infinity`, `-0`, unsafe integers, `__proto__`, keys > 4096 chars, or nesting > 1024 levels.
- **Public entry points**: `src/index.ts`, `src/protocol.ts`, `src/websocket.ts`, `src/indexeddb.ts`, `src/sqlite.ts`, `src/undo.ts`, `src/ephemeral.ts`.
- **Errors**: Use `StateSyncLogError` from `src/contracts/error.ts` for operational errors: outcomes a correct program can meet. Misuse by the calling code (a wrong argument, a call where it is not allowed) throws a `TypeError`.

## Commands

- `pnpm -w lint` / `pnpm -w check` — Biome lint / check.
- `pnpm -w typecheck` — TypeScript check across all packages and apps.
- `pnpm -w build` / `pnpm -w lib:build` — build via Turbo.
- `pnpm -w test` / `pnpm -w lib:test` — run Vitest tests.
- `pnpm -w lib:test:ci` — run core tests with coverage.
- `pnpm -w lib:build-docs` — generate TypeDoc output (`api-docs/`).

## Standards

- Let Biome handle formatting and linting automatically; always run `pnpm -w check` before finishing.
- Keep TypeScript types strict (`unknown` over `any`, `import type` for type-only imports).
- Never edit generated files in `dist/`, `api-docs/`, or `coverage/`.
- Add focused regression tests under the matching topic folder in `packages/state-sync-log/test/`.
- Don't bump versions or add unnecessary dependencies.
- Don't run git commits, branch changes or stash mutations unless I ask.
