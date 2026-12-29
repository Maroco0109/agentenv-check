# Compatibility and evidence

## What the adapters read

Executable discovery uses absolute PATH entries and preserves multiple candidates. Relative or empty entries and an unset PATH are not searched and report `PATH_ENTRY_UNOBSERVED`. A version comes from matching package metadata or a recognized Claude Code native version location. Unrecognized wrappers can appear with an unknown version.

Plugin discovery reads specific Codex and Claude Code settings and cache files under the current home or selected project. It uses those layouts directly. Authentication, sessions, remote registries, and arbitrary provider configuration roots are outside the preview. Unsupported, ambiguous, or unreadable metadata remains unknown.

Plugin versions can come from matching `.codex-plugin/plugin.json`, root `plugin.json`, and `.claude-plugin/plugin.json` declarations or a Claude Code installation record. New declaration formats require a matching package name. A legacy Codex manifest can omit the name if its cache path uniquely identifies the package. A folder version stays folder evidence. Disagreeing declarations keep their individual versions and leave the representative version unknown.

Supply an installed plugin list with `--evidence-stdin` to distinguish provider-reported installations from cache and settings observations. The adapter matches the provider, full plugin ID, and any supplied scope and project. Host-wide claims with no scope attach only to a unique existing match. Ambiguous or duplicate claims remain unresolved. Available, synced, and session-only claims are excluded. Claude Code built-ins rely on an explicit supplied list. A supplied list documents the provider observation and leaves session execution unverified.

Plugin fingerprints cover selected manifests and bounded files in skills, commands, agents, hooks, and scripts. They can identify a change while the declared version remains fixed. Equal partial fingerprints establish equality only for the observed inputs. Changed scope, missing evidence, and incompatible observation methods can leave comparisons unresolved. A Codex plugin that is cached but has no settings entry has an unknown scope. Its files are still compared, because the cache location is the same whatever the scope. A link in a plugin's cache folder counts as another version unless it leads to a version folder beside it. When a Codex plugin has several cached versions, the snapshot lists them in `pluginEvidence.cached` and fingerprints them together, within the limits of one plugin. An added or removed version is reported as `CACHED_VERSIONS_CHANGED`, and an edited one as `CONTENT_CHANGED`. When the list changed, edits inside the versions are not reported separately. The version in use stays unknown, and `CACHED_VERSION_IN_USE_UNKNOWN` marks this. A switch between versions that are both still cached goes unnoticed. A version that cannot be read or has no files that the fingerprint covers, or a link that leads elsewhere, leaves the plugin without a fingerprint. Unsupported marketplace and plugin folder names in the cache report `CODEX_CACHE_UNSUPPORTED_NAME`, and names that start with a dot are skipped.

A comparison confirms an addition or removal when the snapshot without the item had no scan gap that could hide it. PATH problems affect CLI candidates, and each provider's own settings, index, or cache problems affect its plugins. An item that a gap could explain appears in `data.unconfirmedPresence` with `OBSERVATION_PRESENCE_NOT_COMPARABLE`. A plugin whose scope is unknown on either side appears there with `SCOPE_NOT_COMPARABLE`.

## Configured skills, hooks, and MCP servers

The scan checks `.agents/skills`, `.codex/skills`, and `.claude/skills` under the selected home and project. It looks for readable regular `SKILL.md` files up to three directory levels deep. It inspects at most 256 directory entries per source, includes nested skill groups and `.system`, and skips the root `.trash` archive. It also looks for skills inside a skill folder, up to 12 levels below it, with separate limits of 16,384 entries and 64 skills per source and 1,024 entries per directory. When a source exceeds the entry or skill limit, the contents of the affected skill folders count as unread. Shared `.agents/skills` uses the `agents-skills` source under Codex. Each name's identity includes its scope, source, and relative skill location.

Codex events come from `.codex/hooks.json` and MCP keys from `.codex/config.toml`. Project Codex and shared settings need a matching Codex trust entry. Claude Code events come from user and project `.claude/settings.json` and project `.claude/settings.local.json`. Claude Code project observations describe selected files and leave runtime trust unverified.

Claude Code MCP keys come from two files. `~/.claude.json` supplies the user scope from its top-level `mcpServers` and the local scope from the matching `projects` entry. That entry belongs to the enclosing Git repository, or to the main repository for a linked worktree. A worktree that was moved or copied without Git uses its own path. A folder outside Git uses its own path. The project scope combines the `.mcp.json` files in the selected directory and every parent directory up to the filesystem root, as Claude Code does. A name defined in several files counts once. These parent files can lie outside the repository and the home directory. Snapshots that covered only the selected directory, or that did not look inside skill folders, stay unresolved for those sources when compared with a new snapshot. Snapshots from earlier previews recorded `mcpServers` keys from the settings files. Those sources are no longer collected and stay unresolved when compared with a new snapshot.

The scan bounds `~/.claude.json` to 8 MiB and other settings documents to 256 KiB. Linked paths, malformed settings, and truncated sources report incomplete coverage. Links in skill sources are not followed, including links inside a skill folder. When every skill location that could not be read is known, `unresolved` in `extensionSources` records those locations as hashes. If two snapshots have the same unresolved locations, the other skills in that source are compared and `EXTENSION_SOURCE_PARTIALLY_OBSERVED` marks the remainder. Each event is counted once even when it has multiple hook definitions. Reports exclude commands, arguments, URLs, environment values, and skill contents. [Support matrix](support-matrix.md)

### Edited skills, hooks, and servers

`snapshot save` fingerprints each `SKILL.md`, all definitions of a hook event, and each MCP server definition. A different fingerprint is reported as `CONTENT_CHANGED`. Formatting, comments, and the order of keys in a settings file do not count as an edit. Values that the JSON or TOML parser reads as the same number or time, such as `1` and `1.0`, are equal too. A definition includes everything under its key, so a rotated token in an MCP server's environment is reported too. The report names the item but not the part that changed. A hook event counts as one item, whichever of its commands changed. When several `.mcp.json` files define the same server, an edit to any of them counts.

Other files in a standalone skill folder are not read, and `SKILL_FILES_NOT_OBSERVED` marks this. A script that a hook or server starts is not read either, so an edit to it goes unnoticed while the command stays the same.

Fingerprints are HMAC-SHA-256 values. The random key belongs to one project and is stored as `content-key.json` in its state directory. The definitions themselves are not stored. `doctor` does not write state, so it leaves content unobserved.

If the key is deleted, the next save creates a new one, and content from before and after cannot be compared. A damaged key is kept and reported as `EXTENSION_CONTENT_KEY_UNAVAILABLE`. Delete the file to start again. An item that changes during the scan, or a definition nested more than 100 levels deep, has no fingerprint and is reported as `EXTENSION_CONTENT_UNAVAILABLE` when the snapshot is saved. These cases, and a comparison with a snapshot saved before this feature, produce `EXTENSION_CONTENT_NOT_COMPARABLE`. Two snapshots from before this feature are compared by name only and marked `EXTENSION_CONTENT_NOT_OBSERVED`.

## Installation evidence

`doctor --evidence-stdin` and `snapshot save --evidence-stdin` can accept user-supplied installation observations for `codex`, `claude-code`, `omx`, `omc`, `gemini`, and `hermes`. A direct version describes the supplied observation. The static runtime row still reports package metadata and the observed executable fingerprint separately. The raw input is discarded after validation.

`--harnessctl-readonly` reads the top-level `omx` version from `~/.codex/.omx/harnessctl-receipt.json` and recognizes the ASCII marker `omx` in `~/.local/state/harnessctl/incomplete`. Missing, unsafe, or unreadable records remain unobserved. The bridge reads only from the selected home and uses the same bounded filesystem checks as the plugin adapter. A missing marker leaves completion unverified.

`diff` and `report` expose installation warnings by side in `data.installationWarnings`. A confirmed installation change appears on its matching runtime change or separately in `data.installationChanges`. Only comparable observations of the same source can confirm a change. A comparison with a confirmed change returns exit code 1 even if one of the installation observations is incomplete.

## Desktop bundle and executable versions

The macOS scan recognizes `ChatGPT.app` and `Claude.app` in the selected home's `Applications` directory by exact bundle IDs. It also checks `/Applications` when the selected home matches the macOS account home. The scan accepts bounded UTF-8 XML property lists, including Apple's standard declaration, without loading external definitions. Binary property lists, links, and unrecognized bundles leave the observation unresolved.

The adapter checks the fixed bundled Codex executable path in ChatGPT and preserves matching PATH aliases in their existing order. App-only candidates stay outside PATH priority. The Claude Desktop bundle version leaves the Claude Code CLI version unobserved by the app adapter.

`doctor` and `snapshot save` accept candidate-bound executable versions in the `executables` section of `--evidence-stdin`. A candidate ID must match the current observation and its provider. Reports retain supplied executable observations independently from bundle and package metadata. App version changes appear in `data.desktopChanges`.

## Incremental plugin fingerprints

Use `--reuse-integrity LABEL` with `doctor` or `snapshot save NEW` to read a validated index from the same project. A missing or invalid snapshot produces `SNAPSHOT_UNAVAILABLE`. A valid snapshot without an index triggers a full scan with `INTEGRITY_INDEX_UNAVAILABLE`. Only `snapshot save --integrity-cache` writes an index. Each index holds at most 1,024 entries and 384 KiB within the snapshot size budget.

Every scan repeats eligibility and safety checks. Cached hashes apply only when the fingerprint method, plugin identity, relative path hash, device, inode, size, modification time, and change time match. Changed metadata triggers a fresh read. Counts for inspected, hashed, reused, and excluded entries and separate manifest declaration reads describe the current scan. A fingerprint covers up to 4,096 entries, 1,024 entries per directory, 12 nested levels below each component folder, 4 MiB per file, and about 32 MiB in total. A plugin beyond any of these limits has an unknown fingerprint. An index that fills up reports `INTEGRITY_INDEX_LIMIT`, and the files left out are hashed again on the next scan. Reused hashes depend on the file metadata available to the scanner. Partial fingerprints cover only the selected files.

Comparisons exclude indexes and scan counts. Old snapshots remain readable.

## Gemini and Hermes metadata

Gemini CLI package evidence requires a matching `@google/gemini-cli` manifest name and `gemini` bin target. Hermes project metadata requires the fixed executable under `~/.hermes/hermes-agent/.hermes/bin` and `project.name = "hermes-agent"` in the matching `pyproject.toml`. The scan also recognizes a fixed wrapper that uses `exec` with that absolute executable path and forwards its arguments. Discovery uses bounded reads and never launches candidates.

The Hermes adapter reports a source tag only when a detached HEAD exactly matches one readable loose numeric version tag. Annotated tags, packed refs, branch pointers, and ambiguous matches leave the source tag unobserved. Project and tag versions are separate from direct executable evidence. [Support matrix](support-matrix.md)

## What a snapshot establishes

Snapshots record the tool version, observation method, and inventory for the project's canonical path. A move that changes that path changes the project's scope. Compare snapshots created for the same project with the same tool and adapter versions. Snapshots support diagnosis. Reinstalling or pinning third-party tools and plugins is outside the preview.

Treat installation records, enablement settings, session loading, and execution as separate evidence. An enabled setting makes a claim about configuration. Loading and execution in a real session still need session-specific evidence.

`report` states this for both snapshots with `NO_SESSION_EVIDENCE`.

Earlier 0.1.0 source builds could also save a project profile, plans, receipts, and self-test records. Those files are no longer read or changed. They stay in the project's state directory, and snapshots beside them remain readable.

## Storage and sharing

Project state uses its own directory with mode `0700` and records with mode `0600`. Linked or unsafe state paths are rejected. The strict install path has a separate activation directory. [Installation and recovery](recovery.md)

Hashed identifiers stay stable for equivalent observations and can be correlated across outputs. Keep human output from `--local-names` private. Choose generic labels and review versions, hashes, timestamps, and labels before sharing JSON.
