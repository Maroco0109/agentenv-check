# Plan

**Status** · Proposed on 2026-12-28. Nothing here has been published. Steps marked *approval* need the maintainer's explicit go-ahead.

## Goal

People who use Codex or Claude Code can install AgentEnv Check with one command and find out what an update changed. The project is a public open source tool.

The first public release is ready when:

- `npx agentenv-check doctor` works on a Mac that has Node and no Bun.
- A new user gets from installation to a readable `diff` using only the README quick start.
- An unchanged environment gives a clean result, and a changed plugin names the changed files.
- The published package has verifiable provenance.

## Structure

| Module | Role |
| --- | --- |
| `src/discovery`, `src/providers` | Read local metadata and build the inventory |
| `src/domain` | Compare two snapshots |
| `src/storage` | Private local records: snapshots, and details for local names |
| `src/cli` | Commands and output |
| `src/release` | Check the running file against its build manifest |

Data flows from discovery to a snapshot, and from two snapshots to a comparison.

## How to distribute

These were measured on 2026-12-28 with Bun 1.5.0 and Node 24.

| Option | What the user needs | Finding |
| --- | --- | --- |
| **npm package that runs on Node** (recommended) | Node, which npm users already have | The bundle is about 200 KB. With `Bun.TOML` (two places) and `bun:ffi` stubbed out, that build printed its version on Node 24. The only use of `bun:ffi` was removed in step 2. A build with `--target node` also fails on the `import.meta.main` check in `src/cli/main.ts`. Older Node versions were not tested |
| npm package that runs on Bun | Node and Bun | Works today. The extra runtime is the main obstacle for new users |
| Standalone executable | Nothing | 140 MB per platform, and macOS signing and notarization would be needed |
| Homebrew tap | Homebrew | Useful later as a second channel on top of the npm package |

## Decisions

| | Question | Decision or recommendation |
| --- | --- | --- |
| D1 | Should the first release include `init`, `apply`, `rollback`, `detach`, `probe`, and `doctor --query-provider`? | **Decided on 2026-12-28** · Removed, together with `doctor --profile`. They did not serve the comparison, the profile commands were the only users of the lock that needed Bun, and together they made the first `--help` harder to read |
| D2 | Open · Should `scripts/strict_install.py` stay? | Retire it once npm provenance is available. It is a second installation path to maintain, and it needs Python and the GitHub CLI |
| D3 | Open · Must the three-person pilot come first? [release-decision.md](release-decision.md) currently requires it | Replace the gate with two weeks of the maintainer's own use and a `0.x` release that asks for feedback. Update that document when this is decided |
| D4 | Open · Which package name and owner? | `agentenv-check`. The registry returned 404 for it on 2026-12-28, which does not reserve it |

## Features

Issues are created after this plan is accepted. Work from top to bottom.

| # | Feature | Depends on | Done when | Issue |
| --- | --- | --- | --- | --- |
| 1 | Readable comparison | · | Names, changed files, and exit code 0 for no change | Done |
| 2 | Reduce the command surface | D1 | Help shows only `doctor`, `snapshot`, `diff`, and `report`. Existing snapshots stay readable | Done |
| 3 | Run on Node | 2 | An entry check that every supported Node version understands replaces `import.meta.main`. A bundled TOML parser replaces `Bun.TOML` and gives the same results on the existing fixtures. The built CLI passes the CLI tests on the oldest supported Node version. Bun remains a development tool | · |
| 4 | Simple first run | 1 | A saved snapshot exits with 0, with gaps still listed in the output and in `unknown`. `snapshot save` without a label uses the date and time, and `diff` without labels compares the latest two | · |
| 5 | Detect edited skills, hooks, and MCP servers | 1 | A standalone `SKILL.md` edit and a changed hook or server definition are reported by name, without storing commands or secrets | · |
| 6 | Two weeks of own use | 1 | Snapshots around every real update, with each false, missing, or confusing result recorded as an issue | · |
| 7 | Package contents and install test | 3, D4 | CI packs the archive, installs it into an empty prefix without Bun on PATH, and runs `doctor`, `snapshot save`, and `diff` | · |
| 8 | Release workflow | 7, D2, D3 | A tag builds, tests, and publishes from GitHub Actions. The version comes from `package.json` instead of fixed file names | · |
| 9 | First publish (*approval*) | 4, 5, 6, 8 | See below | · |
| 10 | README for new users and announcement (*approval*) | 9 | The quick start uses `npx`. A short recording shows a real comparison with synthetic data | · |

Step 6 can run alongside 2 to 5. Step 3 has to keep the root package free of runtime dependencies. A development dependency also needs a change to `assertDependencyFree` in `scripts/build.ts`, or its own folder like `tools/typecheck`. The parser's license has to ship with the bundle.

### First publish

1. The maintainer turns on two-factor authentication for the npm account and publishes the first version by hand. A trusted publisher can be added only to an existing package, so this version has no provenance. Use a prerelease such as `0.2.0-rc.0` with the `next` tag.
2. The maintainer adds the GitHub workflow as the trusted publisher on npmjs.com and disallows tokens.
3. The workflow publishes `0.2.0`. It needs `id-token: write`, a GitHub-hosted runner, npm 11.5.1 or later, and Node 22.14.0 or later. npm then adds provenance automatically for a public package from a public repository ([npm documentation](https://docs.npmjs.com/trusted-publishers/)).
4. Check the published version with `npm audit signatures` in an empty project, then run the quick start on a clean account.

**If a release is bad** · Publish a fixed version and mark the bad one with `npm deprecate`. Do not rely on `npm unpublish`, which npm restricts. A published version number cannot be reused.

## Out of scope for the first release

- New providers, and live checks of sessions or MCP servers.
- Linux, Windows, and Intel Macs. The Node version may run there, but each needs its own test run before it is listed as supported.
- Installing, pinning, or rolling back agents and plugins.
- Any upload or shared report service.
