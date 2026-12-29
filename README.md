# AgentEnv Check

**See what changed in your AI coding setup after an update.** Save a local snapshot, run your usual update, and compare CLI versions, plugin files, and configuration for the same project.

[Quick start](#quick-start) · [CLI guide](docs/usage.md) · [Support matrix](docs/support-matrix.md) · [Contributing](CONTRIBUTING.md) · [Apache-2.0](LICENSE)

A plugin can change without a version bump. In this example, a plugin was disabled and a skill file changed while its declared version stayed at `1.4.0`.

```text
Snapshot comparison · before → after
  codex plugin formatter@example [ad51bab212]  1.4.0 → 1.4.0 · enabled → disabled · ACTIVATION_CHANGED, CONTENT_CHANGED
      ~ skills/format/SKILL.md
  Outside this comparison, the same in both snapshots
    INVENTORY_INCOMPLETE · some installation details could not be observed
```

AgentEnv Check reports the changes it can confirm and flags gaps in the scan. The default diagnostic runs locally, makes no network requests, and never starts an agent or executes a plugin.

## Quick start

**Source preview · v0.1.0** · Runs on [Node.js](https://nodejs.org/) 22.12 or later and is tested on macOS with Apple Silicon. The built CLI is one file and installs no other packages. Until it is published, building it from the checkout also needs [Bun](https://bun.sh/) 1.5.0.

```sh
git clone https://github.com/Maroco0109/agentenv-check.git
cd agentenv-check
bun install
bun run build
node dist/agentenv-check.js doctor
```

The first scan uses the current directory as the project. Pass `--project` to inspect another checkout. Use `--local-names` to see names in your terminal or `--json` for machine-readable output.

> **Exit code 3 from `doctor` or `diff` means some evidence is unavailable.** The output names what is missing. `snapshot save` exits with 0 once the snapshot is saved and lists the gaps in that scan.

### Compare an update

Run these commands from the AgentEnv Check checkout. Set `project` to the directory you want to track.

```sh
project="$PWD"
node dist/agentenv-check.js snapshot save --project "$project"
```

Update your agent or plugin as usual. Then run the second scan in the same shell.

```sh
node dist/agentenv-check.js snapshot save --project "$project"
node dist/agentenv-check.js diff --project "$project" --local-names
```

Snapshots are named by date and time, and `diff` compares the latest two. You can also choose labels, as in `snapshot save before` and `diff before after`.

`diff` shows observed changes. It exits with 0 when it finds none in what it compares. Edits to a `SKILL.md`, a hook, or an MCP server definition count as changes. Other files in a standalone skill folder are outside the comparison. With `--local-names` it also names each item and lists the changed plugin files. `report --from before --to after` shows the same changes and also counts unverified session execution as missing evidence, so it exits with 3 when nothing changed. The [CLI guide](docs/usage.md) covers installed plugin lists, executable versions, and incremental scans.

## What the scan covers

| Area | Evidence |
| --- | --- |
| Codex and Claude Code | CLI candidates in PATH order, desktop app versions, plugin declarations, installation records, and enabled settings |
| OMX and OMC | Package versions, supplied installation evidence, and optional read-only OMX receipt checks |
| Gemini CLI and Hermes Agent | Recognized package or project metadata and supported source tags |
| Skills, hooks, and MCP | Skill file locations, configured hook event names, and server keys by source and scope. Snapshots add keyed fingerprints of each `SKILL.md`, hook event, and server definition |
| Plugin files | SHA-256 fingerprints of selected files, scan limits, and optional reuse of previous file hashes |

A configured hook may never have run. A cached plugin may no longer be installed. The report keeps those distinctions visible. A matching fingerprint covers only the inspected files. Session loading, live MCP connectivity, and overall plugin safety remain unverified. See [how evidence is interpreted](docs/compatibility.md).

## Privacy and storage

The default `doctor` command reads local metadata. `snapshot save` stores its records under `$XDG_STATE_HOME/agentenv-check` or `~/.local/state/agentenv-check`. AgentEnv Check leaves existing agent configuration in place.

Each snapshot has a separate details file with the names of plugins, skills, hook events, and MCP servers, and the relative paths and shortened hashes of fingerprinted plugin files. It is readable only by your user account and is used only for `--local-names`. Do not share the state directory.

Hook commands, MCP server definitions, and skill text are not stored. A snapshot holds only fingerprints of them, made with a random key that stays in the state directory. Without that key, a short password in a definition cannot be guessed from shared output.

Reports use hashed identifiers by default. JSON output never includes local names. Reports can still reveal installed versions and correlate observations across runs. Choose generic snapshot labels and review any output before sharing it. Keep local names and raw configuration out of issue reports.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The requested operation completed within its scope |
| `1` | A change was confirmed |
| `2` | Input was invalid or a requested record was unavailable |
| `3` | Evidence was incomplete. `snapshot save` lists gaps but exits with 0. `diff` ignores the limits it lists as the same in both snapshots |
| `4` | A conflict or safety check stopped the operation |

For automation, read both `reasons` and `unknown` in the [JSON report](schemas/report-v1.json). A confirmed change can coexist with missing evidence.

## Development

```sh
bun install
bun run typecheck
bun run build
bun test
bun run verify:package
```

The type check downloads a pinned TypeScript compiler into `tools/typecheck`. The installer tests also require Python 3.11 or later. See [Contributing](CONTRIBUTING.md) for fixture guidelines and [release status](docs/release-decision.md) for packaging and verification limits. [Progress](docs/PROGRESS.md) records recent decisions and known gaps, and the [plan](docs/PLAN.md) covers the path to an installable release. The npm package remains private.

## License

Copyright 2026 Maroco0109. Licensed under the [Apache License, Version 2.0](LICENSE).
