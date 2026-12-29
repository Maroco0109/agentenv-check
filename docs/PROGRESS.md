# Progress

Each entry records what changed, why, and what remains. The newest entry comes first.

## 2026-12-29 · Codex plugins with several cached versions

[PR #9](https://github.com/Maroco0109/agentenv-check/pull/9), branch `fix/8-cached-versions`. Fixes [issue #8](https://github.com/Maroco0109/agentenv-check/issues/8), the first finding from step 6 of the [plan](PLAN.md).

**Changed**

- **Two identical states exit with 0** when Codex caches several versions of a plugin. The comparison used to exit with 3 every time.
- **An added, removed, or edited cached version is reported.** It used to look the same as no change.
- **A link such as `latest` no longer counts as another version** when it leads to a version folder beside it by an absolute path. Only a link that held the bare folder name was recognized. This was the cause in the setup where the problem was found.

**Decisions**

- The tool still does not say which cached version is in use. `CACHED_VERSION_IN_USE_UNKNOWN` marks this without affecting the exit code.
- All cached versions share the limits of one plugin fingerprint. Beyond them the comparison stays incomplete.
- Older snapshots did not list several versions, so a comparison with one stays incomplete instead of showing a false change. Save a new baseline after the update.

**Known gaps**

- A switch between two versions that are both still cached goes unnoticed.
- When a plugin cannot be compared, the output does not name it.

**Next candidates**

- Step 6 of the plan, two weeks of own use.

## 2026-12-29 · Edited skills, hooks, and MCP servers

[PR #7](https://github.com/Maroco0109/agentenv-check/pull/7), branch `feat/extension-content`. No related issue. This is step 5 of the [plan](PLAN.md).

**Changed**

- **`diff` reports an edited `SKILL.md`, hook event, or MCP server definition** as `CONTENT_CHANGED`. They used to be compared by name only.
- **`snapshot save` stores keyed fingerprints** of them. Commands, environment values, URLs, and skill text are not stored or printed. Older builds cannot read these new snapshots, but older snapshots stay readable.

**Decisions**

- Fingerprints use HMAC with a random key for each project. A plain hash of a short password in a definition could be guessed from a shared JSON report.
- A missing or different key never gives a clean result. A damaged key is reported and kept.
- `doctor` leaves content unobserved, because it does not write state and a fingerprint without a key is unsafe to print.
- Two older snapshots still give a clean result when nothing else changed. An older and a new one exit with 3, because an edit between them cannot be ruled out.

**Known gaps**

- Only `SKILL.md` is read in a standalone skill folder. `SKILL_FILES_NOT_OBSERVED` marks this.
- A script that a hook or MCP server starts is not read.
- The report does not say which part of a definition changed.

**Next candidates**

- Step 6 of the plan, two weeks of own use.

## 2026-12-28 · Simple first run

[PR #6](https://github.com/Maroco0109/agentenv-check/pull/6), branch `feat/simple-first-run`. No related issue. This is step 4 of the [plan](PLAN.md).

**Changed**

- **A saved snapshot exits with 0.** It used to exit with 3 when the scan had gaps, which looked like a failed save. The gaps are now listed under a heading and included in `unknown`. Scripts that relied on 3 from `snapshot save` should use the exit code of `doctor`, because `unknown` also holds limits that never caused a 3, such as `NO_SESSION_EVIDENCE`.
- **`snapshot save` works without a label** and uses the local date and time. Saves within the same second get a suffix such as `-2`.
- **`diff` works without labels** and compares the two snapshots that were saved last.

**Decisions**

- `diff` orders snapshots by save time, so chosen labels and automatic ones can be mixed.
- An unreadable record may be newer than the two that are compared. `diff` names it and does not report a clean result.
- `diff` with one label is still rejected, and `report` still needs both labels.
- Partial plugin coverage had no reason code of its own on save. It is now reported as `INVENTORY_INCOMPLETE`, the code that `diff` already used.

**Known gaps**

- An automatic label shows local time, while `createdAt` and `snapshot list` use UTC. In JSON output the two together reveal the time zone offset.

**Next candidates**

- Step 5 of the plan, detecting edited skills, hooks, and MCP servers.

## 2026-12-28 · Run on Node

[PR #5](https://github.com/Maroco0109/agentenv-check/pull/5), branch `feat/run-on-node`. No related issue. This is step 3 of the [plan](PLAN.md).

**Changed**

- **The built CLI runs on Node.js 22.12 or later** and no longer needs Bun. Bun still builds, tests, and packages it.
- **`smol-toml` replaces `Bun.TOML`.** It is a pinned development dependency that the build puts into the single output file, together with its license. The npm package still installs nothing else. A checkout now needs `bun install` before the build.
- **The strict installer takes `--node` instead of `--bun`** and expects a Node executable.
- **Tests can run against the built CLI on Node** with `AGENTENV_CHECK_TEST_NODE`. CI does this with Node.js 22.12.0.

**Decisions**

- `src/cli/main.ts` always runs, because nothing imports it. This replaces the `import.meta.main` check.
- The minimum is 22.12.0. The release archive holds the `.js` file without a `package.json`. Node 22.0.0 reads that file as CommonJS and fails, and 22.7.0 prints a warning.
- `parseToml` accepts integers beyond the safe range. `Bun.TOML` rejected them, which made the whole settings file unreadable. `smol-toml` rejects arrays and inline tables nested more than 1,000 levels deep. No other difference was found in the TOML from the tests and about 40 edge cases.
- The build accepts an earlier Bun build in `dist/` and `work/release/` only as output to replace.

**Known gaps**

- Node.js 24 and 26 were tested by hand. CI covers only 22.12.0. Other operating systems were not tested.
- The strict installer does not check the Node version. It rejects a Node that cannot load the file, such as 22.0.0, but accepts unsupported versions that can.

**Next candidates**

- Step 4 of the plan, a simpler first run.

## 2026-12-28 · Fewer commands

Pull request [#4](https://github.com/Maroco0109/agentenv-check/pull/4), branch `refactor/comparison-commands`. No related issue. This is step 2 of the [plan](PLAN.md).

**Changed**

- **`init`, `apply`, `rollback`, `detach`, `probe`, `doctor --profile`, and `doctor --query-provider` are gone.** They now exit with 2 like any unknown command. `doctor`, `snapshot`, `diff`, and `report` remain.
- **`report` no longer has `data.probes` or probe reasons.** It gives `NO_SESSION_EVIDENCE` as a reason and never exits with 0. Before, it could exit with 0 after a passing self-test on both snapshots.
- **`plan-v1.json` and `receipt-v1.json` are gone,** and the `doctor` schema no longer describes `providerQuery`.

**Decisions**

- The snapshot format is unchanged. Profile, plan, receipt, lock, and probe files from earlier builds are ignored and left in place. There is no cleanup command.
- The field parsing for supplied plugin lists moved from `src/providers/query.ts` to `src/providers/vendor-plugins.ts`, its only remaining user.
- `report` stays separate from `diff`, because the pilot scores its statement about session execution. Whether both commands are needed can be reviewed after the plan's own-use step.

**Known gaps**

- The gaps listed under the next entry still apply.

**Next candidates**

- Step 3 of the plan, running on Node. `Bun.TOML` and the `import.meta.main` check are what remains.

## 2026-12-28 · Readable comparisons

Pull request [#3](https://github.com/Maroco0109/agentenv-check/pull/3), branch `feat/readable-diff`. No related issue. The [plan](PLAN.md) for an installable release was added in the same change.

**Changed**

- **`diff` and `report` accept `--local-names`** and show item names and the changed plugin files. Added and removed items say so instead of showing `unknown → 1.0.0`.
- **An unchanged environment exits with 0.** Limits that are the same by design in both snapshots are listed separately in `data.limits`. Real gaps still lead to exit code 3.
- **Cached Codex plugins without a settings entry** have their files compared. Their scope is unknown, so edits to their files were previously reported only as `CONTENT_NOT_COMPARABLE`.
- **Linked version folders and unsupported folder names** in the Codex plugin cache are reported as gaps.

**Decisions**

- Names and file lists go into `details-<snapshot id>.json`, not into the snapshot. The snapshot format and its digest stay the same, and the names of removed items remain available. JSON output never contains them.
- A failure to write the details file does not fail the save. The largest file lists are left out first if the file would exceed 2 MiB.
- A CLI or plugin with neither a fingerprint nor a version is a gap and not a limit, because an update to it would go unnoticed.
- `report` keeps counting the limits as missing evidence, because it also makes a statement about execution.

**Known gaps**

- An edited standalone skill, hook command, or MCP server command is not detected. `EXTENSION_CONTENT_NOT_OBSERVED` marks this.
- Changes behind the same linked or unread skill folder are not detected and do not affect the exit code.
- `doctor` and `snapshot save` still exit with 3 in most real environments, even when the save succeeded.
- The gap list names the reason but not the affected item.
- A terminal inside Claude Code can have plugin `bin` folders on PATH that a normal terminal does not. Save both snapshots from the same kind of terminal.

**Next candidates**

The order is in [PLAN.md](PLAN.md).

## 2026-12-28 · Extension source gaps

Pull request [#2](https://github.com/Maroco0109/agentenv-check/pull/2), branch `fix/extension-source-gaps`. No related issue.

**Changed**

- **Claude Code project MCP servers** include the `.mcp.json` files in every parent directory.
- **Skills** stay comparable when a source has a linked folder, an unsupported name, or another unread location, provided both snapshots have the same unread locations.
- **Nested skills** inside another skill's folder are listed. Previously the search stopped at the first `SKILL.md`, so adding one above existing skills reported them as removed.
- **The state directory** cannot overlap `~/.claude.json` or a parent `.mcp.json`.
- **CI** reruns itself when GitHub assigns no macOS runner. `retry-ci.yml` makes up to four attempts and leaves every other failure alone.

**Decisions**

- The parent lookup follows Claude Code 2.1.358, checked with `claude mcp list` in a temporary home. It goes up to the filesystem root and does not stop at the Git root or the home directory.
- The project MCP source and the skill sources use method `extensions-v2`. An earlier snapshot cannot show that a server in a parent directory or a nested skill is new, so the two methods are not compared. Other sources keep `extensions-v1`.
- Links are still not followed. Every place where the skill search stops is recorded as an unread location, and a listed skill is never inside one. Equal unread locations therefore mean that the listed skills can be compared.

- CI stays on macOS arm64, the supported platform. GitHub cancels a job that waits 15 minutes for a runner, and this shortage also affects `macos-26` and `macos-latest` ([actions/runner-images#15291](https://github.com/actions/runner-images/issues/15291)), so another label does not avoid it.

**Known gaps**

- Claude Code and Codex load project skills from parent directories up to the repository root. The scan reads only the selected directory and reports the source as complete.
- A new or removed link leaves its skill source unresolved for that one comparison. This includes links inside a skill folder, so adding a skill that contains a link is not confirmed.
- Codex follows linked skill folders and searches deeper than three levels. The scan reports both cases as partial coverage.
- A snapshot holds at most 2,500 observations. A setup with hundreds of skills and servers in every source can exceed that, and the save then fails with `INVALID_SNAPSHOT_INVENTORY`.

**Next candidates**

1. Read project skills from parent directories.
2. Leave a supplied executable version unbound when a skipped PATH entry could come first.
3. Run the human pilot described in [pilot.md](pilot.md). It needs participants.

## 2026-12-28 · Observation coverage fixes

Pull request [#1](https://github.com/Maroco0109/agentenv-check/pull/1), branch `fix/observation-coverage`. No related issue.

**Changed**

- **Additions and removals** depend on the scan that could hide the item. Previously any partial inventory suppressed them, and every Codex plugin makes the inventory partial because its installation is unobserved. Unconfirmed items now appear in `data.unconfirmedPresence`. Linked Codex cache folders and skipped PATH entries now report a gap, because each can hide an item.
- **Claude Code MCP servers** in the user and local scopes come from `~/.claude.json`. The settings files that were read before do not hold MCP servers.
- **Plugin fingerprints** cover plugins with thousands of files. The previous limit of 64 entries left larger plugins without a fingerprint.
- **`snapshot list`** keeps working when one record is damaged and returns exit code 3. A linked record, or one that changes while being read, still stops it with exit code 4.
- **Type checking** runs locally and in both workflows from a pinned compiler in `tools/typecheck`.
- **Installer tests** resolve the real Python interpreter, so they pass when `python3` is a version manager shim.

**Decisions**

- The fingerprint rule version stays `plugin-content-v2`. The file selection is the same, and a plugin beyond the old limits had no digest, so existing digests remain comparable.
- The `claude-settings` MCP combinations stay valid in the schema so that earlier snapshots remain readable. New scans do not produce them.
- The local MCP lookup follows Claude Code 2.1.358, checked with `claude mcp add` in a temporary home. It uses the enclosing Git root, and the main repository for linked worktrees that Git still has registered at that path. Submodules, moved or copied worktrees, and separate Git directories use their own root.
- The compiler has its own package folder because the build requires empty dependency groups in the root `package.json`.

**Known gaps**

- File and folder names that look like credentials, such as `auth`, are excluded from fingerprints. A plugin's own `.mcp.json` is also outside the fingerprint.
- A supplied executable version still binds to the only absolute PATH candidate when a skipped PATH entry could come first.
- The integrity index holds 1,024 entries, so very large plugins are only partly reused.
