import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope, Inventory, Observation } from "../../src/domain/model";
import { runProbe } from "../../src/probes";
import type { Snapshot } from "../../src/storage/snapshots";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const privateValues = ["p7-private-token", "p7-private-user", "p7-private-hook", "https://p7.private.invalid/"];
const [token, user, hook, url] = privateValues;
const evidenceFlag = "--evidence-stdin";
const managerFlag = "--harnessctl-readonly";
const probeArgs = ["probe", "--provider", "codex", "--fixture", "self-test", "--snapshot"];

type Installation = NonNullable<Inventory["installations"]>[number];

type Comparison = {
  changes: { provider: string; kind: string; before: Observation | null; after: Observation | null; reasons: string[] }[];
  installationChanges?: { provider: string; before: Installation; after: Installation; reasons: string[] }[];
  installationWarnings?: { before: { provider: string; reasons: string[] }[]; after: { provider: string; reasons: string[] }[] };
  session?: { before: string; after: string };
};

function evidence(...rows: Record<string, unknown>[]) {
  return JSON.stringify({ schemaVersion: 1, installations: rows });
}

function omx(executableVersion = "0.28.0", extras: Record<string, unknown> = {}) {
  return { provider: "omx" as const, executableVersion, receiptVersion: "0.28.0", pending: false, ...extras };
}

function put(path: string, contents: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode });
}

interface RunOptions {
  input?: string | Uint8Array;
  paths?: string[];
  human?: boolean;
}

function scenario(testCase: (fixture: ReturnType<typeof makeFixture>) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-installation-")));
  try {
    const fixture = makeFixture(root);
    testCase(fixture);
    expect(existsSync(fixture.marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function makeFixture(root: string) {
  const home = join(root, `${user}-home`);
  const project = join(root, `${user}-project`);
  const stateHome = join(root, "state");
  const bin = join(root, "bin");
  const marker = join(root, "unexpected-execution");
  const prefix = join(root, "node_modules", "oh-my-codex");
  const executable = join(prefix, "bin", "omx");
  const receipt = join(home, ".codex", ".omx", "harnessctl-receipt.json");
  const incomplete = join(home, ".local", "state", "harnessctl", "incomplete");
  for (const path of [home, project, bin]) mkdirSync(path);
  const failIfRun = `#!/bin/sh\nprintf unexpected >> '${marker}'\nexit 91\n`;
  for (const path of [executable, join(bin, "codex"), join(bin, "harnessctl")]) put(path, failIfRun, 0o700);
  symlinkSync(executable, join(bin, "omx"));
  const packageVersion = (version: string) => put(join(prefix, "package.json"), JSON.stringify({
    name: "oh-my-codex", version, bin: { omx: "bin/omx" },
  }));
  packageVersion("0.28.0");

  function checkPrivacy(output: string) {
    for (const value of [root, ...privateValues]) expect(output).not.toContain(value);
  }

  function run(args: string[], options: RunOptions = {}) {
    const result = Bun.spawnSync([
      process.execPath, entry, ...args, "--project", project, ...(options.human ? [] : ["--json"]),
    ], {
      cwd: project,
      env: {
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: home,
        PATH: (options.paths ?? [bin]).join(delimiter), XDG_STATE_HOME: stateHome,
      },
      stdin: options.input === undefined ? "ignore" : Buffer.from(options.input),
      stdout: "pipe", stderr: "pipe", timeout: 5_000,
    });
    const output = result.stdout.toString();
    const stderr = result.stderr.toString();
    checkPrivacy(output + stderr);
    expect(stderr).toBe("");
    return { exit: result.exitCode, output };
  }

  function json<T = unknown>(args: string[], options: Omit<RunOptions, "human"> = {}) {
    const result = run(args, options);
    const report = JSON.parse(result.output) as Envelope & { data: T };
    expect(report.scope.projectId).toSatisfy((id: unknown) => id === null || /^[a-f0-9]{64}$/.test(String(id)));
    return { ...result, report };
  }

  function snapshot(label: string, projectId: string | null) {
    const path = join(stateHome, "agentenv-check", "projects", projectId!, `snapshot-${label}.json`);
    const raw = readFileSync(path, "utf8");
    checkPrivacy(raw);
    return { raw, value: JSON.parse(raw) as Snapshot };
  }

  return { home, project, stateHome, bin, executable, marker, receipt, incomplete, packageVersion, run, json, snapshot };
}

test("P7 preserves package and direct versions alongside receipt and pending evidence", () => scenario(({ json, run, stateHome }) => {
  const clean = json<Inventory>(["doctor", evidenceFlag], { input: evidence(omx()) });
  expect(clean.exit).toBe(0);
  const runtime = clean.report.data.observations.find(row => row.provider === "omx");
  expect(runtime).toMatchObject({ version: "0.28.0", source: "npm-manifest" });
  expect(clean.report.data.installations).toEqual([{
    ...omx(), method: "installation-v1", candidateId: runtime!.id, reasons: [],
  }]);
  expect(runtime?.content.digest).toMatch(/^[a-f0-9]{64}$/);

  const input = evidence(omx("0.31.7", { pending: true }));
  const mismatch = json<Inventory>(["doctor", evidenceFlag], { input });
  expect(mismatch.exit).toBe(3);
  expect(mismatch.report.data.installations).toEqual([expect.objectContaining({
    executableVersion: "0.31.7", receiptVersion: "0.28.0", pending: true, candidateId: runtime!.id,
    reasons: expect.arrayContaining(["INSTALLATION_PENDING", "RECEIPT_VERSION_MISMATCH", "PACKAGE_VERSION_MISMATCH"]),
  })]);
  expect(mismatch.report.data.observations.find(row => row.provider === "omx")?.version).toBe("0.28.0");
  const human = run(["doctor", evidenceFlag], { input, human: true });
  expect(human.output.split("\n").find(line => line.includes("OMX runtime")))
    .toContain("static version 0.28.0 · executable version 0.31.7");
  expect(existsSync(stateHome)).toBe(false);
}));

test("P7 leaves omitted receipt and pending evidence unset and keeps explicit pending false", () => scenario(({ json }) => {
  const receiptMissing = json<Inventory>(["doctor", evidenceFlag], {
    input: evidence({ provider: "omx", executableVersion: "0.28.0", pending: false }),
  });
  expect(receiptMissing.exit).toBe(3);
  expect(receiptMissing.report.data.installations?.[0]).toMatchObject({
    pending: false, reasons: ["RECEIPT_VERSION_UNOBSERVED"],
  });
  expect(receiptMissing.report.data.installations?.[0]).not.toHaveProperty("receiptVersion");

  const pendingMissing = json<Inventory>(["doctor", evidenceFlag], {
    input: evidence({ provider: "omx", executableVersion: "0.28.0", receiptVersion: "0.28.0" }),
  });
  expect(pendingMissing.exit).toBe(3);
  expect(pendingMissing.report.data.installations?.[0]?.reasons).toContain("INSTALLATION_PENDING_UNOBSERVED");
  expect(pendingMissing.report.data.installations?.[0]).not.toHaveProperty("pending");
}));

test("P7 keeps a directly supplied version unbound when PATH has zero or multiple candidates", () => scenario(({ bin, executable, home, json, run }) => {
  const otherBin = join(home, "second bin");
  mkdirSync(otherBin);
  symlinkSync(executable, join(otherBin, "omx"));
  const input = evidence(omx("0.31.7"));
  for (const [paths, count] of [[[], 0], [[bin, otherBin], 2]] as const) {
    const result = json<Inventory>(["doctor", evidenceFlag], {
      input, paths: [...paths],
    });
    expect(result.exit).toBe(3);
    const runtimes = result.report.data.observations.filter(row => row.provider === "omx");
    expect(runtimes).toHaveLength(count);
    for (const row of runtimes) expect(row.version).toBe("0.28.0");
    const observation = result.report.data.installations?.[0];
    expect(observation).toMatchObject({ provider: "omx", executableVersion: "0.31.7" });
    expect(observation?.reasons).toContain("EXECUTABLE_VERSION_UNBOUND");
    expect(observation).not.toHaveProperty("candidateId");
  }
  const human = run(["doctor", evidenceFlag], { input, paths: [bin, otherBin], human: true });
  const runtimeLines = human.output.split("\n").filter(line => line.includes("OMX runtime"));
  expect(runtimeLines).toHaveLength(2);
  for (const line of runtimeLines) expect(line).toContain("executable version unobserved");
}));

test("P7 history reports one runtime change and retains pending and receipt warnings on each side", () => scenario(({ json, run, snapshot }) => {
  const before = json(["snapshot", "save", "before", evidenceFlag], { input: evidence(omx("0.28.0", { pending: true })) });
  const after = json(["snapshot", "save", "after", evidenceFlag], { input: evidence(omx("0.31.7", { pending: true })) });
  expect([before.exit, after.exit]).toEqual([3, 3]);
  const old = snapshot("before", before.report.scope.projectId);
  const current = snapshot("after", after.report.scope.projectId);
  expect(current.value.inventory.installations?.[0]).toMatchObject({ executableVersion: "0.31.7", receiptVersion: "0.28.0", pending: true });
  expect(current.value.inventory.observations.find(row => row.provider === "omx")?.content.digest)
    .toBe(old.value.inventory.observations.find(row => row.provider === "omx")?.content.digest);
  expect(json<unknown[]>(["snapshot", "list"]).report.data).toHaveLength(2);

  for (const args of [["diff", "before", "after"], ["report", "--from", "before", "--to", "after"]]) {
    const compared = json<Comparison>(args);
    expect(compared.exit).toBe(1);
    expect(compared.report.data.changes).toEqual([expect.objectContaining({
      provider: "omx", kind: "runtime", reasons: expect.arrayContaining(["EXECUTABLE_VERSION_CHANGED"]),
    })]);
    expect(compared.report.data.installationWarnings?.before).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "omx", reasons: expect.arrayContaining(["INSTALLATION_PENDING"]) }),
    ]));
    expect(compared.report.data.installationWarnings?.after).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "omx", reasons: expect.arrayContaining(["INSTALLATION_PENDING", "RECEIPT_VERSION_MISMATCH"]) }),
    ]));
    if (args[0] === "report") expect(compared.report.data.session).toEqual({ before: "unverified", after: "unverified" });
    const human = run(args, { human: true });
    expect(human.exit).toBe(1);
    expect(human.output).toContain("INSTALLATION_PENDING");
    expect(human.output).toContain("RECEIPT_VERSION_MISMATCH");
  }
  expect(snapshot("before", before.report.scope.projectId).raw).toBe(old.raw);
  expect(snapshot("after", after.report.scope.projectId).raw).toBe(current.raw);
}));

test("P7 compares receipt and pending changes without underlying runtime versions or files changing", () => scenario(({ json }) => {
  const save = (label: string, input: string) => json(["snapshot", "save", label, evidenceFlag], { input, paths: [] });
  save("ordinary", evidence({ provider: "omx", receiptVersion: "0.28.0", pending: false }));
  save("pending", evidence({ provider: "omx", receiptVersion: "0.28.0", pending: true }));
  save("receipt", evidence({ provider: "omx", receiptVersion: "0.31.7", pending: true }));
  for (const [before, after, reason] of [
    ["ordinary", "pending", "INSTALLATION_PENDING_CHANGED"],
    ["pending", "receipt", "RECEIPT_VERSION_CHANGED"],
  ]) {
    const result = json<Comparison>(["diff", before, after]);
    expect(result.exit).toBe(1);
    expect(result.report.data.changes).toEqual([]);
    expect(result.report.data.installationChanges).toEqual([expect.objectContaining({ provider: "omx", reasons: [reason] })]);
  }
}));

test("P7 evidence omissions are incomparable and still allow an independent package version change", () => scenario(({ json, packageVersion }) => {
  expect(json(["snapshot", "save", "observed", evidenceFlag], { input: evidence(omx()) }).exit).toBe(0);
  expect(json(["snapshot", "save", "omitted"]).exit).toBe(0);
  const omitted = json<Comparison>(["diff", "observed", "omitted"]);
  expect(omitted.exit).toBe(3);
  expect(omitted.report.data.changes).toEqual([]);
  expect(omitted.report.unknown).toContain("EXECUTABLE_VERSION_NOT_COMPARABLE");

  packageVersion("0.31.7");
  expect(json(["snapshot", "save", "package-only"]).exit).toBe(0);
  const independent = json<Comparison>(["diff", "observed", "package-only"]);
  expect(independent.exit).toBe(1);
  expect(independent.report.unknown).toContain("EXECUTABLE_VERSION_NOT_COMPARABLE");
  expect(independent.report.data.changes).toEqual([expect.objectContaining({
    provider: "omx", before: expect.objectContaining({ version: "0.28.0" }), after: expect.objectContaining({ version: "0.31.7" }),
    reasons: expect.arrayContaining(["VERSION_CHANGED"]),
  })]);
}));

test("P7 invalid input and incompatible options fail before creating snapshot state", () => scenario(({ json, stateHome }) => {
  const invalidInputs = [
    "", " ", `{"${token}":`, new Uint8Array([0xff]), evidence(), evidence(omx(), omx()),
    evidence(omx("0.28.0", { provider: user })), evidence(omx(`${url}${token}`)), evidence(omx("0.28.0", { pending: "false" })),
    JSON.stringify({ schemaVersion: 2, installations: [omx()] }),
    JSON.stringify({ schemaVersion: 1, installations: [omx()], inputSource: hook }),
  ];
  for (const input of invalidInputs) {
    const { exit, report } = json(["snapshot", "save", "invalid", evidenceFlag], { input });
    expect(exit).toBe(2);
    expect(report).toMatchObject({ result: "invalid", reasons: ["EVIDENCE_INVALID"], data: null });
    expect(existsSync(stateHome)).toBe(false);
  }
  for (const args of [
    ["doctor", evidenceFlag, evidenceFlag], ["doctor", managerFlag, managerFlag],
    ["doctor", "--verify", evidenceFlag], ["doctor", "--profile", managerFlag],
    ["doctor", "--query-provider", "codex", evidenceFlag], ["snapshot", "list", managerFlag],
  ]) {
    const { exit, report } = json(args, { input: evidence(omx()) });
    expect(exit).toBe(2);
    expect(report.reasons).toEqual(["INVALID_ARGUMENTS"]);
  }
  expect(existsSync(stateHome)).toBe(false);
}));

test("P7 accepts exactly 512 KiB of evidence and rejects one additional byte", () => scenario(({ json, snapshot }) => {
  const limit = 512 * 1024;
  const exact = evidence(omx()).padEnd(limit);
  expect(Buffer.byteLength(exact)).toBe(limit);
  const accepted = json(["snapshot", "save", "exact", evidenceFlag], { input: exact });
  expect(accepted.exit).toBe(0);
  expect(snapshot("exact", accepted.report.scope.projectId).value.inventory.installations?.[0]).toMatchObject(omx());
  const rejected = json(["snapshot", "save", "overflow", evidenceFlag], { input: exact + " " });
  expect(rejected.exit).toBe(2);
  expect(rejected.report.reasons).toEqual(["EVIDENCE_INVALID"]);
  expect(json<unknown[]>(["snapshot", "list"]).report.data).toEqual([accepted.report.data]);
}));

test("P7 reads only opted-in, fixed manager fields and preserves manager files", () => scenario(({ home, json, run, receipt, incomplete, stateHome, snapshot }) => {
  const rawReceipt = JSON.stringify({ omx: "0.28.0", claude: token, manifest: { cmd: hook, connect: url, owner: user } });
  put(receipt, rawReceipt);
  put(incomplete, "omx\n");
  const initialTree = readdirSync(home, { recursive: true }).sort();
  const defaultResult = json<Inventory>(["doctor"], { input: token });
  expect(defaultResult.exit).toBe(0);
  expect(defaultResult.report.data).not.toHaveProperty("installations");

  const flags = [managerFlag, evidenceFlag];
  const input = evidence({ provider: "omx", executableVersion: "0.31.7" });
  const optedIn = json<Inventory>(["doctor", ...flags], { input });
  expect(optedIn.exit).toBe(3);
  expect(optedIn.report.data.installations?.[0]).toMatchObject({
    provider: "omx", executableVersion: "0.31.7", receiptVersion: "0.28.0", pending: true, manager: true,
    reasons: expect.arrayContaining(["INSTALLATION_PENDING", "RECEIPT_VERSION_MISMATCH"]),
  });
  const human = run(["doctor", ...flags], { input, human: true });
  expect(human.exit).toBe(3);
  expect(human.output).toContain("0.31.7");
  expect(human.output).toContain("INSTALLATION_PENDING");
  expect(human.output).toContain("RECEIPT_VERSION_MISMATCH");
  expect(existsSync(stateHome)).toBe(false);
  expect(readdirSync(home, { recursive: true }).sort()).toEqual(initialTree);

  for (const overlap of [{ provider: "omx", receiptVersion: "0.28.0" }, { provider: "omx", pending: false }]) {
    const duplicate = json(["snapshot", "save", "duplicate", ...flags], { input: evidence(overlap) });
    expect(duplicate.exit).toBe(2);
    expect(duplicate.report.reasons).toEqual(["EVIDENCE_SOURCE_CONFLICT"]);
    expect(existsSync(stateHome)).toBe(false);
  }
  const saved = json(["snapshot", "save", "manager", ...flags], { input });
  expect(saved.exit).toBe(3);
  expect(snapshot("manager", saved.report.scope.projectId).value.inventory.installations?.[0]).toMatchObject({
    provider: "omx", receiptVersion: "0.28.0", pending: true, manager: true,
  });
  expect(readFileSync(receipt, "utf8")).toBe(rawReceipt);
  expect(readFileSync(incomplete, "utf8")).toBe("omx\n");
  expect(readdirSync(home, { recursive: true }).sort()).toEqual(initialTree);
}));

test("P7 absent, linked, malformed and unreadable manager sources remain unobserved", () => scenario(({ home, json, run, receipt, incomplete, stateHome }) => {
  const inspect = () => {
    const result = json<Inventory>(["doctor", managerFlag]);
    expect(result.exit).toBe(3);
    const row = result.report.data.installations?.[0];
    expect(row).toMatchObject({ provider: "omx", manager: true });
    expect(row).not.toHaveProperty("pending");
    expect(row).not.toHaveProperty("receiptVersion");
    expect(row?.reasons).toEqual(expect.arrayContaining(["INSTALLATION_PENDING_UNOBSERVED", "RECEIPT_VERSION_UNOBSERVED"]));
  };
  inspect();
  const human = run(["doctor", managerFlag], { human: true });
  expect(human.output).not.toMatch(/recover(?:y|ed)|(?:install|update)\s+complet(?:e|ed)/i);
  const target = join(home, token);
  put(target, '{"omx":"0.28.0"}');
  mkdirSync(dirname(receipt), { recursive: true });
  symlinkSync(target, receipt);
  const markerTarget = join(home, "marker-target");
  put(markerTarget, "omx\n");
  mkdirSync(dirname(incomplete), { recursive: true });
  symlinkSync(markerTarget, incomplete);
  inspect();
  rmSync(receipt);
  rmSync(incomplete);
  put(receipt, `{"omx":"${token}`);
  put(incomplete, `${hook}\nomx\n`);
  inspect();
  if (process.getuid?.() !== 0) {
    put(receipt, '{"omx":"0.28.0"}');
    put(incomplete, "omx\n");
    for (const path of [receipt, incomplete]) chmodSync(path, 0o000);
    inspect();
  }
  expect(existsSync(stateHome)).toBe(false);
}));

test("P7 probe reports unreproducible evidence without executing the self-test fixture", () => scenario(({ home, project, stateHome, receipt, incomplete, json, snapshot }) => {
  put(receipt, '{"omx":"0.28.0"}');
  put(incomplete, "omx\n");
  for (const [label, flag, input] of [["direct", evidenceFlag, evidence(omx())], ["managed", managerFlag, undefined]] as const) {
    const saved = json(["snapshot", "save", label, flag], { input });
    expect(saved.exit).toBe(label === "direct" ? 0 : 3);
    const result = json([...probeArgs, label]);
    expect(result.exit).toBe(3);
    expect(result.report).toMatchObject({ reasons: ["PROBE_TARGET_UNOBSERVED"], data: { eventCount: null } });
    const { value } = snapshot(label, saved.report.scope.projectId);
    // Even a test observer returning identical enriched evidence cannot make it a baseline probe target.
    let fixtureRuns = 0;
    const injected = runProbe(value, "codex", "self-test", project, {
      home, stateHome, observe: () => value.inventory,
      fixture: { definition: "count-p7", run(emit) { fixtureRuns++; emit(); return "finished"; } },
    });
    expect(injected.reasons).toEqual(["PROBE_TARGET_UNOBSERVED"]);
    expect(fixtureRuns).toBe(0);
  }
}));
