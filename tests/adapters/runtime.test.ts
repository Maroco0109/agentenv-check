import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareSnapshots } from "../../src/domain/compare";
import { saveSnapshot } from "../../src/storage/snapshots";
import type { Snapshot } from "../../src/storage/snapshots";
import { runtimeMetadata } from "../../src/discovery/runtime-metadata";
import { discover } from "../../src/discovery/inventory";
import type { Envelope, Inventory, ProviderId } from "../../src/domain/model";

test("T03 matches npm metadata by package name and executable for each runtime", () => {
  const home = mkdtempSync(join(tmpdir(), "agentenv-runtime-"));
  try {
    const bin = join(home, "private bin");
    mkdirSync(bin);
    const runtimes: [ProviderId, string, string, string][] = [
      ["codex", "codex", "@openai/codex", "1.2.3-alpha.1+build"],
      ["claude-code", "claude", "@anthropic-ai/claude-code", "2.3.4"],
      ["omx", "omx", "oh-my-codex", "3.4.5"],
      ["omc", "omc", "oh-my-claude-sisyphus", "4.5.6"],
    ];
    for (const [, command, name, version] of runtimes) {
      const pkg = join(home, "node_modules", name);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version, bin: { [command]: "./main.js" } }));
      const executable = join(pkg, "main.js");
      writeFileSync(executable, "#!/bin/sh\nexit 55\n", { mode: 0o700 });
      symlinkSync(executable, join(bin, command));
    }

    const observations = discover(home, { home, path: bin }).observations.filter((item) => item.kind === "runtime");
    expect(observations.map((item) => [item.provider, item.version])).toEqual(runtimes.map(([provider, , , version]) => [provider, version]));
    for (const observation of observations) {
      expect(observation.source).toBe("npm-manifest");
      expect(observation.content.coverage).toBe("partial");
      expect(observation.content.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(observation.loaded).toBeNull();
    }
    expect(JSON.stringify(observations)).not.toContain(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T04 keeps version unknown for malformed and unmatched metadata", () => {
  const home = mkdtempSync(join(tmpdir(), "agentenv-runtime-"));
  try {
    const pkg = join(home, "node_modules", "@openai", "codex");
    mkdirSync(pkg, { recursive: true });
    const path = join(pkg, "main");
    writeFileSync(path, "candidate");
    const manifest = join(pkg, "package.json");
    writeFileSync(manifest, "{ broken");
    expect(runtimeMetadata("codex", "codex", path, home)).toMatchObject({ version: null, unreadable: true, fileDigest: null });
    writeFileSync(manifest, JSON.stringify({ name: "@openai/codex", version: "1.2.3", bin: { codex: "./other" } }));
    writeFileSync(join(pkg, "other"), "other executable");
    expect(runtimeMetadata("codex", "codex", path, home)).toMatchObject({ version: null, fileDigest: null });
    const nativeRoot = join(home, ".local/share/claude/versions");
    mkdirSync(nativeRoot, { recursive: true });
    const native = join(nativeRoot, "2.3.4");
    writeFileSync(native, "native");
    expect(runtimeMetadata("claude-code", "claude", realpathSync(native), home)).toMatchObject({ source: "native-version-path", version: "2.3.4" });
    const bundleDir = join(nativeRoot, "bundles/2.4.5@synthetic.1/claude.app/Contents/MacOS");
    mkdirSync(bundleDir, { recursive: true });
    const bundleExe = join(bundleDir, "claude");
    writeFileSync(bundleExe, "native bundle");
    expect(runtimeMetadata("claude-code", "claude", realpathSync(bundleExe), home).version).toBeNull();
    symlinkSync(bundleExe, join(nativeRoot, "2.4.5"));
    expect(runtimeMetadata("claude-code", "claude", realpathSync(bundleExe), home)).toMatchObject({ source: "native-version-path", version: "2.4.5" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T06 CLI exits unknown for two snapshots of an unversioned standalone launcher", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-runtime-")));
  try {
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 55\n", { mode: 0o700 });
    const entry = new URL("../../src/cli/main.ts", import.meta.url).pathname;
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, entry, ...args, "--json"], {
      cwd: home, env: { HOME: home, PATH: bin }, stdout: "pipe", stderr: "pipe",
    });
    for (const label of ["before", "after"]) {
      const result = run("snapshot", "save", label);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString()).unknown).toContain("VERSION_UNOBSERVED");
    }
    const result = run("diff", "before", "after");
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      result: "unknown", unknown: ["CONTENT_NOT_COMPARABLE"], data: { changes: [] },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T06 discovery and snapshot comparison preserve absolute PATH candidate order", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-runtime-")));
  try {
    const bins = [join(home, "first"), join(home, "second")];
    for (const bin of bins) {
      mkdirSync(bin);
      writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 55\n", { mode: 0o700 });
    }
    const state = { home, stateHome: join(home, "state") };
    const from = saveSnapshot("before", discover(home, { home, path: bins.join(delimiter) }), state);
    const to = saveSnapshot("after", discover(home, { home, path: bins.toReversed().join(delimiter) }), state);
    const ids = (snapshot: Snapshot) => snapshot.inventory.observations.map(item => item.id);
    expect(ids(to)).toEqual(ids(from).toReversed());
    expect(compareSnapshots(from, to).changes).toMatchObject([{
      reasons: ["RUNTIME_PRIORITY_CHANGED"], candidateOrder: { before: ids(from), after: ids(to) },
    }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function addedRuntimes(testCase: (context: ReturnType<typeof addedRuntimeFixture>) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "aenv-p12-")));
  try {
    const context = addedRuntimeFixture(home);
    testCase(context);
    expect(existsSync(context.marker)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function addedRuntimeFixture(home: string) {
  const bin = join(home, "private-bin");
  const pkg = join(home, "node_modules/@google/gemini-cli");
  const gemini = join(pkg, "bin/gemini.js");
  const agent = join(home, ".hermes/hermes-agent");
  const target = join(agent, ".hermes/bin/hermes");
  const wrapper = join(bin, "hermes");
  const head = "b".repeat(40);
  const tag = join(agent, ".git/refs/tags/v1.0.8");
  const marker = join(home, "unexpected-launch");
  function put(path: string, content: string, mode = 0o600) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode });
  }
  const script = `#!/bin/sh\nprintf unexpected > '${marker}'\nexit 93\n`;
  const validWrapper = `#!/bin/sh\nexec ${target} "$@"\n`;
  function manifest(name: string, target: string) {
    put(join(pkg, "package.json"), JSON.stringify({ name, version: "0.55.1", bin: { gemini: target } }));
  }
  put(gemini, script, 0o700);
  put(wrapper, validWrapper, 0o700);
  put(join(bin, "codex"), script, 0o700);
  symlinkSync(gemini, join(bin, "gemini"));
  put(target, script, 0o700);
  put(join(agent, "pyproject.toml"), '[project]\nname = "hermes-agent"\nversion = "1.0.6"\n');
  put(join(agent, ".git/HEAD"), `${head}\n`);
  put(tag, `${head}\n`);
  manifest("@google/gemini-cli", "bin/gemini.js");
  return { home, bin, gemini, agent, target, wrapper, head, tag, marker, validWrapper, put, manifest };
}

test("P12 Gemini requires package name and bin target to match the PATH executable", () => addedRuntimes(({ gemini, home, manifest, put }) => {
  const inspect = () => runtimeMetadata("gemini", "gemini", gemini, home);
  expect(inspect()).toMatchObject({ version: "0.55.1", source: "npm-manifest" });
  manifest("wrong-package", "bin/gemini.js");
  expect(inspect().version).toBeNull();
  put(join(dirname(gemini), "other.js"), "different executable", 0o700);
  manifest("@google/gemini-cli", "bin/other.js");
  expect(inspect().version).toBeNull();
}));

test("P12 Hermes resolves only its fixed wrapper or direct launcher and separates the detached source tag", () => addedRuntimes(({ agent, bin, head, home, put, tag, target, validWrapper, wrapper }) => {
  const inspect = () => discover(home, { home, path: bin }).observations.find(row => row.provider === "hermes")!;
  const observed = inspect();
  expect(observed).toMatchObject({ version: "1.0.6", source: "hermes-project", sourceTag: "v1.0.8" });
  rmSync(wrapper);
  symlinkSync(target, wrapper);
  expect(inspect()).toMatchObject({ version: "1.0.6", sourceTag: "v1.0.8" });
  rmSync(wrapper);
  put(wrapper, validWrapper, 0o700);

  put(join(agent, ".git/HEAD"), "ref: refs/heads/local\n");
  expect(inspect()).toMatchObject({ version: "1.0.6" });
  expect(inspect().sourceTag).toBeUndefined();
  put(join(agent, ".git/HEAD"), `${head}\n`);
  put(tag, `${"a".repeat(40)}\n`);
  expect(inspect().sourceTag).toBeUndefined();
  put(tag, `${head}\n`);
  const secondTag = join(dirname(tag), "v1.0.9");
  put(secondTag, `${head}\n`);
  expect(inspect().sourceTag).toBeUndefined();
  rmSync(secondTag);

  for (const script of [validWrapper + ":\n", validWrapper.replace(target, join(home, "other")),
    validWrapper.replace(target, '$(printf "/fake/bin/hermes")')]) {
    put(wrapper, script, 0o700);
    expect(inspect()).toMatchObject({ version: null, source: "path" });
    expect(inspect().sourceTag).toBeUndefined();
  }
  put(wrapper, validWrapper, 0o700);
  put(join(agent, "pyproject.toml"), '[project]\nname = "other-project"\nversion = "1.0.6"\n');
  expect(inspect().version).toBeNull();
  put(join(agent, "pyproject.toml"), '[project]\nname = "hermes-agent"\ndynamic = ["version"]\n');
  expect(inspect().version).toBeNull();
}));

test("P12 diagnostic candidates stay outside lifecycle, provider query and probe support", () => addedRuntimes(({ bin, home }) => {
  const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
  const run = (args: string[], human = false) => {
    const command = Bun.spawnSync([process.execPath, entry, ...args, ...(human ? [] : ["--json"])], {
      env: { HOME: home, PATH: bin, XDG_STATE_HOME: join(home, "state"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      cwd: home, stdout: "pipe", stderr: "pipe", timeout: 5_000,
    });
    expect(command.stderr.toString()).toBe("");
    const text = command.stdout.toString();
    expect(text).not.toContain(home);
    return { exit: command.exitCode, text, report: (human ? null : JSON.parse(text)) as Envelope };
  };
  const rows = (run(["doctor"]).report.data as Inventory).observations;
  expect(rows.find(row => row.provider === "gemini")).toMatchObject({ version: "0.55.1", source: "npm-manifest" });
  expect(rows.find(row => row.provider === "hermes")).toMatchObject({ version: "1.0.6", source: "hermes-project", sourceTag: "v1.0.8" });
  const human = run(["doctor"], true).text;
  for (const text of ["Gemini", "0.55.1", "Hermes", "1.0.6", "v1.0.8"]) expect(human).toContain(text);
  expect(human.split("\n").find(line => line.includes("Hermes"))).toContain("executable version unobserved");
  expect(run(["init"]).report.data).toMatchObject({ desired: { providers: ["codex"] } });
  expect(run(["snapshot", "save", "diagnostic"]).exit).toBe(0);
  for (const provider of ["gemini", "hermes"]) {
    expect(run(["init", "--providers", provider]).exit).toBe(2);
    expect(run(["doctor", "--query-provider", provider]).exit).toBe(2);
    expect(run(["probe", "--provider", provider, "--fixture", "self-test", "--snapshot", "diagnostic"]).exit).toBe(2);
  }
  expect(run(["probe", "--provider", "codex", "--fixture", "self-test", "--snapshot", "diagnostic"]).exit).toBe(0);
}));
