---
name: fuzz-failure
description: Reproduce, shrink and fix a failure of the fuzz tests of state-sync-log (packages/state-sync-log/test/fuzz), from the FUZZ_SEED or FUZZ_FIRST line they print. Use when a fuzz test fails, locally or in CI, when a test run failed and its output names a seed, or when asked to run the fuzz for longer.
---

# A fuzz failure

The seeds are new in every run, so a failure can have nothing to do with the change in hand, and it
is gone if its seed is lost. Never answer one by running the tests again until they pass.

Everything runs from `packages/state-sync-log`.

## 1. Keep the seed

A failed run prints its `replay:` line, and leaves the same in `.fuzz-runs/<preset>-<seed>.log`.
There are two kinds:

- **One seed failed**: `FUZZ_SEED=n`.
- **The batch failed** (the last test of a preset: too many edits discarded or rejected, or something
  the preset is for never happened): no seed is wrong by itself. Replay the whole batch with
  `FUZZ_FIRST=n FUZZ_RUNS=m`, and look at `FUZZ_STATS=1`.

## 2. Replay and shrink it

```bash
FUZZ_SEED=123 pnpm vitest run test/fuzz/faults.test.ts                  # the same failure
FUZZ_SEED=123 FUZZ_SHRINK=1 pnpm vitest run test/fuzz/faults.test.ts    # the fewest steps that fail
FUZZ_SEED=123 FUZZ_STEPS=1,5,9 FUZZ_TRACE=1 pnpm vitest run test/fuzz/faults.test.ts
```

Shrinking plays the run many times: start it in the background. All the variables are described
above `fuzzPreset`, in `test/fuzz/engine.ts`.

If the seed does not fail again, something in the run is not decided by the seed. That is a bug of
the engine: find it before anything else.

## 3. Whose fault it is

The engine can be wrong too. Before touching `src/`, decide which it is:

- **The library**: the clients or the store break a rule of `algorithm.md`.
- **The engine or `reference.ts`**: they expect more than the algorithm promises. Read section 11
  (accepted limits) first. An allowance added to the engine names the limit it stands for.
- **The change in hand, or older**: play the same seed on a copy of the last commit, in a
  `git worktree` in a temporary folder, not by stashing the user's changes.

Don't raise `maxDiscarded` or `rejected`, or remove something from `covers`, to make a batch pass
without knowing why it moved.

## 4. Fix it with a test of its own

1. Write the shrunk trace as a normal test, in the folder of its topic and not in `fuzz/`, named by
   what it proves. `test/scheduler.ts` and `test/utils.ts` hold calls, cut connections and keep a
   disk in memory. A plain copy of a state is made with JSON, not with `structuredClone`.
2. See it fail, fix `src/`, see it pass.
3. Play the seed again without `FUZZ_STEPS`, then the whole suite.
4. Run the preset for longer: `FUZZ_RUNS=200 pnpm vitest run test/fuzz/faults.test.ts`.

If it cannot be made into a normal test, say so, and give the seed and its steps.

## The other fuzz

`test/validation/fuzz.test.ts` compares the memoized rules with the plain ones. Its seeds are fixed,
from 1 on; `FUZZ_SEEDS=500` runs more of them.
