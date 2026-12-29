import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Envelope, IntegrityStats, Inventory, Observation } from "../../src/domain/model";
import type { Snapshot } from "../../src/storage/snapshots";
import { cli } from "../cli";

interface Comparison {
  before: { id: string; label: string };
  after: { id: string; label: string };
  session?: { before: string; after: string };
  changes: { before: Observation | null; after: Observation | null; reasons: string[] }[];
}

function fixture(testCase: (paths: {
  home: string;
  project: string;
  other: string;
  stateHome: string;
  run: (args: string[], projectPath?: string, options?: { input?: string; human?: boolean }) => { exit: number | null; report: Envelope; text: string };
}) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-check-history-")));
  const home = join(root, "test home");
  const project = join(root, "private project");
  const other = join(root, "other project");
  for (const dir of [home, project, other]) mkdirSync(dir);
  const env = { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: home, PATH: "", XDG_STATE_HOME: join(root, "state") };
  try {
    testCase({
      home, project, other, stateHome: env.XDG_STATE_HOME,
      run(args, projectPath = project, { input, human = false } = {}) {
        const result = Bun.spawnSync([...cli, ...args, "--project", projectPath, ...(human ? [] : ["--json"])], {
          env, cwd: projectPath, stdout: "pipe", stderr: "pipe", timeout: 5_000,
          stdin: input === undefined ? "ignore" : Buffer.from(input),
        });
        expect(result.stderr.toString()).toBe("");
        const text = result.stdout.toString();
        return { exit: result.exitCode, report: (human ? null : JSON.parse(text)) as Envelope, text };
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function put(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

test("T06 CLI compares same version content and activation against the specified snapshots", () => fixture(({ home, project, run }) => {
  const pluginName = "private-plugin@private-market";
  const config = join(home, ".codex/config.toml");
  const cache = join(home, ".codex/plugins/cache/private-market/private-plugin/local");
  const readme = join(cache, "skills/sample/SKILL.md");
  put(config, `[plugins."${pluginName}"]\nenabled = true\n`);
  put(join(cache, ".codex-plugin/plugin.json"), '{"version":"1.4.0"}');
  put(readme, "unshareable marker before");
  const savedBefore = run(["snapshot", "save", "before"]);
  expect(savedBefore.exit).toBe(0);
  expect(run(["snapshot", "save", "unchanged"]).exit).toBe(0);
  put(readme, "unshareable marker after");
  put(config, `[plugins."${pluginName}"]\nenabled = false\n`);
  const savedAfter = run(["snapshot", "save", "after"]);
  expect(savedAfter.exit).toBe(0);
  const result = run(["diff", "before", "after"]);
  expect(result.exit).toBe(1);
  const compared = result.report.data as Comparison;
  expect(compared.before).toMatchObject({ id: (savedBefore.report.data as { id: string }).id, label: "before" });
  expect(compared.after).toMatchObject({ id: (savedAfter.report.data as { id: string }).id, label: "after" });
  const change = compared.changes.find((item) => item.before?.provider === "codex");
  expect(change?.before?.version).toBe("1.4.0");
  expect(change?.after?.version).toBe("1.4.0");
  expect(change?.before?.enabled).toBe(true);
  expect(change?.after?.enabled).toBe(false);
  expect(change?.before?.content.digest).not.toBe(change?.after?.content.digest);
  expect(result.text).not.toContain(project);
  expect(result.text).not.toContain(pluginName);
  expect(result.text).not.toContain("unshareable marker");
  expect(run(["diff", "before", "unchanged"]).report.result).not.toBe("changed");
}));

test("local names and changed files appear only in terminal comparisons that ask for them", () => fixture(({ home, project, stateHome, run }) => {
  const pluginName = "private-plugin@private-market";
  const cache = join(home, ".codex/plugins/cache/private-market/private-plugin/local");
  put(join(cache, ".codex-plugin/plugin.json"), '{"version":"1.4.0"}');
  put(join(cache, "skills/kept/SKILL.md"), "before");
  put(join(cache, "skills/dropped/SKILL.md"), "before");
  put(join(home, ".claude/skills/removed-skill/SKILL.md"), "before");
  run(["snapshot", "save", "before"]);
  expect(run(["diff", "before", "before"], project, { human: true }).text).toContain("No changes found in what was compared.");
  put(join(cache, "skills/kept/SKILL.md"), "after");
  run(["snapshot", "save", "edited"]);
  rmSync(join(cache, "skills/dropped"), { recursive: true });
  put(join(cache, "skills/new/SKILL.md"), "after");
  rmSync(join(home, ".claude/skills/removed-skill"), { recursive: true });
  put(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "private-server": {} } }));
  run(["snapshot", "save", "after"]);

  // The plugin has no settings entry, so its scope is unknown while its cached files stay comparable.
  const edited = run(["diff", "before", "edited"]);
  expect(edited.exit).toBe(1);
  expect(edited.report.reasons).toEqual(["CONTENT_CHANGED"]);

  const named = run(["diff", "before", "after", "--local-names"], project, { human: true });
  expect(named.exit).toBe(1);
  expect(named.text).toContain(`codex plugin ${pluginName} [`);
  expect(named.text).toContain("~ skills/kept/SKILL.md");
  expect(named.text).toContain("- skills/dropped/SKILL.md");
  expect(named.text).toContain("+ skills/new/SKILL.md");
  expect(named.text).toContain("removed-skill [");
  expect(named.text).toContain("private-server [");
  expect(run(["report", "--from", "before", "--to", "after", "--local-names"], project, { human: true }).text).toContain(pluginName);

  const hashed = [run(["diff", "before", "after"], project, { human: true }).text, run(["diff", "before", "after"]).text,
    run(["report", "--from", "before", "--to", "after"]).text];
  for (const text of hashed) {
    for (const name of ["private-plugin", "removed-skill", "skills/", "private-server"]) expect(text).not.toContain(name);
  }
  expect(hashed[0]).toContain("Add --local-names");
  for (const args of [["diff", "before", "after", "--local-names"], ["snapshot", "list", "--local-names"]]) {
    const rejected = run(args);
    expect([rejected.exit, rejected.report.reasons]).toEqual([2, ["INVALID_ARGUMENTS"]]);
  }

  const { before } = run(["diff", "before", "after"]).report.data as Comparison;
  const projects = join(stateHome, "agentenv-check/projects");
  const details = join(projects, readdirSync(projects)[0]!, `details-${before.id}.json`);
  expect(statSync(details).mode & 0o777).toBe(0o600);
  // An unusable record only costs the names.
  const target = join(stateHome, "elsewhere.json");
  writeFileSync(target, readFileSync(details), { mode: 0o600 });
  rmSync(details);
  symlinkSync(target, details);
  expect(run(["diff", "before", "after", "--local-names"], project, { human: true }).exit).toBe(1);
  rmSync(details);
  const older = run(["diff", "before", "after", "--local-names"], project, { human: true });
  expect(older.exit).toBe(1);
  expect(older.text).toContain("changed files were not recorded");
  expect(older.text).toContain("Local names and files are not available for before.");
}));

test("an unchanged result never covers an edit that the scan could have missed silently", () => fixture(({ home, run }) => {
  const plugin = join(home, ".codex/plugins/cache/market/plugin");
  put(join(plugin, "1.0.0/.codex-plugin/plugin.json"), '{"name":"plugin","version":"1.0.0"}');
  put(join(plugin, "1.0.0/skills/sample/SKILL.md"), "before");
  const skill = join(home, ".claude/skills/sample/SKILL.md");
  put(skill, "before");
  run(["snapshot", "save", "one"]);
  put(skill, "after");
  run(["snapshot", "save", "two"]);
  const edited = run(["diff", "one", "two"]);
  expect(edited.exit).toBe(1);
  expect(edited.report.reasons).toEqual(["CONTENT_CHANGED"]);
  put(join(dirname(skill), "helper.sh"), "after");
  run(["snapshot", "save", "helper"]);
  const helper = run(["diff", "two", "helper"]);
  expect(helper.exit).toBe(0);
  expect((helper.report.data as { limits: string[] }).limits).toContain("SKILL_FILES_NOT_OBSERVED");

  // A link to a version folder beside it adds nothing that the scan does not read.
  symlinkSync("1.0.0", join(plugin, "latest"));
  run(["snapshot", "save", "linked"]);
  put(join(plugin, "1.0.0/skills/sample/SKILL.md"), "after");
  run(["snapshot", "save", "linked-edited"]);
  expect(run(["diff", "linked", "linked-edited"]).report.reasons).toEqual(["CONTENT_CHANGED"]);

  // Any other link may be the version in use, and its target is not read.
  const target = join(home, "elsewhere");
  put(join(target, "skills/sample/SKILL.md"), "before");
  symlinkSync(target, join(plugin, "2.0.0"));
  run(["snapshot", "save", "three"]);
  put(join(target, "skills/sample/SKILL.md"), "after");
  run(["snapshot", "save", "four"]);
  expect(run(["diff", "three", "four"]).exit).toBe(3);
  rmSync(join(plugin, "2.0.0"));

  run(["snapshot", "save", "five"]);
  const unsupported = [".codex/plugins/cache/_folder", ".codex/plugins/cache/market/_folder", ".codex/plugins/cache/market/plugin/_2"];
  for (const [index, path] of unsupported.entries()) {
    for (const link of [false, true]) {
      const full = join(home, path);
      if (link) symlinkSync(target, full);
      else mkdirSync(full);
      const label = `unsupported-${index}-${link}`;
      run(["snapshot", "save", label]);
      expect([path, link, run(["diff", "five", label]).exit]).toEqual([path, link, 3]);
      rmSync(full, { recursive: true });
    }
  }
}));

test("a save succeeds with gaps in the scan and lists them", () => fixture(({ home, project, run }) => {
  put(join(home, ".codex/plugins/cache/market/example/local/.codex-plugin/plugin.json"), '{"version":"1.0.0"}');
  expect(run(["doctor"]).exit).toBe(3);
  const saved = run(["snapshot", "save", "partial"]);
  expect([saved.exit, saved.report.result]).toEqual([0, "success"]);
  expect(saved.report.unknown).toContain("INVENTORY_INCOMPLETE");
  put(join(project, ".mcp.json"), "{");
  const human = run(["snapshot", "save", "invalid"], project, { human: true });
  expect(human.exit).toBe(0);
  expect(human.text).toContain(`  Gaps and warnings from this scan
    EXTENSION_SOURCE_INVALID
    INVENTORY_INCOMPLETE · some installation details could not be observed
`);
}));

test("snapshots without a label are named by date and time, and diff compares the latest two", () => fixture(({ home, project, other, stateHome, run }) => {
  const none = run(["diff"]);
  expect([none.exit, none.report.result, none.report.reasons]).toEqual([2, "invalid", ["TWO_SNAPSHOTS_REQUIRED"]]);
  expect(existsSync(stateHome)).toBe(false);
  const pattern = /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d(-\d)?$/;
  const save = () => (run(["snapshot", "save"]).report.data as { label: string }).label;
  const first = save();
  expect(first).toMatch(pattern);
  expect(run(["diff"], project, { human: true }).text).toContain("This project has 1.");

  // Saves within one second still get their own labels.
  const labels = [first, save(), save()];
  expect(new Set(labels).size).toBe(3);
  for (const label of labels) expect(label).toMatch(pattern);
  expect((run(["snapshot", "list"]).report.data as { label: string }[]).map((row) => row.label)).toEqual(labels);
  const same = run(["diff"]);
  expect(same.exit).toBe(0);
  expect(same.report.data).toMatchObject({ before: { label: labels[1] }, after: { label: labels[2] } });

  // The order follows the time of the save, not the label.
  put(join(home, ".claude/skills/example/SKILL.md"), "added");
  run(["snapshot", "save", "0-named"]);
  const changed = run(["diff"]);
  expect(changed.exit).toBe(1);
  expect(changed.report.data).toMatchObject({ before: { label: labels[2] }, after: { label: "0-named" } });
  expect(run(["diff"], other).report.reasons).toEqual(["TWO_SNAPSHOTS_REQUIRED"]);
  for (const args of [["diff", first], ["diff", first, first, first], ["snapshot", "save", "a", "b"], ["snapshot", "save", ""], ["report"]]) {
    expect(run(args).exit).toBe(2);
  }
}));

test("diff without labels says when it skipped a record it could not read", () => fixture(({ project, stateHome, run }) => {
  for (const label of ["one", "two", "three"]) run(["snapshot", "save", label]);
  const projects = join(stateHome, "agentenv-check/projects");
  const record = (label: string) => join(projects, readdirSync(projects)[0]!, `snapshot-${label}.json`);
  writeFileSync(record("three"), "{}");
  const skipped = run(["diff"]);
  expect([skipped.exit, skipped.report.result]).toEqual([3, "unknown"]);
  expect(skipped.report.unknown).toContain("SNAPSHOT_RECORD_UNREADABLE");
  expect(skipped.report.data).toMatchObject({ before: { label: "one" }, after: { label: "two" } });
  expect(run(["diff"], project, { human: true }).text).toContain("Skipped the unreadable record three.");
  expect(run(["diff", "one", "two"]).exit).toBe(0);
  writeFileSync(record("two"), "{}");
  const short = run(["diff"]);
  expect([short.exit, short.report.reasons]).toEqual([2, ["TWO_SNAPSHOTS_REQUIRED", "SNAPSHOT_RECORD_UNREADABLE"]]);
}));

test("T07 labels are immutable and history is scoped to the chosen project", () => fixture(({ run, other }) => {
  const first = run(["snapshot", "save", "before"]);
  expect(first.exit).toBe(0);
  const duplicate = run(["snapshot", "save", "before"]);
  expect(duplicate.exit).toBe(4);
  expect(run(["snapshot", "list"]).report.data).toEqual([first.report.data]);
  expect(run(["snapshot", "list"], other).report.data).toEqual([]);
  expect(run(["snapshot", "save", "after"], other).exit).toBe(0);
  expect(run(["report", "--from", "before", "--to", "after"]).exit).toBe(2);
  expect(run(["snapshot", "save", "after"]).exit).toBe(0);
  const report = run(["report", "--from", "before", "--to", "after"]);
  expect((report.report.data as Comparison).session).toEqual({ before: "unverified", after: "unverified" });
  expect(run(["report", "--from", "before", "--from", "after", "--to", "after"]).exit).toBe(2);
  expect(run(["snapshot", "save", "../escape"]).exit).toBe(2);
}));

function installedPlugin(home: string) {
  const cache = join(home, ".claude/plugins/cache/p11-market/p11-private-plugin/1.2.3");
  const readme = join(cache, "skills/p11-private-skill/SKILL.md");
  put(readme, "p11-private-aaa");
  put(join(cache, ".claude-plugin/plugin.json"), '{"name":"p11-private-plugin","version":"1.2.3"}');
  put(join(home, ".claude/plugins/installed_plugins.json"), JSON.stringify({
    version: 2, plugins: { "p11-private-plugin@p11-market": [{ scope: "user", version: "1.2.3", installPath: cache }] },
  }));
  return readme;
}

function pluginContent(report: Envelope) {
  return (report.data as Inventory).observations.find(row => row.kind === "plugin")!.content;
}

test("P11 cold and warm snapshots keep their fingerprint while reusing hashes", () => fixture(({ home, project, stateHome, run }) => {
  installedPlugin(home);
  const cold = run(["snapshot", "save", "cold", "--integrity-cache"]);
  expect(cold.exit).toBe(0);
  expect(cold.report.data).toMatchObject({ integrity: { hashed: 2, reused: 0, manifestReads: 1 } });
  const records = join(stateHome, "agentenv-check/projects", cold.report.scope.projectId!);
  const coldPath = join(records, "snapshot-cold.json");
  const raw = readFileSync(coldPath, "utf8");
  const saved = JSON.parse(raw) as Snapshot;
  expect(saved.inventory.integrityIndex).toHaveLength(2);
  for (const entry of saved.inventory.integrityIndex!) {
    expect(Object.keys(entry).sort()).toEqual(["digest", "key", "metadata"]);
    for (const hash of Object.values(entry)) expect(hash).toMatch(/^[a-f0-9]{64}$/);
  }
  const original = readdirSync(records).sort();
  const fresh = pluginContent(run(["doctor"]).report);
  const reuse = run(["doctor", "--reuse-integrity", "cold"]);
  expect(reuse.exit).toBe(0);
  const warm = pluginContent(reuse.report);
  expect(warm.integrity).toMatchObject({ hashed: 0, reused: 2, manifestReads: 1 });
  expect(warm).toMatchObject({ digest: fresh.digest, fileSetDigest: fresh.fileSetDigest, coverage: fresh.coverage });
  expect(fresh.integrity).toMatchObject({ hashed: 2, reused: 0, manifestReads: 1 });
  expect((reuse.report.data as Inventory).integrityIndex).toBeUndefined();
  expect(run(["doctor", "--reuse-integrity", "cold"], project, { human: true }).text).toContain("hashed 0 · reused 2");
  expect(readdirSync(records).sort()).toEqual(original);
  expect(readFileSync(coldPath, "utf8")).toBe(raw);
  for (const output of [raw, reuse.text]) {
    expect(output).not.toContain(home);
    expect(output).not.toContain("p11-private");
  }

  const after = run(["snapshot", "save", "warm", "--reuse-integrity", "cold", "--integrity-cache"]);
  expect(after.exit).toBe(0);
  expect((after.report.data as { integrity: IntegrityStats }).integrity).toMatchObject({ hashed: 0, reused: 2 });
  const diff = run(["diff", "cold", "warm"]);
  expect((diff.report.data as Comparison).changes).toEqual([]);
}));

test("P11 edit after restoring mtime rehashes the edited file and only persists an index on request", () => fixture(({ home, stateHome, run }) => {
  const file = installedPlugin(home);
  const before = run(["snapshot", "save", "cold", "--integrity-cache"]);
  const original = pluginContent(run(["doctor"]).report);
  const stat = statSync(file);
  put(file, "p11-private-bbb");
  utimesSync(file, stat.atime, stat.mtime);
  const warm = run(["doctor", "--reuse-integrity", "cold"]);
  const updated = pluginContent(warm.report);
  expect(updated.integrity).toMatchObject({ hashed: 1, reused: 1 });
  expect(updated.digest).not.toBe(original.digest);
  expect(updated.fileSetDigest).toBe(original.fileSetDigest);
  const saved = run(["snapshot", "save", "new", "--reuse-integrity", "cold"]);
  expect(saved.exit).toBe(0);
  const records = join(stateHome, "agentenv-check/projects", before.report.scope.projectId!);
  const newSnapshot = JSON.parse(readFileSync(join(records, "snapshot-new.json"), "utf8")) as Snapshot;
  expect(newSnapshot.inventory.integrityIndex).toBeUndefined();
  const diff = run(["diff", "cold", "new"]);
  expect(diff.exit).toBe(1);
  expect(diff.report.reasons).toContain("CONTENT_CHANGED");
}));

test("P11 cache labels are scoped and invalid inputs remain distinct from a full-scan fallback", () => fixture(({ home, other, project, stateHome, run }) => {
  installedPlugin(home);
  const before = run(["snapshot", "save", "no-index"]);
  expect(before.exit).toBe(0);
  const records = join(stateHome, "agentenv-check/projects", before.report.scope.projectId!);
  const validPath = join(records, "snapshot-no-index.json");
  const raw = readFileSync(validPath, "utf8");
  const fallback = run(["doctor", "--reuse-integrity", "no-index"]);
  expect(fallback.exit).toBe(0);
  expect(fallback.report.reasons).toContain("INTEGRITY_INDEX_UNAVAILABLE");
  expect(pluginContent(fallback.report).integrity).toMatchObject({ hashed: 2, reused: 0 });
  expect(readFileSync(validPath, "utf8")).toBe(raw);
  const corrupt = join(records, "snapshot-corrupt.json");
  writeFileSync(corrupt, '{"p11-private":', { mode: 0o600 });
  for (const [label, selected] of [["missing", project], ["corrupt", project], ["no-index", other]]) {
    const doctor = run(["doctor", "--reuse-integrity", label!], selected);
    expect(doctor.exit).toBe(2);
    expect(doctor.report.reasons).toEqual(["SNAPSHOT_UNAVAILABLE"]);
    expect(doctor.text).not.toContain("p11-private");
    const save = run(["snapshot", "save", "blocked", "--reuse-integrity", label!], selected);
    expect(save.exit).toBe(2);
    expect(save.report.reasons).toEqual(["SNAPSHOT_UNAVAILABLE"]);
  }
  expect(readdirSync(records).filter(name => name.startsWith("snapshot-")).sort()).toEqual(["snapshot-corrupt.json", "snapshot-no-index.json"]);
  const listed = run(["snapshot", "list"], project);
  expect(listed.exit).toBe(3);
  expect(listed.report).toMatchObject({ result: "unknown", reasons: ["SNAPSHOT_RECORD_UNREADABLE"], data: [{ label: "no-index" }] });
  const linked = join(records, "snapshot-linked.json");
  symlinkSync(validPath, linked);
  const unsafe = run(["snapshot", "list"], project);
  expect(unsafe.exit).toBe(4);
  expect(unsafe.report.reasons).toEqual(["SNAPSHOT_CONFLICT"]);
  rmSync(linked);
  for (const args of [
    ["doctor", "--reuse-integrity"], ["doctor", "--integrity-cache"],
    ["doctor", "--verify", "--reuse-integrity", "no-index"],
    ["snapshot", "list", "--reuse-integrity", "no-index"],
    ["snapshot", "save", "bad", "--integrity-cache", "--integrity-cache"],
  ]) expect(run(args).report.reasons).toEqual(["INVALID_ARGUMENTS"]);
  const combined = run(["doctor", "--reuse-integrity", "no-index", "--evidence-stdin", "--harnessctl-readonly"], project, {
    input: JSON.stringify({ schemaVersion: 1, installations: [{ provider: "omx", executableVersion: "0.31.7" }] }),
  });
  expect(combined.exit).toBe(3);
  expect(combined.report.data).toMatchObject({ installations: [{ provider: "omx", executableVersion: "0.31.7", manager: true }] });
  expect(pluginContent(combined.report).integrity).toMatchObject({ hashed: 2, reused: 0 });
}));

test("report counts unverified session execution as missing, and diff does not", () => fixture(({ home, run }) => {
  const readme = installedPlugin(home);
  for (const label of ["before", "unchanged"]) expect(run(["snapshot", "save", label]).exit).toBe(0);
  put(readme, "edited");
  expect(run(["snapshot", "save", "edited"]).exit).toBe(0);
  const session = { before: "unverified", after: "unverified" };

  const same = run(["report", "--from", "before", "--to", "unchanged"]);
  expect(same.exit).toBe(3);
  expect(same.report).toMatchObject({ reasons: ["NO_SESSION_EVIDENCE"], unknown: expect.arrayContaining(["NO_SESSION_EVIDENCE"]), data: { changes: [], session } });
  expect(same.report.data).not.toHaveProperty("probes");
  const diff = run(["diff", "before", "unchanged"]);
  expect(diff.exit).toBe(0);
  expect(diff.report.reasons).toEqual([]);

  const edited = run(["report", "--from", "before", "--to", "edited"]);
  expect(edited.exit).toBe(1);
  expect(edited.report).toMatchObject({ reasons: ["CONTENT_CHANGED", "NO_SESSION_EVIDENCE"], data: { session } });
}));

test("removed commands and options are rejected before any state is written", () => fixture(({ stateHome, run }) => {
  for (const args of [
    ["init", "--out", "plan"], ["apply", "--plan", "plan"], ["rollback", "--receipt", "a".repeat(64)], ["detach", "--apply"],
    ["probe", "--provider", "codex", "--fixture", "self-test", "--snapshot", "before"],
    ["doctor", "--profile"], ["doctor", "--query-provider", "codex"],
  ]) {
    const result = run(args);
    expect(result.exit).toBe(2);
    expect(result.report.reasons).toEqual(["INVALID_ARGUMENTS"]);
  }
  expect(existsSync(stateHome)).toBe(false);
}));

test("records left by removed commands are ignored and kept", () => fixture(({ stateHome, run }) => {
  const saved = run(["snapshot", "save", "before"]);
  expect(saved.exit).toBe(0);
  const records = join(stateHome, "agentenv-check/projects", saved.report.scope.projectId!);
  const { id } = saved.report.data as { id: string };
  const leftovers = ["profile.json", "plan-setup.json", "lifecycle-000001.json", "lifecycle-000001-complete.json", "lifecycle.lock", `probe-${id}-0.json`];
  for (const name of leftovers) writeFileSync(join(records, name), "not read", { mode: 0o600 });
  expect(run(["snapshot", "save", "after"]).exit).toBe(0);
  const listed = run(["snapshot", "list"]);
  expect(listed.exit).toBe(0);
  expect(listed.report.data).toHaveLength(2);
  expect(run(["diff", "before", "after"]).exit).toBe(0);
  expect(run(["report", "--from", "before", "--to", "after"]).exit).toBe(3);
  for (const name of leftovers) expect(readFileSync(join(records, name), "utf8")).toBe("not read");
}));
