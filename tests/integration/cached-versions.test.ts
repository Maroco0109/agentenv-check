import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Envelope, Inventory, Observation } from "../../src/domain/model";
import type { ContentOptions } from "../../src/providers/plugin-files";
import { discoverPlugins } from "../../src/providers/plugins";
import { readSnapshot, saveSnapshot } from "../../src/storage/snapshots";
import { cli } from "../cli";

type Data = { changes: { reasons: string[]; before: Observation; after: Observation }[]; limits: string[] };

function fixture(run: (context: {
  home: string; stateHome: string; cache: string;
  put: (path: string, text: string) => void;
  version: (name: string) => void;
  run: (args: string[], human?: boolean) => { exit: number | null; text: string; report: Envelope };
  save: (label: string) => Observation;
  diff: (from: string, to: string) => [exit: number | null, reasons: string[], gaps: string[]];
}) => void, configured = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-cached-")));
  const [home, project, stateHome] = [join(root, "home"), join(root, "project"), join(root, "state")];
  const cache = join(home, ".codex/plugins/cache/market/example");
  mkdirSync(cache, { recursive: true });
  mkdirSync(project);
  if (configured) writeFileSync(join(home, ".codex/config.toml"), '[plugins."example@market"]\nenabled = true\n');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(cache, path)), { recursive: true });
    writeFileSync(join(cache, path), text);
  };
  const cliRun = (args: string[], human = false) => {
    const result = Bun.spawnSync([...cli, ...args, "--project", project, ...(human ? [] : ["--json"])], {
      cwd: project, env: { HOME: home, PATH: "", XDG_STATE_HOME: stateHome, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, timeout: 5_000,
    });
    expect(result.stderr.toString()).toBe("");
    const text = result.stdout.toString();
    return { exit: result.exitCode, text, report: (human ? null : JSON.parse(text)) as Envelope };
  };
  try {
    run({
      home, stateHome, cache, put, run: cliRun,
      version: name => put(`${name}/.codex-plugin/plugin.json`, JSON.stringify({ name: "example", version: name })),
      save(label) {
        const saved = cliRun(["snapshot", "save", label]);
        expect(saved.exit).toBe(0);
        const { inventory } = readSnapshot(label, saved.report.scope.projectId!, { home, stateHome });
        expect(inventory.observations).toHaveLength(1);
        return inventory.observations[0]!;
      },
      diff(from, to) {
        const { exit, report } = cliRun(["diff", from, to]);
        const { changes, limits } = report.data as Data;
        return [exit, changes.flatMap(change => change.reasons), report.unknown.filter(code => !limits.includes(code))];
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const configured of [true, false]) {
  test(`changes to several cached versions are reported, ${configured ? "with" : "without"} a settings entry`, () => fixture(({ cache, put, version, run, save, diff }) => {
    version("1.0.0");
    save("single");
    version("1.1.0");
    const item = save("both");
    expect(item).toMatchObject({ version: null, pluginEvidence: { cached: ["1.0.0", "1.1.0"] } });
    save("same");
    expect(diff("both", "same")).toEqual([0, [], []]);
    expect((run(["diff", "both", "same"]).report.data as Data).limits).toContain("CACHED_VERSION_IN_USE_UNKNOWN");
    expect(run(["diff", "both", "same"], true).text).toContain("do not show which one is in use");
    expect(diff("single", "both")).toEqual([1, ["CACHED_VERSIONS_CHANGED"], []]);
    expect(diff("both", "single")).toEqual([1, ["CACHED_VERSIONS_CHANGED"], []]);

    version("1.2.0");
    save("third");
    expect(diff("both", "third")).toEqual([1, ["CACHED_VERSIONS_CHANGED"], []]);
    rmSync(join(cache, "1.0.0"), { recursive: true });
    save("removed");
    expect(diff("third", "removed")).toEqual([1, ["CACHED_VERSIONS_CHANGED"], []]);
    expect(run(["diff", "both", "removed", "--local-names"], true).text)
      .toMatch(/plugin example@market \[[a-f0-9]{10}\] {2}cached 1\.0\.0, 1\.1\.0 → 1\.1\.0, 1\.2\.0 · CACHED_VERSIONS_CHANGED/);
    expect(run(["diff", "single", "both"], true).text).toContain("cached 1.0.0 → 1.0.0, 1.1.0");

    put("1.1.0/.codex-plugin/plugin.json", '{"name":"example","version":"1.1.0","description":"edited"}');
    save("edited");
    expect(diff("removed", "edited")).toEqual([1, ["CONTENT_CHANGED"], []]);
    const human = run(["diff", "removed", "edited", "--local-names"], true).text;
    expect(human).toContain("cached 1.1.0, 1.2.0 · CONTENT_CHANGED");
    expect(human).toContain("~ 1.1.0/.codex-plugin/plugin.json");
    put("1.2.0/hooks/hooks.json", "{}");
    save("hooks");
    expect(diff("edited", "hooks")[1]).toEqual(["CONTENT_FILE_SET_CHANGED"]);
  }, configured));
}

test("only a link that leads to a folder beside it leaves a single version", () => fixture(({ home, cache, version, save, diff }) => {
  version("1.0.0");
  save("plain");
  const link = join(cache, "latest");
  for (const [label, target] of [["relative", "1.0.0"], ["dotted", "./1.0.0/"], ["absolute", join(cache, "1.0.0")]] as const) {
    symlinkSync(target, link);
    expect(save(label)).toMatchObject({ version: "1.0.0", content: { coverage: "partial" } });
    expect(diff("plain", label)).toEqual([0, [], []]);
    rmSync(link);
  }
  mkdirSync(join(home, "elsewhere/1.0.0"), { recursive: true });
  for (const [label, target] of [["outside", join(home, "elsewhere/1.0.0")], ["inside", join(cache, "1.0.0/.codex-plugin")], ["missing", join(cache, "2.0.0")]] as const) {
    symlinkSync(target, link);
    const item = save(label);
    expect(item.reasons).toContain("MULTIPLE_CACHED_VERSIONS");
    expect([item.version, item.content.digest, item.pluginEvidence]).toEqual([null, null, undefined]);
    expect(diff("plain", label).slice(0, 2)).toEqual([3, []]);
    expect(diff(label, label)).toEqual([3, [], ["CONTENT_NOT_COMPARABLE"]]);
    rmSync(link);
  }
  version("1.1.0");
  symlinkSync(join(cache, "1.1.0"), link);
  expect(save("several").pluginEvidence).toEqual({ cached: ["1.0.0", "1.1.0"] });
}));

test("an unreadable cached version and earlier snapshots leave the comparison incomplete", () => fixture(({ home, stateHome, cache, version, run, save, diff }) => {
  version("1.0.0");
  save("single");
  version("1.1.0");
  save("both");
  const projectId = run(["snapshot", "list"]).report.scope.projectId!;
  const options = { home, stateHome };
  const { inventory } = readSnapshot("both", projectId, options);
  const [item] = inventory.observations;
  const variant = (change: Partial<Observation>): Inventory => ({ ...inventory, observations: [{ ...item!, ...change }] });
  const { pluginEvidence: _, ...bare } = item!;
  saveSnapshot("older", { ...inventory, observations: [{ ...bare, content: { digest: null, coverage: "unknown" } }] }, options);
  for (const [from, to] of [["older", "both"], ["both", "older"], ["older", "older"], ["older", "single"], ["single", "older"]] as const) {
    expect(diff(from, to).slice(0, 2)).toEqual([3, []]);
  }
  for (const cached of [["1.0.0"], ["1.1.0", "1.0.0"], ["1.0.0", "1.0.0"], ["1.0.0", "private-name"], ["1.0.0", "unknown"]]) {
    expect(() => saveSnapshot("invalid", variant({ pluginEvidence: { cached } }), options)).toThrow("INVALID_SNAPSHOT_INVENTORY");
  }
  expect(() => saveSnapshot("invalid", variant({ pluginEvidence: { ...item!.pluginEvidence, folder: "1.0.0" } }), options)).toThrow("INVALID_SNAPSHOT_INVENTORY");
  expect(() => saveSnapshot("invalid", variant({ provider: "claude-code" }), options)).toThrow("INVALID_SNAPSHOT_INVENTORY");

  mkdirSync(join(cache, "1.0.0/skills/demo"), { recursive: true });
  symlinkSync(join(cache, "1.1.0/.codex-plugin/plugin.json"), join(cache, "1.0.0/skills/demo/SKILL.md"));
  expect(save("unreadable").content.digest).toBeNull();
  expect(diff("both", "unreadable")).toEqual([3, [], ["CONTENT_NOT_COMPARABLE"]]);
  expect(diff("unreadable", "unreadable")).toEqual([3, [], ["CONTENT_NOT_COMPARABLE"]]);
  version("1.2.0");
  save("unreadable-added");
  expect(diff("unreadable", "unreadable-added")).toEqual([1, ["CACHED_VERSIONS_CHANGED"], ["CONTENT_NOT_COMPARABLE"]]);
}));

test("a cached version without readable files is not hidden by the others", () => fixture(({ cache, put, version, save, diff }) => {
  version("1.0.0");
  mkdirSync(join(cache, "1.1.0"));
  expect(save("empty")).toMatchObject({ content: { digest: null }, pluginEvidence: { cached: ["1.0.0", "1.1.0"] } });
  expect(diff("empty", "empty")).toEqual([3, [], ["CONTENT_NOT_COMPARABLE"]]);
  put("1.1.0/binary.dat", "one");
  save("unsupported");
  put("1.1.0/binary.dat", "two");
  save("unsupported-edited");
  for (const [from, to] of [["empty", "unsupported"], ["unsupported", "unsupported-edited"]] as const) {
    expect(diff(from, to)).toEqual([3, [], ["CONTENT_NOT_COMPARABLE"]]);
  }
}));

test("versions that change during the scan are a scan gap", () => fixture(({ home, version }) => {
  version("1.0.0");
  version("1.1.0");
  const scan = (during: () => void) => {
    // The scan stores the file list between its two looks at the version folders.
    const files = new Map() as NonNullable<ContentOptions["files"]>;
    const set = files.set.bind(files);
    files.set = (...entry) => { during(); return set(...entry); };
    return discoverPlugins(home, home, undefined, undefined, { files });
  };
  expect(scan(() => {}).observations[0]?.pluginEvidence).toEqual({ cached: ["1.0.0", "1.1.0"] });
  const changed = scan(() => version("1.2.0"));
  expect(changed.reasons).toContain("CODEX_CACHE_UNAVAILABLE");
  expect(changed.observations[0]?.content.digest).toBeNull();
  expect(changed.observations[0]?.pluginEvidence).toBeUndefined();
}));

test("a cached folder name that is not a version is stored only as a hash", () => fixture(({ cache, put, version, run, save, diff }) => {
  version("first-name");
  save("single");
  version("1.0.0");
  save("mixed");
  expect(run(["diff", "single", "mixed"], true).text).toMatch(/cached one version → 1\.0\.0, \[[a-f0-9]{10}\]|cached one version → \[[a-f0-9]{10}\], 1\.0\.0/);
  put("first-name/.codex-plugin/plugin.json", '{"name":"example","version":"1.0.0"}');
  rmSync(join(cache, "1.0.0"), { recursive: true });
  save("declared");
  version("1.0.0");
  save("declared-mixed");
  expect(run(["diff", "declared", "declared-mixed"], true).text).toContain("cached one version (manifest 1.0.0) → ");
  version("private-name");
  expect(new Set(save("three").pluginEvidence!.cached).size).toBe(3);
  renameSync(join(cache, "first-name"), join(cache, "other-name"));
  save("renamed");
  expect(diff("three", "renamed")).toEqual([1, ["CACHED_VERSIONS_CHANGED"], []]);
  rmSync(join(cache, "other-name"), { recursive: true });
  version("1.0.0");
  version("private-name");
  const { cached } = save("one").pluginEvidence!;
  expect(cached).toEqual(["1.0.0", expect.stringMatching(/^[a-f0-9]{64}$/)].sort());
  for (const args of [["snapshot", "save", "two"], ["doctor"], ["diff", "one", "one"]]) {
    expect(run(args).text).not.toContain("private-name");
  }
  const human = run(["doctor"], true).text;
  expect(human).toMatch(/cached .*\[[a-f0-9]{10}\]/);
  expect(human).not.toContain("private-name");
}));
