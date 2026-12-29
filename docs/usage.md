# CLI guide

AgentEnv Check records what you can observe about a project's agent environment before and after an update. It compares local CLI candidates, plugin versions, configuration scopes, and fingerprints of selected files. Use it to decide what to recheck in your usual agent.

[Back to the README](../README.md) · Source preview for macOS on Apple Silicon with Node.js 22.12 or later. Start from a source checkout. See the [support matrix](support-matrix.md) and [release decision](release-decision.md).

## Compare before and after an update

Run these commands from the AgentEnv Check checkout. Bun 1.5.0 builds the CLI, and Node.js runs it. Replace `.` with the same project directory throughout to inspect a different project.

```sh
bun install
bun run build
node dist/agentenv-check.js doctor --project .
node dist/agentenv-check.js snapshot save before-01 --project .
# Update the agent or plugin using your usual workflow.
node dist/agentenv-check.js snapshot save after-01 --project .
node dist/agentenv-check.js diff before-01 after-01 --project . --json
node dist/agentenv-check.js report --from before-01 --to after-01 --project .
```

Without a label, `snapshot save` uses the local date and time, such as `2026-12-28_17-39-33`. Without labels, `diff` compares the two snapshots that were saved last. The first line of its output names them. The order follows the system clock at the time of each save, so give the labels yourself if the clock was set back. With fewer than two readable snapshots it exits with 2 and `TWO_SNAPSHOTS_REQUIRED`. If it skips an unreadable record, it names the label and exits with 3 unless it confirms a change, because that record may be newer. `report` always needs both labels.

A label is immutable within its project. `snapshot list` shows the saved labels and IDs. If a saved record cannot be validated, the list still shows the others, names the unreadable label in human output, and returns exit code 3 with `SNAPSHOT_RECORD_UNREADABLE`. A linked record, or one that changes while being read, stops the listing with exit code 4. A save exits with 0 once the snapshot exists, even when the scan had gaps. The output lists them under "Gaps and warnings from this scan", and JSON output includes them in `unknown`. `diff` reports the gaps that affect a comparison.

The built CLI performs a static scan in `doctor`. It reads local metadata without starting agent executables or making network requests. A snapshot captures that inventory. `diff` compares two snapshots in the same project, and `report` adds that session execution is unverified for both snapshots. A report therefore exits with 3 when nothing changed. Use `diff` to check for changes in a script.

Snapshots live under `$XDG_STATE_HOME/agentenv-check` or `~/.local/state/agentenv-check`. Existing agent configuration stays in place.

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

By default, human output uses short hashed aliases for observations. Add `--local-names` to `doctor`, `diff`, or `report` to show plugin, skill, hook event, and MCP server names in a local terminal. It cannot be combined with `--json`. `snapshot save` keeps these names and the plugin file list in a private details file beside the snapshot. A snapshot saved by an earlier version has no details file, so its items keep their hashed aliases. JSON uses full hashed identifiers and excludes raw plugin names and filesystem paths. Snapshot labels are user-supplied or use your local time. Keep them generic and review output before sharing it.

Read the [JSON envelope schema](../schemas/report-v1.json) for the top-level fields. Exit codes also apply when using `--json`.

| Exit code | Meaning |
| --- | --- |
| 0 | Operation completed within its stated scope |
| 1 | Confirmed comparison change |
| 2 | Invalid arguments or unavailable input, such as a missing snapshot |
| 3 | Unknown or incomplete evidence. A saved snapshot returns 0 and lists its gaps |
| 4 | Conflict or safety check stopped the operation |

When a result combines multiple outcomes, precedence is 4, 2, 1, 3, then 0. Read `reasons` and `unknown` for the remaining scope and uncertainty. Settings can show enablement, while session loading and execution remain unverified. An unchanged partial fingerprint covers only the files inspected. [Compatibility and evidence](compatibility.md)

`diff` separates two kinds of missing evidence. Limits that this tool has by design, and that are the same in both snapshots, appear under "Outside this comparison" and in `data.limits`. They do not affect the exit code, so a comparison that finds nothing else exits with 0. That result covers only what was compared. For example, it does not cover files other than `SKILL.md` in a standalone skill folder. Anything else, such as an unreadable source, appears under "Could not be compared" and leads to exit code 3 when no change is confirmed. `unknown` contains both. `report` also covers execution evidence and counts the limits as missing.

When an item appears in only one snapshot and a scan gap could explain its absence from the other, `diff` lists it as unconfirmed. JSON output holds these items in `data.unconfirmedPresence`. Treat them as items to check rather than confirmed changes.

## Optional installation evidence

Pass `--evidence-stdin` to `doctor` or `snapshot save` to compare supplied executable versions, receipts, and interruption status with static package metadata. For example, this observation records a still-pending OMX update.

```sh
printf '%s\n' '{"schemaVersion":1,"installations":[{"provider":"omx","executableVersion":"0.31.7","receiptVersion":"0.28.0","pending":true}]}' |
  node dist/agentenv-check.js doctor --evidence-stdin --project . --json
```

Input is a UTF-8 JSON document of up to 512 KiB. Include at least one row and use one row per provider. Each row needs at least one observation. Omit unknown fields. Direct executable versions attach to a single PATH candidate when one can be identified. A missing interruption status stays unknown.

On the same two commands, `--harnessctl-readonly` reads fixed local OMX receipt and interruption records. Combine the options only when their observed receipt and interruption fields are distinct. Both options are incompatible with `--verify`.

`diff` and `report` show installation warnings for each snapshot alongside confirmed changes. Evidence warnings produce exit code 3 on `doctor`. A successful snapshot save lists them and exits with 0. Invalid evidence produces exit code 2 before saving. [Compatibility and evidence](compatibility.md)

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

Comparisons can confirm a skill, hook event, or MCP key change when both snapshots completely enumerate the matching source. An edited `SKILL.md`, hook event, or MCP server definition is reported as `CONTENT_CHANGED`. Skills can also be compared when both snapshots have the same unread skill locations. Unreadable, unsupported, or untrusted sources can leave the comparison unresolved. [Compatibility and evidence](compatibility.md)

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
node dist/agentenv-check.js snapshot save cold --project . --integrity-cache
node dist/agentenv-check.js doctor --project . --reuse-integrity cold --json
node dist/agentenv-check.js snapshot save warm --project . --reuse-integrity cold --integrity-cache
```

Reused scans still enumerate and check eligible files. Hash reuse depends on matching file metadata. Manifest declaration reads are counted separately from content hashing. A valid snapshot without an index triggers a full scan with `INTEGRITY_INDEX_UNAVAILABLE`. See the [fingerprint limits](compatibility.md#incremental-plugin-fingerprints).

## Gemini and Hermes diagnostics

`doctor` recognizes matching Gemini CLI package metadata and the supported local Hermes Agent project layout. Hermes project versions, local source tags, and supplied executable versions appear as separate evidence. Gemini and Hermes are available for inventory and historical comparison. [Support matrix](support-matrix.md)

## Verify a local build

```sh
bun install
bun run typecheck
bun run build
bun test
bun run verify:package
node dist/agentenv-check.js doctor --verify
```

`verify:package` checks that both local archives carry the same CLI payload. `doctor --verify` checks the running file against the local manifest and reports PATH resolution. Expect exit code 3 for a matching local build because release provenance remains unverified. A payload mismatch or conflicting PATH candidates produce exit code 4.

[Contributing and verification](../CONTRIBUTING.md)
