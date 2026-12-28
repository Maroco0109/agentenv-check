import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, identity, maxIntegrityEntries, projectIdentity } from "../../src/domain/model";
import type { Inventory } from "../../src/domain/model";
import { createJson, projectDir, readJson } from "../../src/storage/files";
import { listSnapshots, readSnapshot, saveSnapshot } from "../../src/storage/snapshots";
import type { Snapshot } from "../../src/storage/snapshots";
import { runProbe } from "../../src/probes";

const projectId = identity("project");
const secondId = identity("other-project");
const inventory: Inventory = { projectId, coverage: "complete", observations: [], reasons: [] };

function fixture(run: (home: string, stateHome: string) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "aenv-storage-")));
  try { run(home, join(home, "state")); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

test("T07 snapshot names are immutable and project-local", () => fixture((home, stateHome) => {
  const options = { home, stateHome };
  expect(listSnapshots(projectId, options)).toEqual({ snapshots: [], unreadable: [] });
  expect(existsSync(stateHome)).toBe(false);
  const first = saveSnapshot("before", inventory, options);
  expect(() => saveSnapshot("before", inventory, options)).toThrow("STATE_FILE_EXISTS");
  expect(readSnapshot("before", projectId, options)).toEqual(first);
  expect(listSnapshots(projectId, options)).toEqual({ snapshots: [first], unreadable: [] });
  expect(() => readSnapshot("before", secondId, options)).toThrow("STATE_FILE_MISSING");
  expect(saveSnapshot("before", { ...inventory, projectId: secondId }, options).id).not.toBe(first.id);
  const dir = projectDir(projectId, false, options);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, "snapshot-before.json")).mode & 0o777).toBe(0o600);
}));

test("P11 validates closed integrity entries when reading snapshots with a matching digest", () => fixture((home, stateHome) => {
  const options = { home, stateHome };
  const entry = { key: digest("file-key"), metadata: digest("file-metadata"), digest: digest("file-content") };
  const stored = saveSnapshot("indexed", { ...inventory, integrityIndex: [entry] }, options);
  expect(readSnapshot("indexed", projectId, options)).toEqual(stored);
  const dir = projectDir(projectId, false, options);
  const { id, ...body } = stored;
  expect(id).toBe(digest(JSON.stringify(body)));
  for (const [index, integrityIndex] of [
    [1, [{ ...entry, path: "private-path" }]],
    [2, [{ ...entry, metadata: "x".repeat(64) }]],
    [3, [entry, { ...entry, metadata: digest("different") }]],
  ] as const) {
    const label = `bad-${index}`;
    const tampered = { ...body, label, inventory: { ...inventory, integrityIndex } };
    createJson(join(dir, `snapshot-${label}.json`), { ...tampered, id: digest(JSON.stringify(tampered)) }, options);
    expect(() => readSnapshot(label, projectId, options)).toThrow("INVALID_SNAPSHOT");
  }
}));

test("P11 omits an otherwise valid index when it would exceed the whole snapshot byte budget", () => fixture((home, stateHome) => {
  const options = { home, stateHome };
  const reasons = Array<string>(256).fill("A".repeat(96));
  const observations: Inventory["observations"] = Array.from({ length: 78 }, (_, index) => ({
    id: identity("plugin", String(index)), provider: "codex", kind: "plugin", scope: "user",
    source: null, version: null, revision: null,
    content: { digest: null, coverage: "unknown" },
    installed: null, enabled: null, loaded: null, verified: null, reasons,
  }));
  const integrityIndex = Array.from({ length: maxIntegrityEntries }, (_, index) => ({
    key: identity("key", String(index)), metadata: digest("file-metadata"), digest: digest("file-content"),
  }));
  const snapshot = saveSnapshot("near-limit", { ...inventory, observations, integrityIndex }, options);
  expect(snapshot.inventory.integrityIndex).toBeUndefined();
  expect(snapshot.inventory.integrityReasons).toEqual(["INTEGRITY_INDEX_SNAPSHOT_LIMIT"]);
  expect(readSnapshot("near-limit", projectId, options)).toEqual(snapshot);
}));

test("T07 rejects tampering, path escapes, extra fields and broad access", () => fixture((home, stateHome) => {
  const options = { home, stateHome };
  expect(() => saveSnapshot("../before", inventory, options)).toThrow("INVALID_SNAPSHOT_LABEL");
  expect(() => saveSnapshot("bad", { ...inventory, private: "/private/path" } as Inventory, options))
    .toThrow("INVALID_SNAPSHOT_INVENTORY");
  saveSnapshot("before", inventory, options);
  const dir = projectDir(projectId, false, options);
  const file = join(dir, "snapshot-before.json");
  const altered = readFileSync(file, "utf8").replace('"coverage":"complete"', '"coverage":"partial"');
  writeFileSync(file, altered);
  expect(() => readSnapshot("before", projectId, options)).toThrow("SNAPSHOT_DIGEST_MISMATCH");
  const broadened = join(dir, "snapshot-open.json");
  writeFileSync(broadened, "{}", { mode: 0o644 });
  expect(() => readJson(broadened, options)).toThrow("UNSAFE_STATE_FILE");
  expect(() => createJson(join(home, "outside.json"), {}, options)).toThrow("INVALID_STATE_FILE");
  expect(existsSync(join(home, "outside.json"))).toBe(false);
}));

test("T07 rejects linked state directories and overlapping personal state", () => fixture((home, stateHome) => {
  const external = join(home, "elsewhere");
  mkdirSync(external);
  symlinkSync(external, stateHome);
  expect(() => saveSnapshot("before", inventory, { home, stateHome })).toThrow("UNSAFE_STATE_DIRECTORY");
  expect(existsSync(join(external, "agentenv-check"))).toBe(false);
  const personal = join(home, ".local", "state", "harnessctl");
  expect(() => saveSnapshot("before", inventory, { home, stateHome: personal })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(personal)).toBe(false);
}));

test("T07 recognizes a published record after interruption before staging cleanup", () => fixture((home, stateHome) => {
  const options = { home, stateHome };
  const first = saveSnapshot("before", inventory, options);
  const dir = projectDir(projectId, false, options);
  const published = join(dir, "snapshot-before.json");
  const staged = join(dir, ".tmp-59f5ec63-e724-407c-b478-4c5e28f19fdd");
  linkSync(published, staged);
  expect(readSnapshot("before", projectId, options)).toEqual(first);
  expect(() => saveSnapshot("before", inventory, options)).toThrow("STATE_FILE_EXISTS");
  linkSync(published, join(home, "outside-link"));
  expect(() => readSnapshot("before", projectId, options)).toThrow("UNSAFE_STATE_FILE");
}));

test("T07 protects case variants before creating any state directory", () => fixture((home) => {
  const codex = join(home, ".codex");
  const harness = join(home, ".local", "state", "harnessctl");
  mkdirSync(codex);
  mkdirSync(harness, { recursive: true });
  const mixedHome = join(dirname(home), basename(home).toUpperCase());
  for (const stateHome of [
    join(home, ".CoDeX", "new"),
    join(home, ".local", "state", "HarnessCtl", "new"),
    join(mixedHome, ".cLaUdE", "uncreated"),
    join(mixedHome, ".CONFIG", "HARNESSCTL", "uncreated"),
  ]) {
    expect(() => projectDir(projectId, true, { home, stateHome })).toThrow("STATE_HOME_OVERLAP");
    expect(existsSync(stateHome)).toBe(false);
  }
  expect(existsSync(join(home, ".claude"))).toBe(false);
  expect(existsSync(join(home, ".config"))).toBe(false);
  expect(projectDir(projectId, true, { home, stateHome: join(home, ".codex-backups") }))
    .toContain(".codex-backups/agentenv-check/projects/");
  expect(projectDir(projectId, true, { home, stateHome: join(home, ".local/state/harnessctl-backup") }))
    .toContain("harnessctl-backup/agentenv-check/projects/");
}));

test("T07 rejects a different path sharing a protected directory inode", () => fixture((home) => {
  const physical = join(home, "redirected-agent-state");
  mkdirSync(physical);
  symlinkSync(physical, join(home, ".codex"));
  const stateHome = join(physical, "uncreated");
  expect(() => projectDir(projectId, true, { home, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(stateHome)).toBe(false);
}));

test("T07 retains the closest directory when a protected alias repeats an ancestor inode", () => fixture((home) => {
  symlinkSync(home, join(home, ".codex"));
  const stateHome = join(home, "uncreated");
  expect(() => projectDir(projectId, true, { home, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(stateHome)).toBe(false);

  const sibling = realpathSync(mkdtempSync(join(dirname(home), "aenv-storage-sibling-")));
  try {
    expect(projectDir(projectId, true, { home, stateHome: sibling }))
      .toBe(join(sibling, "agentenv-check", "projects", projectId));
  } finally {
    rmSync(sibling, { recursive: true, force: true });
  }
}));

test("T07 blocks state paths that contain an existing or dangling protected target", () => fixture((home, stateHome) => {
  const target = join(stateHome, "agentenv-check", "projects");
  const link = join(home, ".codex");
  symlinkSync(target, link);
  expect(() => projectDir(projectId, true, { home, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(stateHome)).toBe(false);

  mkdirSync(target, { recursive: true, mode: 0o700 });
  expect(() => projectDir(projectId, true, { home, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(join(target, projectId))).toBe(false);
}));

test("T07 checks protected redirects that resume after a missing path component", () => fixture((home, stateHome) => {
  const target = join(stateHome, "agentenv-check", "projects");
  symlinkSync(target, join(home, "indirect"));
  symlinkSync(stateHome + "/../indirect", join(home, ".codex"));
  expect(() => projectDir(projectId, true, { home, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(stateHome)).toBe(false);
}));

test("P9 CLI state writes reject overlaps with home and selected project settings", () => fixture((home) => {
  const project = join(home, "project");
  const projectAlias = join(home, "selected-project");
  mkdirSync(project);
  symlinkSync(project, projectAlias);
  const roots = [join(home, ".agents"), ...[".agents", ".codex", ".claude"].map(name => join(project, name))];
  const files = roots.map(path => {
    mkdirSync(path);
    return join(path, "original.json");
  });
  const mcp = join(project, ".mcp.json");
  files.push(mcp);
  for (const path of files) writeFileSync(path, '{"original":true}');
  const baseline = readdirSync(home, { recursive: true }).sort();
  const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
  const commands = [
    ["snapshot", "save", "blocked"], ["init", "--out", "blocked.json"],
    ["apply", "--plan", "blocked.json"], ["detach", "--apply"], ["rollback", "--receipt", "a".repeat(64)],
    ["probe", "--provider", "codex", "--fixture", "self-test", "--snapshot", "blocked"],
  ];
  for (const root of [...roots, mcp]) {
    for (const args of commands) {
      const result = Bun.spawnSync([process.execPath, entry, ...args, "--project", projectAlias, "--json"], {
        cwd: home, env: { HOME: home, PATH: "", XDG_STATE_HOME: join(root, "new-state"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
        stdout: "pipe", stderr: "pipe", timeout: 5_000,
      });
      expect(result.exitCode).toBe(4);
      expect(result.stderr.toString()).toBe("");
      expect(result.stdout.toString()).not.toContain(home);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({ result: "conflict", reasons: ["STATE_HOME_OVERLAP"] });
    }
  }
  expect(readdirSync(home, { recursive: true }).sort()).toEqual(baseline);
  for (const path of files) expect(readFileSync(path, "utf8")).toBe('{"original":true}');
}));

test("P9 blocks equal, ancestor and descendant paths through existing or dangling aliases", () => fixture((home, stateHome) => {
  const project = join(home, "project");
  mkdirSync(project);
  const candidate = join(stateHome, "agentenv-check");
  const mcp = join(project, ".mcp.json");
  symlinkSync(candidate, mcp);
  expect(() => projectDir(projectId, true, { home, project, stateHome })).toThrow("STATE_HOME_OVERLAP");
  rmSync(mcp);
  symlinkSync(join(candidate, "nested", "mcp.json"), mcp);
  expect(() => projectDir(projectId, true, { home, project, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(stateHome)).toBe(false);

  const agents = join(project, ".agents");
  symlinkSync(agents, stateHome);
  expect(() => projectDir(projectId, true, { home, project, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(existsSync(agents)).toBe(false);
  mkdirSync(agents);
  expect(() => projectDir(projectId, true, { home, project, stateHome })).toThrow("STATE_HOME_OVERLAP");
  expect(readdirSync(agents)).toEqual([]);

  const safe = join(project, ".agents-backup");
  expect(projectDir(projectId, true, { home, project, stateHome: safe })).toBe(join(safe, "agentenv-check", "projects", projectId));
}));

test("P9 direct probes check the selected project before executing a fixture", () => fixture((home, stateHome) => {
  const project = join(home, "project");
  mkdirSync(project);
  const scoped = { ...inventory, projectId: projectIdentity(project) };
  const snapshot = saveSnapshot("existing", scoped, { home, stateHome });
  let calls = 0;
  const blocked = join(project, ".agents", "new-state");
  expect(() => runProbe(snapshot, "codex", "self-test", project, {
    home, stateHome: blocked, observe: () => scoped,
    fixture: { definition: "storage-guard-test", run() { calls++; return "finished"; } },
  })).toThrow("STATE_HOME_OVERLAP");
  expect(calls).toBe(0);
  expect(readdirSync(project)).toEqual([]);
}));

test("P12 preserves four-adapter history and accepts only exact supported adapter sets", () => fixture((home, stateHome) => {
  const storage = { home, project: home, stateHome };
  const scoped = { ...inventory, projectId: projectIdentity(home) };
  const newest = saveSnapshot("six", { ...scoped, observations: [{
    id: identity("gemini-candidate"), provider: "gemini", kind: "runtime", scope: "unknown", version: "0.55.1",
    source: "npm-manifest", revision: null, content: { digest: digest("launcher"), coverage: "partial" },
    installed: true, enabled: null, loaded: null, verified: null, reasons: ["NO_SESSION_EVIDENCE"],
  }] }, storage);
  expect(Object.keys(newest.adapterVersions).sort()).toEqual(["claude-code", "codex", "gemini", "hermes", "omc", "omx"]);
  const directory = projectDir(scoped.projectId, false, storage);
  const { id: _id, ...body } = newest;
  const { gemini, hermes: _hermes, ...four } = body.adapterVersions;
  function publish(label: string, adapterVersions: Snapshot["adapterVersions"], observed = scoped) {
    const saved = { ...body, label, adapterVersions, inventory: observed };
    const path = join(directory, `snapshot-${label}.json`);
    createJson(path, { ...saved, id: digest(JSON.stringify(saved)) }, storage);
    return path;
  }
  const oldPath = publish("four", four);
  expect(readSnapshot("four", scoped.projectId, storage).inventory).toEqual(scoped);
  const original = readFileSync(oldPath, "utf8");
  const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
  const run = (...args: string[]) => {
    const command = Bun.spawnSync([process.execPath, entry, ...args, "--json"], {
      env: { HOME: home, PATH: "", XDG_STATE_HOME: stateHome, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      cwd: home, stdout: "pipe", stderr: "pipe", timeout: 5_000,
    });
    expect(command.stderr.toString()).toBe("");
    return { exit: command.exitCode, data: JSON.parse(command.stdout.toString()).data as unknown };
  };
  const listed = run("snapshot", "list");
  expect(listed.exit).toBe(0);
  expect(listed.data).toEqual(expect.arrayContaining([
    expect.objectContaining({ label: "four" }), expect.objectContaining({ label: "six" }),
  ]));
  for (const args of [["diff", "four", "six"], ["report", "--from", "six", "--to", "four"]]) {
    const compared = run(...args);
    expect(compared.exit).toBe(3);
    expect(compared.data).toMatchObject({ changes: [] });
  }
  expect(readFileSync(oldPath, "utf8")).toBe(original);
  publish("five", { ...four, gemini });
  publish("unknown-key", { ...four, gemini, unrelated: "1" });
  publish("wrong-scope", four, newest.inventory);
  for (const label of ["five", "unknown-key", "wrong-scope"]) {
    expect(() => readSnapshot(label, scoped.projectId, storage)).toThrow("INVALID_SNAPSHOT");
  }
}));

test("P12 protects Gemini and Hermes homes on both sides of a state alias", () => fixture((home) => {
  for (const name of [".gemini", ".hermes"]) {
    const setting = join(home, name);
    const target = join(home, `${name}-target`);
    mkdirSync(target);
    writeFileSync(join(target, "preserved"), "original");
    symlinkSync(target, setting);
    const nested = join(target, "new-state");
    expect(() => projectDir(projectId, true, { home, stateHome: nested })).toThrow("STATE_HOME_OVERLAP");
    expect(readdirSync(target)).toEqual(["preserved"]);
    expect(readFileSync(join(target, "preserved"), "utf8")).toBe("original");

    const ancestor = join(home, `${name}-outer`);
    rmSync(setting);
    symlinkSync(join(ancestor, "agentenv-check", "settings"), setting);
    expect(() => projectDir(projectId, true, { home, stateHome: ancestor })).toThrow("STATE_HOME_OVERLAP");
    expect(existsSync(ancestor)).toBe(false);
  }
}));

test("T07 protects every scanned Claude configuration file", () => fixture((home) => {
  const project = join(home, "work/repo");
  mkdirSync(project, { recursive: true });
  for (const path of [".claude.json", ".mcp.json", "work/.mcp.json", "work/repo/.mcp.json"]) {
    const stateHome = join(home, path);
    expect(() => projectDir(projectId, true, { home, stateHome, project })).toThrow("STATE_HOME_OVERLAP");
    expect(existsSync(stateHome)).toBe(false);
  }
  expect(projectDir(projectId, true, { home, stateHome: join(home, "work/state"), project })).toContain("work/state");
}));
