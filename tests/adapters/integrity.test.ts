import { expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discover } from "../../src/discovery/inventory";
import { compareSnapshots } from "../../src/domain/compare";
import { identity, maxFingerprintDirectoryEntries, maxFingerprintEntries, maxIntegrityEntries } from "../../src/domain/model";
import { createIntegrityCache } from "../../src/providers/integrity-cache";
import { fingerprint, metadata } from "../../src/providers/plugin-files";
import { readSnapshot, saveSnapshot } from "../../src/storage/snapshots";
import { cli } from "../cli";

const payload = ".codex/plugins/cache/market/example/local";
const manifest = ".codex-plugin/plugin.json";
const canary = "integrity-private-canary";
const pluginId = identity("fixture-plugin");
const nested = (depth: number) => Array.from({ length: depth }, (_, level) => `d${level}`).join("/");
function fixture(run: (root: string, put: (path: string, data?: string | Uint8Array) => string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-integrity-")));
  try {
    run(root, (path, data = "content") => {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data);
      return file;
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("P11 doctor returns unknown and snapshot save lists the gap for an interrupted otherwise complete inventory", () => fixture((home, put) => {
  const project = join(home, "project");
  mkdirSync(project);
  const relative = ".claude/plugins/cache/market/example/1.0.0";
  const cache = join(home, relative);
  put(join(relative, ".claude-plugin/plugin.json"), '{"name":"example","version":"1.0.0"}');
  put(".claude/plugins/installed_plugins.json", JSON.stringify({
    version: 2, plugins: { "example@market": [{ scope: "user", version: "1.0.0", installPath: cache }] },
  }));
  function execute(args: string[]) {
    const output = Bun.spawnSync([...cli, ...args, "--project", project], {
      env: { HOME: home, PATH: "", XDG_STATE_HOME: join(home, "state") },
    });
    expect(output.stderr.toString()).toBe("");
    return { exit: output.exitCode, text: output.stdout.toString() };
  }
  function run(args: string[]) {
    const { exit, text } = execute([...args, "--json"]);
    return { exit, report: JSON.parse(text) };
  }
  expect(run(["doctor"])).toMatchObject({ exit: 0, report: { data: { coverage: "complete" } } });
  put(join(relative, "skills", nested(13), "SKILL.md"));
  expect(run(["doctor"])).toMatchObject({
    exit: 3, report: { result: "unknown", reasons: ["INTEGRITY_DEPTH_LIMIT"], data: { coverage: "complete", observations: [{
      content: { digest: null, integrity: { reasons: ["INTEGRITY_DEPTH_LIMIT"] } },
    }] } },
  });
  expect(run(["snapshot", "save", "interrupted"])).toMatchObject({
    exit: 0, report: {
      result: "success", reasons: ["INTEGRITY_DEPTH_LIMIT"], unknown: expect.arrayContaining(["INTEGRITY_DEPTH_LIMIT"]), data: { label: "interrupted" },
    },
  });
  for (const args of [[], ["--integrity-cache"]]) {
    const { text } = execute(["snapshot", "save", `human${args.length}`, ...args]);
    expect(text.split("INTEGRITY_DEPTH_LIMIT")).toHaveLength(2);
    expect(text).toMatch(/Gaps and warnings from this scan\n(    .*\n)*    INTEGRITY_DEPTH_LIMIT/);
  }
}));

test("P11 warm scans revalidate files and reuse every matching hash without reading their contents", () => fixture((home, put) => {
  const script = put(join(payload, "scripts/tool.sh"), "example");
  put(join(payload, manifest), '{"name":"example","version":"1.0.0"}');
  put(join(payload, "scripts/auth-token.sh"), canary);
  const scan = (extras: Parameters<typeof discover>[1] = {}) => discover(home, { home, path: "", ...extras });
  const cold = scan({ integrityCache: true });
  const warm = scan({ integrityCache: true, reuseIntegrity: cold.integrityIndex });
  const content = (inventory: typeof cold) => inventory.observations[0]!.content;
  expect(content(cold)).toMatchObject({ coverage: "partial", ruleVersion: "plugin-content-v2",
    integrity: { hashed: 2, reused: 0, excluded: 1, manifestReads: 1, reasons: [] },
  });
  expect(content(warm)).toMatchObject({ digest: content(cold).digest!, fileSetDigest: content(cold).fileSetDigest!,
    coverage: content(cold).coverage, integrity: { hashed: 0, reused: 2, excluded: 1, manifestReads: 1, reasons: [] },
  });
  expect(warm.integrityIndex).toEqual(cold.integrityIndex);
  expect(warm.integrityIndex).toHaveLength(2);
  expect(JSON.stringify(warm)).not.toMatch(new RegExp(`${canary}|tool\\.sh|auth-token\\.sh`));

  const exactMtime = new Date("2021-01-01T00:00:00.000Z");
  utimesSync(script, exactMtime, exactMtime);
  const baseline = scan({ integrityCache: true });
  writeFileSync(script, "revised");
  utimesSync(script, exactMtime, exactMtime);
  const changed = scan({ integrityCache: true, reuseIntegrity: baseline.integrityIndex });
  expect(content(changed).integrity).toMatchObject({ hashed: 1, reused: 1 });
  expect(content(changed).digest).not.toBe(content(baseline).digest);
  expect(content(changed).fileSetDigest).toBe(content(baseline).fileSetDigest);

  const replacement = put(join(payload, "scripts/staged"), "revised");
  utimesSync(replacement, exactMtime, exactMtime);
  renameSync(replacement, script);
  const replaced = scan({ integrityCache: true, reuseIntegrity: changed.integrityIndex });
  expect(content(replaced).integrity).toMatchObject({ hashed: 1, reused: 1 });
  expect(content(replaced).digest).toBe(content(changed).digest);
  rmSync(script);
  put(join(payload, "scripts/other.sh"), "revised");
  const resized = scan({ integrityCache: true, reuseIntegrity: replaced.integrityIndex });
  expect(content(resized).integrity).toMatchObject({ hashed: 1, reused: 1 });
  expect(content(resized).fileSetDigest).not.toBe(content(replaced).fileSetDigest);
  expect(resized.integrityIndex!.some((row) => replaced.integrityIndex!.every((old) => old.key !== row.key))).toBe(true);

  const legacy = scan({ reuseIntegrity: null });
  expect(legacy.integrityIndex).toBeUndefined();
  expect(legacy.integrityReasons).toEqual(["INTEGRITY_INDEX_UNAVAILABLE"]);
  expect(content(legacy).integrity).toMatchObject({ hashed: 2, reused: 0 });
}));

test("P11 observes exact file size, traversal, depth, and directory boundaries", () => fixture((home, put) => {
  const read = () => fingerprint(home, "plugin", { pluginId });
  const file = put("plugin/scripts/bounded.sh", new Uint8Array(4 * 1024 * 1024));
  expect(read()).toMatchObject({ coverage: "partial", integrity: { hashed: 1, reasons: [] } });
  writeFileSync(file, new Uint8Array(4 * 1024 * 1024 + 1));
  expect(read()).toMatchObject({ digest: null, coverage: "unknown", integrity: {
    excluded: 1, hashed: 0, reasons: ["INTEGRITY_FILE_LIMIT", "INTEGRITY_NO_ELIGIBLE_FILES"],
  } });
  rmSync(file);
  // Three manifests, five component folders, and four nested folders share the entry limit with the files.
  const eligible = maxFingerprintEntries - 12;
  for (let idx = 0; idx < eligible; idx++) put(`plugin/scripts/d-${idx % 4}/f-${idx}.md`, "");
  expect(read()).toMatchObject({ coverage: "partial", integrity: { inspected: maxFingerprintEntries, hashed: eligible, reasons: [] } });
  put("plugin/scripts/d-3/z.md");
  expect(read()).toMatchObject({ digest: null, coverage: "unknown", integrity: {
    inspected: maxFingerprintEntries, hashed: eligible, reasons: ["INTEGRITY_SCAN_LIMIT"],
  } });
  rmSync(join(home, "plugin/scripts"), { recursive: true });
  for (let idx = 0; idx < 8; idx++) put(`plugin/scripts/large-${idx}.js`, new Uint8Array(4 * 1024 * 1024));
  expect(read()).toMatchObject({ coverage: "partial", integrity: { hashed: 8, reasons: [] } });
  put("plugin/scripts/z-0.js", "x");
  put("plugin/scripts/z-1.js", "x");
  expect(read()).toMatchObject({ digest: null, integrity: { hashed: 9, reasons: ["INTEGRITY_SCAN_LIMIT"] } });
  rmSync(join(home, "plugin/scripts"), { recursive: true });
  put(join("plugin/skills", nested(12), "SKILL.md"));
  expect(read()).toMatchObject({ coverage: "partial", integrity: { hashed: 1, reasons: [] } });
  put(join("plugin/skills", nested(13), "SKILL.md"));
  expect(read()).toMatchObject({ digest: null, coverage: "unknown", integrity: { reasons: ["INTEGRITY_DEPTH_LIMIT"] } });
  rmSync(join(home, "plugin/skills"), { recursive: true });

  put("plugin/skills/eligible.md");
  const others = maxFingerprintDirectoryEntries - 1;
  for (let idx = 0; idx < others; idx++) put(`plugin/skills/excluded-${idx}.txt`);
  expect(read()).toMatchObject({ coverage: "partial", integrity: { hashed: 1, excluded: others, reasons: [] } });
  put(`plugin/skills/excluded-${others}.txt`);
  expect(read()).toMatchObject({ digest: null, coverage: "unknown", integrity: {
    reasons: ["INTEGRITY_DIRECTORY_LIMIT", "INTEGRITY_NO_ELIGIBLE_FILES"],
  } });
}));

test("P11 rejects linked replacements, read failures, and files changed after declaration reads", () => fixture((home, put) => {
  const path = put("plugin/scripts/tool.sh");
  const initial = createIntegrityCache(true, undefined);
  expect(fingerprint(home, "plugin", { pluginId, cache: initial }).coverage).toBe("partial");
  const prior = [...initial.index!.values()];
  const unsafe = put("private.sh", canary);
  rmSync(path);
  symlinkSync(unsafe, path);
  const cache = createIntegrityCache(true, prior);
  const read = () => fingerprint(home, "plugin", { pluginId, cache });
  expect(read()).toMatchObject({ digest: null, integrity: { hashed: 0, reused: 0,
    reasons: ["INTEGRITY_LINK_UNSAFE", "INTEGRITY_NO_ELIGIBLE_FILES"],
  } });
  rmSync(path);
  linkSync(unsafe, path);
  expect(read()).toMatchObject({ digest: null, integrity: { reused: 0, reasons: ["INTEGRITY_LINK_UNSAFE", "INTEGRITY_NO_ELIGIBLE_FILES"] } });
  expect(cache.index!.size).toBe(0);
  rmSync(path);

  const manifestPath = `plugin/${manifest}`;
  const file = put(manifestPath, '{"version":"1.0.0"}');
  const stamps = new Map<string, string>();
  metadata(home, manifestPath, false, (stamp) => stamps.set(manifest, stamp));
  writeFileSync(file, '{"version":"2.0.0"}');
  const changed = fingerprint(home, "plugin", { pluginId, manifestStamps: stamps, cache });
  expect(changed).toMatchObject({ digest: null, integrity: {
    manifestReads: 1, hashed: 0, reused: 0, reasons: ["INTEGRITY_FILE_CHANGED", "INTEGRITY_NO_ELIGIBLE_FILES"],
  } });
  expect(cache.index!.size).toBe(0);
  if (process.getuid?.() !== 0) {
    chmodSync(file, 0);
    expect(read()).toMatchObject({ digest: null, integrity: { reasons: ["INTEGRITY_NO_ELIGIBLE_FILES", "INTEGRITY_READ_FAILED"] } });
  }
}));

test("P11 bounds the accumulated cache without truncating semantic fingerprints", () => {
  const index = createIntegrityCache(true, undefined);
  index.record(Array.from({ length: maxIntegrityEntries + 1 }, (_, i) => ({
    key: identity("key", String(i)), metadata: identity("metadata", String(i)), digest: identity("content", String(i)),
  })));
  expect(index.index!.size).toBe(1024);
  expect([...index.reasons]).toEqual(["INTEGRITY_INDEX_LIMIT"]);
});

test("a changed skill is reported for a plugin with hundreds of skills", () => fixture((home, put) => {
  put(".codex/config.toml", '[plugins."example@market"]\nenabled = true\n');
  put(join(payload, manifest), '{"name":"example","version":"1.0.0"}');
  for (let idx = 0; idx < 300; idx++) put(join(payload, `skills/skill-${idx}/SKILL.md`));
  const state = { home, stateHome: join(home, "state") };
  const save = (label: string) => saveSnapshot(label, discover(home, { home, path: "" }), state);
  const before = save("before");
  put(join(payload, "skills/skill-299/SKILL.md"), "changed");
  expect(compareSnapshots(before, save("after")).reasons).toEqual(["CONTENT_CHANGED"]);
  expect(readSnapshot("after", before.inventory.projectId, state).inventory.observations[0]!.content.integrity)
    .toMatchObject({ hashed: 301, reasons: [] });
}));
