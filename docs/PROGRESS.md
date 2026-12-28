# Progress

Each entry records what changed, why, and what remains. The newest entry comes first.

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

- Claude Code reads `.mcp.json` from parent directories. The scan reads only the selected directory.
- File and folder names that look like credentials, such as `auth`, are excluded from fingerprints. A plugin's own `.mcp.json` is also outside the fingerprint.
- One linked skill folder leaves its whole skill source unresolved.
- A supplied executable version still binds to the only absolute PATH candidate when a skipped PATH entry could come first.
- The integrity index holds 1,024 entries, so very large plugins are only partly reused.

**Next candidates**

1. Read `.mcp.json` from parent directories.
2. Compare the readable part of a skill source when one entry is linked.
3. Run the human pilot described in [pilot.md](pilot.md).
