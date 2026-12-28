import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { discover } from "../../src/discovery/inventory";
import type { Envelope, Evidence, Inventory } from "../../src/domain/model";
import { runProbe } from "../../src/probes";
import { readSnapshot } from "../../src/storage/snapshots";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const embeddedPath = "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const cliVersion = "0.180.0";
const embeddedVersion = "0.180.0-alpha.5.1";
const codexBundleId = "com.openai.codex";
const claudeBundleId = "com.anthropic.claudefordesktop";
const canary = "p10-private-canary";
const probe = ["probe", "--provider", "codex", "--fixture", "self-test", "--snapshot"];

type Comparison = { changes: { provider: string; kind: string; reasons: string[]; candidateOrder?: { before: string[]; after: string[] } }[] };

function fixture(testCase: (fixture: ReturnType<typeof makeFixture>) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-desktop-")));
  try {
    const context = makeFixture(root);
    testCase(context);
    expect(existsSync(context.marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function makeFixture(root: string) {
  const home = join(root, "synthetic home");
  const project = join(root, "synthetic project");
  const stateHome = join(root, "state");
  const apps = join(home, "Applications");
  const bin = join(root, "cli bin");
  const marker = join(root, "vendor-executed");
  const codexApp = join(apps, "ChatGPT.app");
  const embedded = join(codexApp, embeddedPath);
  const pkg = join(root, "node_modules/@openai/codex");
  for (const directory of [home, project, bin]) mkdirSync(directory);

  function put(path: string, data: string, mode = 0o600) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode });
  }
  function plist(app: string, id: string, version: string) {
    put(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>${id}</string>
      <key>CFBundleShortVersionString</key><string>${version}</string>
      <key>PrivateValue</key><string>${canary}</string>
      </dict></plist>`);
  }
  const script = `#!/bin/sh\nprintf unexpected > '${marker}'\nexit 93\n`;
  const manifest = (version: string) => put(join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex", version, bin: { codex: "main" } }));
  const app = () => {
    plist(codexApp, codexBundleId, "26.1218.51550");
    put(embedded, script, 0o700);
    plist(join(apps, "Claude.app"), claudeBundleId, "20.3155.1");
    put(join(apps, "Claude.app/Contents/MacOS/Claude"), script, 0o700);
  };
  put(join(pkg, "main"), script, 0o700);
  symlinkSync(join(pkg, "main"), join(bin, "codex"));
  manifest(cliVersion);

  function safe(text: string) {
    expect(text).not.toContain(root);
    expect(text).not.toContain(canary);
  }
  function run<T = Inventory>(args: string[], options: { evidence?: object; paths?: string[]; human?: boolean } = {}) {
    const { evidence, paths = [bin], human } = options;
    const result = Bun.spawnSync([
      process.execPath, entry, ...args, "--project", project,
      ...(human ? [] : ["--json"]), ...(evidence ? ["--evidence-stdin"] : []),
    ], {
      cwd: project, env: { HOME: home, PATH: paths.join(delimiter), XDG_STATE_HOME: stateHome, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdin: evidence ? Buffer.from(JSON.stringify({ schemaVersion: 1, ...evidence })) : "ignore",
      stdout: "pipe", stderr: "pipe", timeout: 5_000,
    });
    const output = result.stdout.toString();
    const stderr = result.stderr.toString();
    safe(output + stderr);
    expect(stderr).toBe("");
    return { exit: result.exitCode, output, report: (human ? null : JSON.parse(output)) as Envelope & { data: T } };
  }
  return { root, home, project, stateHome, apps, bin, codexApp, embedded, marker, app, manifest, plist, put, run, safe };
}

test("P10 discovers user apps independently from PATH and preserves app and executable versions", () => fixture(({ app, run, stateHome }) => {
  const initial = run(["doctor"]).report.data;
  expect(initial.desktopApps ?? []).toEqual([]);
  app();
  const local = run(["doctor"]).report.data;
  expect(local.desktopApps).toEqual(expect.arrayContaining([
    expect.objectContaining({ provider: "codex", version: "26.1218.51550", location: "user" }),
    expect.objectContaining({ provider: "claude-code", version: "20.3155.1", location: "user", candidateIds: [] }),
  ]));
  expect(local.desktopApps).toHaveLength(2);
  const runtimes = local.observations.filter(row => row.kind === "runtime");
  const path = runtimes.find(row => row.provider === "codex" && !row.embeddedOnly)!;
  const embedded = runtimes.find(row => row.embeddedOnly)!;
  expect(runtimes).toHaveLength(2);
  expect(path).toMatchObject({ provider: "codex", version: cliVersion });
  expect(embedded).toMatchObject({ provider: "codex", version: null });
  expect(embedded.id).toMatch(/^[a-f0-9]{64}$/);
  expect(local.desktopApps?.find(row => row.provider === "codex")?.candidateIds).toEqual([embedded.id]);
  expect(local.executables).toBeUndefined();
  const executables = [
    { provider: "codex", candidateId: path.id, version: cliVersion },
    { provider: "codex", candidateId: embedded.id, version: embeddedVersion },
  ];
  expect(run(["doctor"], { evidence: { executables } }).report.data.executables).toEqual(expect.arrayContaining(executables));
  const human = run(["doctor"], { evidence: { executables }, human: true }).output;
  for (const version of [cliVersion, embeddedVersion, "26.1218.51550", "20.3155.1"]) expect(human).toContain(version);
  const manageEmbedded = run(["init", "--providers", "codex"], { paths: [] });
  expect(manageEmbedded.exit).toBe(2);
  expect(manageEmbedded.report.reasons).toEqual(["PROVIDER_UNAVAILABLE"]);
  expect(existsSync(stateHome)).toBe(false);
}));

test("P10 rejects unsupported, misidentified and unsafe app bundles and executable paths", () => fixture(({ app, apps, codexApp, embedded, plist, project, put, run }) => {
  app();
  const reasons = () => run(["doctor"]).report.data;
  const noEmbedded = () => expect(reasons().observations.some(row => row.embeddedOnly)).toBe(false);
  chmodSync(embedded, 0o600);
  noEmbedded();
  rmSync(embedded);
  const unrelated = join(project, "external-private-executable");
  put(unrelated, "#!/bin/sh\nexit 95\n", 0o700);
  symlinkSync(unrelated, embedded);
  noEmbedded();
  put(join(codexApp, "Contents/Info.plist"), "bplist00not-a-supported-plist");
  expect(reasons().reasons).toContain("DESKTOP_PLIST_UNSUPPORTED");
  noEmbedded();
  put(join(codexApp, "Contents/Info.plist"), "<plist><dict><key>CFBundleIdentifier</key>");
  expect(reasons().reasons).toContain("DESKTOP_PLIST_UNSUPPORTED");
  plist(codexApp, "com.example.fake-codex", "99.0.0");
  plist(join(apps, "Claude.app"), codexBundleId, "99.0.1");
  const misidentified = reasons();
  expect(misidentified.reasons).toContain("DESKTOP_BUNDLE_ID_MISMATCH");
  expect(misidentified.desktopApps ?? []).toEqual([]);
  noEmbedded();
}));

test("P10 both PATH aliases to an embedded CLI preserve their IDs and order without a third candidate", () => fixture(({ app, embedded, root, run }) => {
  app();
  const aliases = [join(root, "first alias"), join(root, "second alias")];
  for (const alias of aliases) {
    mkdirSync(alias);
    symlinkSync(embedded, join(alias, "codex"));
  }
  const observe = (paths: string[]) => run(["doctor"], { paths }).report.data;
  const original = observe(aliases);
  const rows = original.observations.filter(row => row.kind === "runtime");
  expect(rows).toHaveLength(2);
  expect(rows.some(row => row.embeddedOnly)).toBe(false);
  const ids = rows.map(row => row.id);
  expect(new Set(ids).size).toBe(2);
  expect(original.desktopApps?.find(row => row.provider === "codex")?.candidateIds.toSorted()).toEqual(ids.toSorted());
  const reversed = aliases.toReversed();
  expect(observe(reversed).observations.filter(row => row.kind === "runtime").map(row => row.id)).toEqual(ids.toReversed());
  run(["snapshot", "save", "original"], { paths: aliases });
  run(["snapshot", "save", "reversed"], { paths: reversed });
  const diff = run<Comparison>(["diff", "original", "reversed"]);
  expect(diff.exit).toBe(1);
  expect(diff.report.data.changes).toEqual([expect.objectContaining({
    kind: "runtime", reasons: ["RUNTIME_PRIORITY_CHANGED"], candidateOrder: { before: ids, after: ids.toReversed() },
  })]);
}));

test("P10 app-only additions leave existing lifecycle plans and PATH priority intact", () => fixture(({ app, home, project, run, safe, stateHome }) => {
  expect(run(["init", "--providers", "codex", "--out", "pre-app"]).exit).toBe(0);
  const saved = run(["snapshot", "save", "pre-app"]);
  const projectId = saved.report.scope.projectId!;
  const file = join(stateHome, "agentenv-check/projects", projectId, "snapshot-pre-app.json");
  const original = readFileSync(file, "utf8");
  app();
  expect(run(["snapshot", "save", "apps-added"]).report.scope.projectId).toBe(projectId);
  expect(readSnapshot("apps-added", projectId, { home, project, stateHome }).inventory.desktopApps).toHaveLength(2);
  safe(readFileSync(join(dirname(file), "snapshot-apps-added.json"), "utf8"));
  const diff = run<Comparison>(["diff", "pre-app", "apps-added"]);
  expect(diff.report.data.changes.every(row => !row.reasons.includes("RUNTIME_PRIORITY_CHANGED"))).toBe(true);
  expect(diff.report.data.changes.every(row => row.kind !== "runtime")).toBe(true);
  expect(run(["apply", "--plan", "pre-app"]).exit).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(original);
  safe(original);
  expect(readSnapshot("pre-app", projectId, { home, project, stateHome }).inventory.desktopApps ?? []).toEqual([]);
}));

test("P10 a synthetic HOME skips system apps and can read an injected user app root", () => fixture(({ home, project, root, plist }) => {
  const system = join(root, "system apps");
  const user = join(root, "user apps");
  plist(join(system, "ChatGPT.app"), codexBundleId, "99.0.0");
  plist(join(user, "Claude.app"), claudeBundleId, "20.3155.1");
  const result = discover(project, { home, path: "", appRoots: { system, user } });
  expect(result.desktopApps).toEqual([expect.objectContaining({ provider: "claude-code", location: "user", version: "20.3155.1" })]);
}));

test("P10 duplicate candidates and mixed direct versions are rejected before writing state", () => fixture(({ run, stateHome }) => {
  const id = run(["doctor"]).report.data.observations.find(row => row.provider === "codex" && row.kind === "runtime")!.id;
  const candidate = { provider: "codex" as const, candidateId: id, version: cliVersion };
  for (const input of [
    { executables: [candidate, candidate] },
    { executables: [candidate, { ...candidate, version: embeddedVersion }] },
    { executables: [candidate], installations: [{ provider: "codex", executableVersion: cliVersion }] },
    { executables: [candidate], installations: [{ provider: "codex", executableVersion: embeddedVersion }] },
    { executables: [{ ...candidate, candidateId: canary }] },
  ]) {
    const failed = run(["snapshot", "save", "blocked"], { evidence: input });
    expect(failed.exit).toBe(2);
    expect(failed.report.reasons).toEqual(["EVIDENCE_INVALID"]);
    expect(existsSync(stateHome)).toBe(false);
  }
}));

test("P10 candidate version comparisons require both sides and preserve independent package changes", () => fixture(({ home, manifest, project, run, stateHome }) => {
  const id = run(["doctor"]).report.data.observations.find(row => row.provider === "codex" && row.kind === "runtime")!.id;
  const existing = { provider: "codex" as const, candidateId: id, version: cliVersion };
  const save = (label: string, evidence?: Evidence) => run(["snapshot", "save", label], { evidence });
  const baseline = save("observed", { executables: [existing] });
  expect(baseline.exit).toBe(0);
  const mismatches = [
    [{ ...existing, candidateId: "f".repeat(64) }, "EXECUTABLE_CANDIDATE_UNMATCHED"],
    [{ ...existing, provider: "claude-code" as const }, "EXECUTABLE_PROVIDER_MISMATCH"],
  ] as const;
  for (const [candidate, reason] of mismatches) {
    const doctor = run(["doctor"], { evidence: { executables: [candidate] } });
    expect(doctor.exit).toBe(3);
    expect(doctor.report.reasons).toContain(reason);
    expect(doctor.report.data.executables).toEqual([]);
  }
  expect(save("wrong-candidate", { executables: [mismatches[0][0]] }).exit).toBe(3);
  expect(save("omitted").exit).toBe(0);
  for (const label of ["wrong-candidate", "omitted"]) {
    const diff = run<Comparison>(["diff", "observed", label]);
    expect(diff.exit).toBe(3);
    expect(diff.report.unknown).toContain("EXECUTABLE_VERSION_NOT_COMPARABLE");
    expect(diff.report.data.changes).toEqual([]);
  }
  save("new-executable", { executables: [{ ...existing, version: "0.180.1" }] });
  const changed = run<Comparison>(["diff", "observed", "new-executable"]);
  expect(changed.exit).toBe(1);
  expect(changed.report.data.changes).toEqual([expect.objectContaining({
    kind: "runtime", reasons: ["EXECUTABLE_VERSION_CHANGED"], executable: {
      before: existing, after: { ...existing, version: "0.180.1" },
    },
  })]);
  manifest("0.180.2");
  save("new-package");
  const packageOnly = run<Comparison>(["diff", "observed", "new-package"]);
  expect(packageOnly.exit).toBe(1);
  expect(packageOnly.report.reasons).toContain("VERSION_CHANGED");
  expect(packageOnly.report.unknown).toContain("EXECUTABLE_VERSION_NOT_COMPARABLE");

  const attempted = run([...probe, "observed"]);
  expect(attempted.exit).toBe(3);
  expect(attempted.report).toMatchObject({ reasons: ["PROBE_TARGET_UNOBSERVED"], data: { eventCount: null } });
  const snapshot = readSnapshot("observed", baseline.report.scope.projectId!, { home, stateHome });
  expect(snapshot.inventory.executables).toEqual([existing]);
  let fixtureRuns = 0;
  expect(runProbe(snapshot, "codex", "self-test", project, {
    home, stateHome, observe: () => snapshot.inventory,
    fixture: { definition: "count-desktop", run(emit) { fixtureRuns++; emit(); return "finished"; } },
  }).reasons).toEqual(["PROBE_TARGET_UNOBSERVED"]);
  expect(fixtureRuns).toBe(0);
}));

test("P10 app version changes report their own observation without a runtime version change", () => fixture(({ app, codexApp, plist, run }) => {
  app();
  run(["snapshot", "save", "previous-app"]);
  plist(codexApp, codexBundleId, "26.1218.51551");
  run(["snapshot", "save", "updated-app"]);
  const outcome = run<Comparison>(["report", "--from", "previous-app", "--to", "updated-app"]);
  expect(outcome.exit).toBe(1);
  expect(outcome.report.data).toMatchObject({
    changes: [], desktopChanges: [{ provider: "codex", location: "user", reasons: ["DESKTOP_VERSION_CHANGED"],
      before: { version: "26.1218.51550" }, after: { version: "26.1218.51551" } }],
  });
}));
