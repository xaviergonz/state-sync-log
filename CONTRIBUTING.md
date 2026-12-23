# Contributor Guide

Welcome to a community of developers just like you, striving to create the best experience around state-sync-log. We welcome anyone who wants to contribute or provide constructive feedback, no matter the age or level of experience.

Here are some ways to contribute to the project, from easiest to most difficult:

- [Reporting bugs](#reporting-bugs)
- [Improving the documentation](#improving-the-documentation)
- [Responding to issues](#responding-to-issues)
- [Small bug fixes](#small-bug-fixes)

To work on the code, see [Development](#development).

## Issues

### Reporting bugs

If you encounter a bug, please file an issue on GitHub via the repository you think contains the bug. If an issue you have is already reported, please add additional information or add a 👍 reaction to indicate your agreement.

Include in the issue a link to your reproduction. A couple good options are a small Github repo or a CodeSandbox.

### Improving the documentation

Improving the documentation, examples, and other open source content can be the easiest way to contribute to the library. If you see a piece of content that can be better, open a PR with an improvement, no matter how small! If you would like to suggest a big change or major rewrite, we’d love to hear your ideas but please open an issue for discussion before writing the PR.

### Responding to issues

In addition to reporting issues, a great way to contribute to state-sync-log is to respond to other peoples' issues and try to identify the problem or help them work around it. If you’re interested in taking a more active role in this process, please go ahead and respond to issues.

### Small bug fixes

For a small bug fix change (less than 20 lines of code changed), feel free to open a pull request. We’ll try to merge it as fast as possible and ideally publish a new release on the same day. The only requirement is, make sure you also add a test that verifies the bug you are trying to fix.

## Development

You need the Node.js version of [the CI setup](.github/actions/setup/action.yml) (24) and pnpm (`corepack enable` gives you the right one).

```bash
pnpm install
pnpm lib:test      # the tests of state-sync-log
pnpm test          # the tests of every package and of the example
pnpm typecheck
pnpm check         # lint and format, with Biome; `pnpm check --write` fixes what it can
```

One test file, from `packages/state-sync-log`:

```bash
pnpm vitest run test/chunks/editCost.test.ts
```

To try a change in a real application, run the [example](apps/websocket-example/README.md): `pnpm example:server` and, in another terminal, `pnpm example:dev`. It uses the library from its sources, so nothing has to be built.

Before you open a pull request:

- `pnpm check`, `pnpm typecheck` and `pnpm test` pass.
- A bug fix comes with a test that fails without it, in the folder of its topic under `packages/state-sync-log/test`.
- What users see is updated: the page of [docs](docs/README.md), whose examples are mirrored in `test/tutorial.test.ts`, and [CHANGELOG.md](CHANGELOG.md).

How the library works inside is in [algorithm.md](algorithm.md), and the rules of the code are in [AGENTS.md](AGENTS.md), written for coding agents and just as valid for people.
