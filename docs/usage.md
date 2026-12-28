# CLI guide

AgentEnv Check records what you can observe about a project's agent environment before and after an update. It compares local CLI candidates, plugin versions, configuration scopes, and fingerprints of selected files. Use it to decide what to recheck in your usual agent.

[Back to the README](../README.md) · Source preview for macOS on Apple Silicon with Bun 1.5.0. Start from a source checkout. See the [support matrix](support-matrix.md) and [release decision](release-decision.md).

## Compare before and after an update

Run these commands from the AgentEnv Check checkout with Bun 1.5.0. Replace `.` with the same project directory throughout to inspect a different project. The dependency-free build needs only Bun.

```sh
bun run build
bun dist/agentenv-check.js doctor --project .
bun dist/agentenv-check.js snapshot save before-01 --project .
# Update the agent or plugin using your usual workflow.
bun dist/agentenv-check.js snapshot save after-01 --project .
bun dist/agentenv-check.js diff before-01 after-01 --project . --json
bun dist/agentenv-check.js report --from before-01 --to after-01 --project .
```

Use fresh labels for each comparison. A label is immutable within its project. `snapshot list` shows the saved labels and IDs. If a saved record cannot be validated, the list still shows the others, names the unreadable label in human output, and returns exit code 3 with `SNAPSHOT_RECORD_UNREADABLE`. A linked record, or one that changes while being read, stops the listing with exit code 4. A save can return exit code 3 and still create a snapshot with partial inventory.

The built CLI performs a static scan in `doctor`. It reads local metadata without starting agent executables or making network requests. A snapshot captures that inventory. `diff` compares two snapshots in the same project, and `report` includes any recorded probe attempts for that pair.

### Read the results

A report can show a content change even when the declared version stays the same. Here is `diff --local-names` for a synthetic comparison. `~` marks an edited file, `+` an added one, and `-` a removed one. At most 20 files are listed per plugin.

```text
Snapshot comparison · before-01 → after-01
  codex plugin formatter@example [ad51bab212]  1.4.0 → 1.4.0 · enabled → disabled · ACTIVATION_CHANGED, CONTENT_CHANGED
      ~ skills/format/SKILL.md
  Outside this comparison, the same in both snapshots
    INVENTORY_INCOMPLETE · some installation details could not be observed
```

The corresponding `diff --json` includes these fields. `data.changes` holds the matching observations and their reasons.

```json
{
  "schemaVersion": 1,
  "result": "changed",
  "reasons": ["ACTIVATION_CHANGED", "CONTENT_CHANGED"],
  "unknown": ["INVENTORY_INCOMPLETE"]
}
```

By default, human output uses short hashed aliases for observations. Add `--local-names` to `doctor`, `diff`, or `report` to show plugin, skill, hook event, and MCP server names in a local terminal. It cannot be combined with `--json`. `snapshot save` keeps these names and the plugin file list in a private details file beside the snapshot. A snapshot saved by an earlier version has no details file, so its items keep their hashed aliases. JSON uses full hashed identifiers and excludes raw plugin names and filesystem paths. Snapshot and plan labels are user-supplied. Keep them generic and review output before sharing it.

Read the [JSON envelope schema](../schemas/report-v1.json) for the top-level fields. Exit codes also apply when using `--json`.

| Exit code | Meaning |
| --- | --- |
| 0 | Operation completed within its stated scope |
| 1 | Confirmed comparison change or failed internal check |
| 2 | Invalid arguments or unavailable input, such as a missing snapshot |
| 3 | Unknown, unsupported, or incomplete evidence |
| 4 | Conflict or safety check stopped the operation |

When a result combines multiple outcomes, precedence is 4, 2, 1, 3, then 0. Read `reasons` and `unknown` for the remaining scope and uncertainty. Settings can show enablement, while session loading and execution remain unverified. An unchanged partial fingerprint covers only the files inspected. [Compatibility and evidence](compatibility.md)

`diff` separates two kinds of missing evidence. Limits that this tool has by design, and that are the same in both snapshots, appear under "Outside this comparison" and in `data.limits`. They do not affect the exit code, so a comparison that finds nothing else exits with 0. That result covers only what was compared. For example, it does not cover edits to a standalone skill, a hook command, or an MCP server command. Anything else, such as an unreadable source, appears under "Could not be compared" and leads to exit code 3 when no change is confirmed. `unknown` contains both. `report` also covers execution evidence and counts the limits as missing.

When an item appears in only one snapshot and a scan gap could explain its absence from the other, `diff` lists it as unconfirmed. JSON output holds these items in `data.unconfirmedPresence`. Treat them as items to check rather than confirmed changes.

## Optional installation evidence

Pass `--evidence-stdin` to `doctor` or `snapshot save LABEL` to compare supplied executable versions, receipts, and interruption status with static package metadata. For example, this observation records a still-pending OMX update.

```sh
printf '%s\n' '{"schemaVersion":1,"installations":[{"provider":"omx","executableVersion":"0.31.7","receiptVersion":"0.28.0","pending":true}]}' |
  bun dist/agentenv-check.js doctor --evidence-stdin --project . --json
```

Input is a UTF-8 JSON document of up to 512 KiB. Include at least one row and use one row per provider. Each row needs at least one observation. Omit unknown fields. Direct executable versions attach to a single PATH candidate when one can be identified. A missing interruption status stays unknown.

On the same two commands, `--harnessctl-readonly` reads fixed local OMX receipt and interruption records. Combine the options only when their observed receipt and interruption fields are distinct. Both options are incompatible with `--verify`, `--profile`, and `--query-provider`.

`diff` and `report` show installation warnings for each snapshot alongside confirmed changes. Evidence warnings produce exit code 3 on `doctor` and on a successful snapshot save. Invalid evidence produces exit code 2 before saving. [Compatibility and evidence](compatibility.md)

## Optional installed plugin lists

Put the installed-list JSON you already have from each provider under `vendorPlugins` in the same `--evidence-stdin` document. Codex supplies an object and Claude Code supplies an array. You can include either list or both.

```json
{
  "schemaVersion": 1,
  "vendorPlugins": {
    "codex": {
      "installed": [
        {"pluginId": "formatter@example", "marketplaceName": "example", "installed": true, "enabled": true, "version": "1.2.3"}
      ]
    },
    "claude-code": [
      {"id": "example@builtin", "scope": "user", "enabled": true, "version": "unknown"}
    ]
  }
}
```

JSON reports show the supplied claim under `pluginEvidence.vendor` and retain local declarations, folder labels, and settings evidence separately. Versions that providers report as unknown are shown as null. Both lists are limited to 256 rows each. [Compatibility and evidence](compatibility.md)

## Configured skills, hooks, and MCP servers

`doctor` lists observed `SKILL.md` files, configured hook event keys, and configured MCP server keys. The JSON `extensionSources` array gives the coverage of each provider, kind, scope, and source. This includes settings that were checked and found empty. A hook count describes configured events. Session execution and MCP connectivity remain unverified.

Comparisons can confirm a skill, hook event, or MCP key change when both snapshots completely enumerate the matching source. Skills can also be compared when both snapshots have the same unread skill locations. Unreadable, unsupported, or untrusted sources can leave the comparison unresolved. [Compatibility and evidence](compatibility.md)

## Desktop apps and executable candidates

`doctor --json` reports recognized macOS app bundle versions in `desktopApps`, with IDs for any associated CLI candidates. A candidate outside PATH is marked `embeddedOnly`. The runtime observation's `version` describes static metadata. A version you observed independently can be supplied for a particular candidate through `--evidence-stdin`.

```json
{
  "schemaVersion": 1,
  "executables": [
    {"provider": "codex", "candidateId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "version": "0.180.0-alpha.5.1"}
  ]
}
```

Use the full candidate ID from your own diagnostic output. Supply at most 256 distinct candidates and omit the provider-level `executableVersion` for any provider in `executables`. Candidate evidence and app versions are compared separately. [Compatibility and evidence](compatibility.md)

## Optional fingerprint reuse

Save a bounded hash index with `--integrity-cache`, then reuse it for a diagnostic or a new snapshot in the same project.

```sh
bun dist/agentenv-check.js snapshot save cold --project . --integrity-cache
bun dist/agentenv-check.js doctor --project . --reuse-integrity cold --json
bun dist/agentenv-check.js snapshot save warm --project . --reuse-integrity cold --integrity-cache
```

Reused scans still enumerate and check eligible files. Hash reuse depends on matching file metadata. Manifest declaration reads are counted separately from content hashing. A valid snapshot without an index triggers a full scan with `INTEGRITY_INDEX_UNAVAILABLE`. See the [fingerprint limits](compatibility.md#incremental-plugin-fingerprints).

## Gemini and Hermes diagnostics

`doctor` recognizes matching Gemini CLI package metadata and the supported local Hermes Agent project layout. Hermes project versions, local source tags, and supplied executable versions appear as separate evidence. Gemini and Hermes are available for inventory and historical comparison. Managed profiles support Codex, Claude Code, OMX, and OMC. [Support matrix](support-matrix.md)

## Optional managed project profile

`init` previews a provider selection based on the CLI candidates on PATH. Use `--providers` with a comma-separated list to select a subset. `--out` saves a named plan in AgentEnv Check state.

```sh
bun dist/agentenv-check.js init --project . --out review-01.json
bun dist/agentenv-check.js apply --project . --plan review-01.json
bun dist/agentenv-check.js doctor --project . --profile
bun dist/agentenv-check.js detach --project .
```

The profile filters the `doctor --profile` view. Default `doctor` and snapshots still cover the full observed inventory. Applying a plan checks its baseline and the selected runtime observations. Reapplying an already satisfied plan with the same observed runtimes reports zero changes. `detach` previews removal until you pass `--apply`.

Plans, receipts, and snapshots live under `$XDG_STATE_HOME/agentenv-check` or `~/.local/state/agentenv-check`. This state and the `agentenv-check` executable are separate from `harnessctl` and existing agent configuration. AgentEnv Check manages only its own profile and records.

To undo a profile change, run `rollback --receipt ID` with the latest receipt and the same project. If a write was interrupted, rerun the original command with the same inputs so the journal can recover it. Profile edits or conflicting state stop automatic recovery. [Installation and recovery](recovery.md)

## Verify a local build

```sh
bun run typecheck
bun run build
bun test
bun run verify:package
bun dist/agentenv-check.js doctor --verify
```

`verify:package` checks that both local archives carry the same CLI payload. `doctor --verify` checks the running file against the local manifest and reports PATH resolution. Expect exit code 3 for a matching local build because release provenance remains unverified. A payload mismatch or conflicting PATH candidates produce exit code 4.

[Contributing and verification](../CONTRIBUTING.md)
