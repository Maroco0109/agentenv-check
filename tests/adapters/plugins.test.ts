import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope, Inventory } from "../../src/domain/model";
import { discoverPlugins } from "../../src/providers/plugins";
import { discover } from "../../src/discovery/inventory";
import { compareSnapshots } from "../../src/domain/compare";
import { saveSnapshot } from "../../src/storage/snapshots";

function fixtures(run: (roots: { home: string; project: string; put: (path: string, data: string | object) => void }) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-plugin-")));
  const home = join(root, "synthetic home");
  const project = join(root, "synthetic project");
  mkdirSync(home);
  mkdirSync(project);
  const put = (path: string, data: string | object) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
  };
  try { run({ home, project, put }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

test("T03 Codex independently observes trusted project config and cache content", () => fixtures(({ home, project, put }) => {
  put(join(home, ".codex/config.toml"), `[plugins."private-plugin@private-market"]\nenabled = true\n[projects."${project}"]\ntrust_level = "trusted"\n`);
  put(join(project, ".codex/config.toml"), '[plugins."private-plugin@private-market"]\nenabled = false\n');
  const cache = join(home, ".codex/plugins/cache/private-market/private-plugin/local");
  put(join(cache, ".codex-plugin/plugin.json"), { version: "1.0.0" });
  put(join(cache, "skills/example/SKILL.md"), "synthetic first");
  put(join(home, ".codex/plugins/cache/private-market/retired/9.9.9/.codex-plugin/plugin.json"), { version: "9.9.9" });
  const displayNames = new Map<string, string>();
  const before = discoverPlugins(home, project, displayNames);
  const user = before.observations.find((item) => item.scope === "user");
  expect(user).toMatchObject({ version: "1.0.0", enabled: true, installed: null, loaded: null, verified: null });
  expect(before.observations.find((item) => item.scope === "project")?.enabled).toBe(false);
  expect(before.observations.find((item) => item.version === "9.9.9")).toMatchObject({ installed: null, enabled: null });
  put(join(cache, "skills/example/SKILL.md"), "synthetic second");
  const after = discoverPlugins(home, project);
  expect(after.observations.find((item) => item.id === user?.id)?.content.digest).not.toBe(user?.content.digest);
  expect(after.observations.find((item) => item.id === user?.id)?.version).toBe("1.0.0");
  expect(JSON.stringify(after)).not.toMatch(/synthetic|private-plugin|private-market/);
  expect(displayNames.get(user?.id ?? "")).toBe("private-plugin@private-market");
  expect(JSON.stringify(before)).not.toContain("private-plugin");
}));

test("T03 Claude separates scopes and never promotes activation to runtime evidence", () => fixtures(({ home, project, put }) => {
  const path = join(home, ".claude/plugins/cache/omc/oh-my-claudecode/1.4.0");
  put(join(path, ".claude-plugin/plugin.json"), { version: "1.4.0" });
  put(join(home, ".claude/plugins/installed_plugins.json"), {
    version: 2, plugins: {
      "oh-my-claudecode@omc": [
        { scope: "user", version: "1.4.0", installPath: path, gitCommitSha: "a".repeat(40) },
        { scope: "project", projectPath: project, version: "1.5.0" },
        { scope: "project", projectPath: join(project, "other"), version: "2.0.0" },
      ],
    },
  });
  put(join(home, ".claude/settings.json"), { enabledPlugins: { "oh-my-claudecode@omc": true } });
  put(join(project, ".claude/settings.json"), { enabledPlugins: { "oh-my-claudecode@omc": false } });
  put(join(project, ".claude/settings.local.json"), { enabledPlugins: { "oh-my-claudecode@omc": true } });
  const result = discoverPlugins(home, project);
  expect(result.observations).toHaveLength(3);
  expect(result.observations.find((item) => item.scope === "user")).toMatchObject({
    provider: "claude-code", source: "omc-marketplace", version: "1.4.0", installed: true, enabled: true, loaded: null, verified: null,
  });
  expect(result.observations.find((item) => item.scope === "project")).toMatchObject({ version: "1.5.0", enabled: false });
  expect(result.observations.find((item) => item.scope === "local")).toMatchObject({ version: null, installed: null, enabled: true });
  expect(JSON.stringify(result)).not.toContain(path);
}));

test("T04 incomplete sources and untrusted project settings stay unknown", () => fixtures(({ home, project, put }) => {
  put(join(project, ".codex/config.toml"), '[plugins."plugin@market"]\nenabled = true\n');
  put(join(home, ".claude/plugins/installed_plugins.json"), { version: 400, plugins: {} });
  const result = discoverPlugins(home, project);
  expect(result.coverage).toBe("partial");
  expect(result.reasons).toContain("CLAUDE_PLUGIN_INDEX_UNSUPPORTED");
  expect(result.observations[0]).toMatchObject({ scope: "project", enabled: null, installed: null });
  expect(result.observations[0]?.reasons).toContain("CODEX_PROJECT_TRUST_UNCONFIRMED");
}));

test("T04 refuses linked content and keeps multiple cache versions ambiguous", () => fixtures(({ home, project, put }) => {
  const path = join(home, ".codex/plugins/cache/market/plugin");
  put(join(path, "1.0.0/.codex-plugin/plugin.json"), { version: "1.0.0" });
  put(join(project, "fixture.md"), "synthetic unrelated data");
  const target = join(path, "1.0.0/skills/example");
  mkdirSync(target, { recursive: true });
  symlinkSync(join(project, "fixture.md"), join(target, "SKILL.md"));
  expect(discoverPlugins(home, project).observations[0]?.content.digest).toBeNull();
  put(join(path, "2.0.0/.codex-plugin/plugin.json"), { version: "2.0.0" });
  const [plugin] = discoverPlugins(home, project).observations;
  expect(plugin).toMatchObject({ version: null, installed: null });
  expect(plugin?.reasons).toContain("MULTIPLE_CACHED_VERSIONS");
}));

test("T06 cache observations ignore files without an allowlisted dotted extension", () => fixtures(({ home, project, put }) => {
  const path = join(home, ".codex/plugins/cache/market/plugin/1.0.0");
  put(join(path, ".codex-plugin/plugin.json"), { version: "1.0.0" });
  put(join(path, "scripts/oddlyNamedjs"), "synthetic initial value");
  const before = discoverPlugins(home, project).observations[0]?.content.digest;
  expect(before).toBeString();
  put(join(path, "scripts/oddlyNamedjs"), "synthetic updated value");
  expect(discoverPlugins(home, project).observations[0]?.content.digest).toBe(before);
}));

test("T06 footprint stores only a rule version and hash of the file set", () => fixtures(({ home, project, put }) => {
  const cache = join(home, ".codex/plugins/cache/example/sample/local");
  put(join(cache, ".codex-plugin/plugin.json"), { version: "1.0.0" });
  put(join(cache, "skills/private-filename/SKILL.md"), "fixture content");
  const content = () => discoverPlugins(home, project).observations[0]!.content;
  const first = content();
  expect(first).toMatchObject({ ruleVersion: "plugin-content-v2", coverage: "partial" });
  expect(first.fileSetDigest).toMatch(/^[a-f0-9]{64}$/);
  put(join(cache, "skills/private-filename/SKILL.md"), "changed content");
  expect(content().fileSetDigest).toBe(first.fileSetDigest);
  expect(content().digest).not.toBe(first.digest);
  put(join(cache, "commands/private-command.md"), "new content");
  expect(content().fileSetDigest).not.toBe(first.fileSetDigest);
  expect(JSON.stringify(content())).not.toMatch(/private-filename|private-command|fixture content/);
}));

test("T06 broken linked directories and broken linked files make fingerprint incomplete", () => fixtures(({ home, project, put }) => {
  for (const kind of ["dir", "file"]) {
    const cache = join(home, `.codex/plugins/cache/example/${kind}/local`);
    put(join(cache, ".codex-plugin/plugin.json"), { version: "1.0.0" });
    if (kind === "file") mkdirSync(join(cache, "skills"));
    const destination = join(cache, kind === "file" ? "skills/SKILL.md" : "skills");
    symlinkSync(join(project, "missing"), destination);
  }
  const observed = discoverPlugins(home, project).observations;
  expect(observed).toHaveLength(2);
  for (const { content } of observed) {
    expect(content).toMatchObject({ digest: null, coverage: "unknown", integrity: { reasons: ["INTEGRITY_LINK_UNSAFE"] } });
  }
}));

test("T04 an absent or malformed declaration never promotes the cache folder to a version", () => fixtures(({ home, project, put }) => {
  const base = join(home, ".codex/plugins/cache/example/sample/1.2.3/.codex-plugin/plugin.json");
  put(base, { version: { unexpected: "structure" } });
  const invalid = discoverPlugins(home, project).observations[0]!;
  expect(invalid.version).toBeNull();
  expect(invalid.reasons).toContain("PLUGIN_MANIFEST_VERSION_INVALID");
  expect(invalid.pluginEvidence?.folder).toBe("1.2.3");
  put(base, { name: "sample" });
  const absent = discoverPlugins(home, project).observations[0]!;
  expect(absent.version).toBeNull();
  expect(absent.pluginEvidence?.folder).toBe("1.2.3");
  expect(absent.reasons).toContain("PLUGIN_MANIFEST_VERSION_UNOBSERVED");
}));


test("T06 opposite unreadable Claude scopes never produce an inferred scope move", () => fixtures(({ home, project, put }) => {
  const user = join(home, ".claude/settings.json");
  const scoped = join(project, ".claude/settings.json");
  const settings = { enabledPlugins: { "format@example": true } };
  const state = { home, stateHome: join(home, "state") };
  put(user, settings);
  put(scoped, "{");
  const before = saveSnapshot("before", discover(project, { home, path: "" }), state);
  put(user, "{");
  put(scoped, settings);
  const after = saveSnapshot("after", discover(project, { home, path: "" }), state);
  expect(before.inventory.reasons).toContain("CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE");
  expect(after.inventory.reasons).toContain("CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE");
  expect(compareSnapshots(before, after)).toMatchObject({
    result: "unknown", changes: [],
    unknown: ["EXTENSION_SOURCE_NOT_COMPARABLE", "INVENTORY_INCOMPLETE", "SCOPE_NOT_COMPARABLE"],
  });
}));

test("P8 checks declaration names and retains disagreeing versions by source", () => fixtures(({ home, project, put }) => {
  const cache = join(home, ".codex/plugins/cache/example/sample/1.2.3");
  const read = () => discoverPlugins(home, project).observations[0]!;
  put(join(cache, "skills/sample/SKILL.md"), "fixture");
  expect(read()).toMatchObject({ version: null, pluginEvidence: { folder: "1.2.3" } });
  expect(read().reasons).toContain("PLUGIN_MANIFEST_MISSING");

  put(join(cache, "plugin.json"), { version: "2.0.0" });
  put(join(cache, ".claude-plugin/plugin.json"), { version: "3.0.0" });
  expect(read().version).toBeNull();
  put(join(cache, "plugin.json"), { name: "wrong-package", version: "2.0.0" });
  expect(read().version).toBeNull();
  expect(read().reasons).toContain("PLUGIN_MANIFEST_NAME_MISMATCH");

  put(join(cache, ".codex-plugin/plugin.json"), { version: "1.0.0" });
  put(join(cache, "plugin.json"), { name: "sample", version: "2.0.0" });
  put(join(cache, ".claude-plugin/plugin.json"), { name: "sample", version: "3.0.0" });
  expect(read()).toMatchObject({ version: null, pluginEvidence: { codex: "1.0.0", root: "2.0.0", claude: "3.0.0", folder: "1.2.3" } });
  expect(read().reasons).toContain("PLUGIN_MANIFEST_VERSION_CONFLICT");
}));

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const pluginCanary = "p8-private";

function pluginCli(home: string, project: string, bin = "") {
  const stateHome = join(home, "state");
  const safe = (text: string) => {
    for (const value of [home, project, pluginCanary]) expect(text).not.toContain(value);
  };
  return {
    stateHome,
    safe,
    run<T = Inventory>(args: string[], vendorPlugins?: object) {
      const command = Bun.spawnSync([
        process.execPath, entry, ...args, "--project", project, "--json",
        ...(vendorPlugins === undefined ? [] : ["--evidence-stdin"]),
      ], {
        cwd: project, env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: home, PATH: bin, XDG_STATE_HOME: stateHome },
        stdin: vendorPlugins === undefined ? "ignore" : Buffer.from(JSON.stringify({ schemaVersion: 1, vendorPlugins })),
        stdout: "pipe", stderr: "pipe", timeout: 5_000,
      });
      const stdout = command.stdout.toString();
      const stderr = command.stderr.toString();
      safe(stdout + stderr);
      expect(stderr).toBe("");
      return { exit: command.exitCode, report: JSON.parse(stdout) as Envelope & { data: T } };
    },
  };
}

function codexListRow(name: string, marketplaceName: string, version: string, enabled = true) {
  return { pluginId: `${name}@${marketplaceName}`, marketplaceName, version, enabled, installed: true };
}

test("P8 reproduces 15 static external versions before attaching 21 vendor installations", () => fixtures(({ home, project, put }) => {
  const market = `${pluginCanary}-market`;
  const codex = Array.from({ length: 13 }, (_, i) => {
    const name = i === 0 ? "oh-my-claudecode" : `${pluginCanary}-${i}`;
    const marketplace = i === 0 ? "omc" : market;
    const version = i === 0 ? "5.30.0" : `2.${i}.0`;
    const manifest = [".codex-plugin/plugin.json", "plugin.json", ".claude-plugin/plugin.json"][i % 3]!;
    put(join(home, ".codex/plugins/cache", marketplace, name, "local", manifest), { name, version });
    return codexListRow(name, marketplace, version, i > 0);
  });
  put(join(home, ".codex/config.toml"), codex.map(row => `[plugins."${row.pluginId}"]\nenabled = ${row.enabled}\n`).join(""));
  for (let i = 0; i < 14; i++) {
    put(join(home, ".codex/plugins/cache", market, `retired-${i}/1.0.0/plugin.json`), { name: `retired-${i}`, version: "1.0.0" });
  }
  const claude = [
    { id: "oh-my-claudecode@omc", version: "5.29.1", scope: "user", enabled: true },
    { id: `external@${market}`, version: "1.4.0", scope: "user", enabled: false },
  ];
  put(join(home, ".claude/plugins/installed_plugins.json"), { version: 2, plugins: Object.fromEntries(claude.map(row => {
    const [name, marketplace] = row.id.split("@");
    const installPath = join(home, ".claude/plugins/cache", marketplace!, name!, row.version);
    put(join(installPath, ".claude-plugin/plugin.json"), { name, version: row.version });
    return [row.id, [{ scope: row.scope, version: row.version, installPath }]];
  })) });
  put(join(home, ".claude/settings.json"), { enabledPlugins: Object.fromEntries(claude.map(row => [row.id, row.enabled])) });
  const bin = join(home, "bin");
  const marker = join(project, "unexpected-launch");
  const script = `#!/bin/sh\nprintf unexpected > '${marker}'\nexit 92\n`;
  for (const command of ["codex", "claude", "harnessctl"]) {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, command), script, { mode: 0o700 });
  }
  const omcRoot = join(home, "node_modules/oh-my-claude-sisyphus");
  put(join(omcRoot, "package.json"), { name: "oh-my-claude-sisyphus", version: "5.29.0", bin: { omc: "bin/omc" } });
  mkdirSync(join(omcRoot, "bin"));
  writeFileSync(join(omcRoot, "bin/omc"), script, { mode: 0o700 });
  symlinkSync(join(omcRoot, "bin/omc"), join(bin, "omc"));

  const cli = pluginCli(home, project, bin);
  const baseline = cli.run(["doctor"]).report.data;
  const external = baseline.observations.filter(row => row.kind === "plugin" && row.scope === "user");
  expect(external.map(row => row.version).sort()).toEqual([...codex, ...claude].map(row => row.version).sort());
  expect(external.filter(row => row.provider === "codex").every(row => row.installed === null)).toBe(true);
  expect(baseline.observations.some(row => row.pluginEvidence?.vendor !== undefined)).toBe(false);
  expect(baseline.observations.find(row => row.provider === "omc")).toMatchObject({ kind: "runtime", version: "5.29.0" });

  const builtin = Array.from({ length: 6 }, (_, i) => ({ id: `${pluginCanary}-${i}@builtin`, scope: "user", enabled: true, version: "unknown" }));
  const vendorPlugins = {
    codex: { installed: codex.map(row => ({ ...row, source: { path: home, token: pluginCanary, endpoint: "https://p8-private.invalid/" } })), available: [codexListRow("unused", market, "9.9.9")] },
    "claude-code": [...claude, ...builtin],
  };
  const supplied = cli.run(["doctor"], vendorPlugins).report.data;
  expect(supplied.vendorProviders?.toSorted()).toEqual(["claude-code", "codex"]);
  const vendor = supplied.observations.filter(row => row.pluginEvidence?.vendor?.installed === true);
  const builtinRows = vendor.filter(row => row.source === "vendor-builtin");
  expect(vendor.filter(row => row.provider === "codex")).toHaveLength(13);
  expect(vendor.filter(row => row.provider === "claude-code")).toHaveLength(8);
  expect(vendor.filter(row => typeof row.pluginEvidence?.vendor?.enabled === "boolean")).toHaveLength(21);
  expect(vendor.filter(row => row.pluginEvidence?.vendor?.version !== null)).toHaveLength(15);
  expect(builtinRows).toHaveLength(6);
  expect(builtinRows.every(row => row.version === null && row.pluginEvidence?.vendor?.builtin && row.pluginEvidence.vendor.version === null)).toBe(true);
  expect(vendor.every(row => row.loaded === null && row.verified === null && !row.reasons.includes("ISOLATED_PROFILE_ONLY"))).toBe(true);
  expect(supplied.observations.filter(row => row.kind === "plugin" && !row.pluginEvidence?.vendor)).toHaveLength(14);
  expect(supplied.observations.some(row => row.version === "9.9.9")).toBe(false);
  expect(existsSync(cli.stateHome)).toBe(false);

  const saved = cli.run(["snapshot", "save", "vendor"], vendorPlugins);
  expect(saved.report.scope.projectId).toMatch(/^[a-f0-9]{64}$/);
  const raw = readFileSync(join(cli.stateHome, "agentenv-check/projects", saved.report.scope.projectId!, "snapshot-vendor.json"), "utf8");
  cli.safe(raw);
  cli.run(["snapshot", "save", "without-vendor"]);
  const diff = cli.run<{ changes: unknown[] }>(["diff", "vendor", "without-vendor"]);
  expect(diff.exit).toBe(3);
  expect(diff.report.data.changes).toEqual([]);
  expect(cli.run(["probe", "--provider", "codex", "--fixture", "self-test", "--snapshot", "vendor"]).report.reasons).toEqual(["PROBE_TARGET_UNOBSERVED"]);
  for (const provider of ["codex", "claude-code"]) expect(cli.run(["doctor", "--query-provider", provider]).exit).toBe(3);
  expect(existsSync(marker)).toBe(false);
}));

test("P8 matches full marketplace IDs and leaves ambiguous, duplicate and foreign claims unbound", () => fixtures(({ home, project, put }) => {
  put(join(home, ".codex/config.toml"), [
    '[plugins."collision@alpha"]\nenabled = false',
    '[plugins."collision@beta"]\nenabled = true',
    '[plugins."scoped@alpha"]\nenabled = true',
    `[projects."${project}"]\ntrust_level = "trusted"`,
  ].join("\n"));
  put(join(project, ".codex/config.toml"), '[plugins."scoped@alpha"]\nenabled = false\n');
  put(join(project, ".claude/settings.json"), { enabledPlugins: { "scoped@alpha": true } });
  put(join(home, ".codex/plugins/cache/alpha/collision/local/plugin.json"), { name: "collision", version: "1.0.0" });
  put(join(home, ".codex/plugins/cache/beta/collision/local/plugin.json"), { name: "collision", version: "2.0.0" });
  const duplicate = codexListRow("duplicate", "alpha", "8.0.0");
  const result = pluginCli(home, project).run(["doctor"], {
    codex: { installed: [
      codexListRow("collision", "beta", "2.1.0", false), codexListRow("scoped", "alpha", "3.0.0"),
      duplicate, { ...duplicate, version: "8.1.0" },
      { ...codexListRow("synced-only", "alpha", "7.0.0"), syncedOnly: true },
    ] },
    "claude-code": [
      { id: "scoped@alpha", scope: "project", projectPath: join(project, pluginCanary), enabled: false, version: "9.9.0" },
      { id: "session@builtin", scope: "session", enabled: true, version: "9.9.1" },
      { id: "remote@synced", scope: "user" },
    ],
  });
  expect(result.exit).toBe(3);
  expect(result.report.data.reasons).toEqual(expect.arrayContaining(["VENDOR_PLUGIN_DUPLICATE", "VENDOR_PLUGIN_SCOPE_AMBIGUOUS"]));
  const rows = result.report.data.observations;
  expect(rows.find(row => row.version === "1.0.0")?.pluginEvidence?.vendor).toBeUndefined();
  expect(rows.find(row => row.version === "2.0.0")).toMatchObject({
    provider: "codex", scope: "user", pluginEvidence: {
      local: { installed: null, enabled: true }, vendor: { version: "2.1.0", enabled: false, installed: true },
    },
  });
  expect(rows.filter(row => row.pluginEvidence?.vendor)).toHaveLength(1);
  expect(rows.filter(row => row.provider === "claude-code")).toEqual([expect.objectContaining({ scope: "project", enabled: true, installed: null })]);
}));

test("P8 checks supplied project paths before any vendor scope fallback", () => fixtures(({ home, project, put }) => {
  const names = ["foreign", "invalid", "matching", "absent"];
  put(join(home, ".codex/config.toml"), names.map(name => `[plugins."${name}@example"]\nenabled = true\n`).join(""));
  put(join(home, ".claude/settings.json"), {
    enabledPlugins: Object.fromEntries(names.map(name => [`${name}@example`, true])),
  });
  const baseline = new Map<string, string>();
  discoverPlugins(home, project, baseline);
  const cli = pluginCli(home, project);
  for (const scope of [undefined, "unknown", "user"]) {
    const variants = [
      { projectPath: join(project, pluginCanary) },
      { projectPath: scope === undefined ? null : `relative-${pluginCanary}` },
      { projectPath: project },
      {},
    ];
    const codex = names.map((name, idx) => ({
      ...codexListRow(name, "example", "1.2.3"), ...variants[idx], scope,
    }));
    const claude = names.map((name, idx) => ({
      id: `${name}@example`, version: "1.2.3", enabled: true, ...variants[idx], scope,
    }));
    const result = cli.run(["doctor"], { codex: { installed: codex }, "claude-code": claude });
    expect(result.exit).toBe(3);
    expect(result.report.reasons).toContain("VENDOR_PLUGIN_PROJECT_UNOBSERVED");
    const rows = result.report.data.observations;
    expect(rows).toHaveLength(8);
    const linked = rows.filter((row) => row.pluginEvidence?.vendor);
    expect(linked.map((row) => baseline.get(row.id)).sort())
      .toEqual(["absent@example", "absent@example", "matching@example", "matching@example"]);
    const vendorScope = scope === "user" ? "user" : undefined;
    expect(linked.every((row) => row.scope === "user" && row.pluginEvidence?.vendor?.scope === vendorScope)).toBe(true);
  }
}));

test("P8 an indexed Claude declaration conflict is visible without reducing membership coverage", () => fixtures(({ home, project, put }) => {
  const cache = join(home, ".claude/plugins/cache/example/sample/local");
  put(join(cache, ".claude-plugin/plugin.json"), { name: "sample", version: "2.0.0" });
  put(join(cache, "plugin.json"), { name: "sample", version: "3.0.0" });
  put(join(home, ".claude/plugins/installed_plugins.json"), {
    version: 2, plugins: { "sample@example": [{ scope: "user", version: "2.0.0", installPath: cache }] },
  });
  const cli = pluginCli(home, project);
  const doctor = cli.run(["doctor"]);
  expect(doctor.exit).toBe(3);
  expect(doctor.report.reasons).toEqual(["PLUGIN_MANIFEST_VERSION_CONFLICT"]);
  expect(doctor.report.data.coverage).toBe("complete");
  expect(doctor.report.data.observations).toEqual([expect.objectContaining({
    installed: true, version: null,
    pluginEvidence: expect.objectContaining({ root: "3.0.0", claude: "2.0.0" }),
  })]);
  const saved = cli.run(["snapshot", "save", "manifest-conflict"]);
  expect(saved.exit).toBe(3);
  expect(saved.report.reasons).toEqual(["PLUGIN_MANIFEST_VERSION_CONFLICT"]);
  const snapshot = readFileSync(join(cli.stateHome, "agentenv-check/projects", saved.report.scope.projectId!, "snapshot-manifest-conflict.json"), "utf8");
  expect(JSON.parse(snapshot).inventory).toMatchObject({
    coverage: "complete", reasons: ["PLUGIN_MANIFEST_VERSION_CONFLICT"], observations: doctor.report.data.observations,
  });
  for (const args of [["doctor"], ["snapshot", "save", "manifest-conflict-human"]]) {
    const result = Bun.spawnSync([process.execPath, entry, ...args, "--project", project], {
      cwd: project, env: { HOME: home, PATH: "", XDG_STATE_HOME: cli.stateHome, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    expect(result.exitCode).toBe(3);
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toContain("PLUGIN_MANIFEST_VERSION_CONFLICT");
    cli.safe(result.stdout.toString());
  }
}));

test("a Codex cache folder replaced by a link is never reported as removed", () => fixtures(({ home, project, put }) => {
  const cache = join(home, ".codex/plugins/cache");
  for (const name of ["alpha", "beta"]) put(join(cache, `market/${name}/1.0.0/.codex-plugin/plugin.json`), { name, version: "1.0.0" });
  const state = { home, stateHome: join(home, "state") };
  const save = (label: string) => saveSnapshot(label, discover(project, { home, path: "" }), state);
  const before = save("before");
  for (const [index, folder] of ["market/beta", "market"].entries()) {
    renameSync(join(cache, folder), join(home, `moved-${index}`));
    symlinkSync(join(home, `moved-${index}`), join(cache, folder));
    const after = save(`after-${index}`);
    expect(after.inventory).toMatchObject({ coverage: "partial", reasons: ["CODEX_CACHE_UNAVAILABLE"] });
    expect(compareSnapshots(before, after)).toMatchObject({
      result: "unknown", changes: [], unknown: expect.arrayContaining(["OBSERVATION_PRESENCE_NOT_COMPARABLE"]),
    });
  }
}));

test("a CLI reachable only through a skipped PATH entry is never reported as removed", () => fixtures(({ home, project, put }) => {
  const bin = join(home, "bin");
  put(join(bin, "gemini"), "synthetic");
  chmodSync(join(bin, "gemini"), 0o755);
  const state = { home, stateHome: join(home, "state") };
  const save = (label: string, path: string) => saveSnapshot(label, discover(project, { home, path }), state);
  const before = save("before", bin);
  expect(before.inventory.observations.map((item) => item.provider)).toEqual(["gemini"]);
  for (const [index, path] of ["./bin", "/nonexistent:"].entries()) {
    const after = save(`after-${index}`, path);
    expect(after.inventory).toMatchObject({ coverage: "partial", reasons: ["PATH_ENTRY_UNOBSERVED"] });
    expect(compareSnapshots(before, after)).toMatchObject({ result: "unknown", changes: [] });
  }
  expect(compareSnapshots(before, save("gone", "/nonexistent")).reasons).toEqual(["OBSERVATION_REMOVED"]);
}));
