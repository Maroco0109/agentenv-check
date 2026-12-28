import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identity } from "../../src/domain/model";
import type { Inventory, Observation } from "../../src/domain/model";
import { getManagedProfile, lifecycle } from "../../src/lifecycle";
import { underProjectLock } from "../../src/lifecycle/lock";
import { projectDir } from "../../src/storage/files";
import type { StateOptions } from "../../src/storage/files";

const projectId = identity("project");
const runtime: Observation = { id: identity("codex"), provider: "codex", kind: "runtime", scope: "unknown",
  version: "1.0.0", source: "path", revision: null, content: { digest: null, coverage: "unknown" },
  installed: true, enabled: null, loaded: null, verified: null, reasons: [] };
const inventory: Inventory = { projectId, coverage: "complete", observations: [runtime], reasons: [] };

function fixture(run: (state: StateOptions) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "aenv-lifecycle-")));
  try { run({ home, stateHome: join(home, "state") }); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

function init(state: StateOptions) {
  lifecycle("init", inventory, { out: "setup.json" }, state);
}
function apply(state: Parameters<typeof lifecycle>[3]) {
  return lifecycle("apply", inventory, { plan: "setup.json" }, state).data as { changed: boolean; receipt?: { id: string } };
}
function profile(state: StateOptions) {
  return join(projectDir(projectId, false, state), "profile.json");
}

test("T10 preview is read-only, apply is idempotent, rollback restores absence", () => fixture((state) => {
  lifecycle("init", inventory, {}, state);
  expect(getManagedProfile(projectId, state)).toBeNull();
  expect(existsSync(state.stateHome!)).toBe(false);
  init(state);
  const applied = apply(state);
  expect(applied.changed).toBe(true);
  expect(getManagedProfile(projectId, state)).toEqual({ providers: ["codex"] });
  expect(apply(state)).toEqual({ changed: false });
  const detach = lifecycle("detach", inventory, {}, state);
  expect(detach.data).toEqual({ changed: false, wouldDetach: true, managed: true });
  expect(existsSync(profile(state))).toBe(true);
  const receipt = applied.receipt!.id;
  expect(lifecycle("rollback", inventory, { receipt }, state).data).toMatchObject({ changed: true });
  expect(existsSync(profile(state))).toBe(false);
  expect(lifecycle("rollback", inventory, { receipt }, state).data).toEqual({ changed: false });
}));

test("T10 unsafe labels, runtime drift and user edits are rejected before overwrite", () => fixture((state) => {
  expect(() => lifecycle("init", inventory, { out: "../other" }, state)).toThrow("INVALID_PLAN_LABEL");
  expect(() => lifecycle("init", inventory, { providers: ["claude-code"] }, state)).toThrow("PROVIDER_UNAVAILABLE");
  init(state);
  const updated = { ...inventory, observations: [{ ...runtime, version: "2.0.0" }] };
  expect(() => lifecycle("apply", updated, { plan: "setup" }, state)).toThrow("OBSERVED_RUNTIMES_CHANGED");
  const receipt = apply(state).receipt!.id;
  const edited = readFileSync(profile(state), "utf8") + "\n";
  writeFileSync(profile(state), edited);
  expect(() => lifecycle("rollback", inventory, { receipt }, state)).toThrow("PROFILE_EDITED");
  expect(() => lifecycle("detach", inventory, { apply: true }, state)).toThrow("PROFILE_EDITED");
  expect(() => getManagedProfile(projectId, state)).toThrow("PROFILE_EDITED");
  expect(readFileSync(profile(state), "utf8")).toBe(edited);
}));

test("T10 latest receipt is required and stale plans cannot replace a profile", () => fixture((state) => {
  lifecycle("init", inventory, { out: "empty", providers: [] }, state);
  init(state);
  const before = apply(state).receipt!.id;
  expect(() => lifecycle("apply", inventory, { plan: "empty" }, state)).toThrow("PROFILE_CHANGED_AFTER_PLAN");
  const detached = lifecycle("detach", inventory, { apply: true }, state);
  expect(detached.data).toMatchObject({ changed: true });
  expect(() => lifecycle("rollback", inventory, { receipt: before }, state)).toThrow("RECEIPT_NOT_LATEST");
}));

test("T11 a pending journal resumes from before or after the atomic profile change", () => {
  for (const step of ["before", "after", "other"] as const) fixture((state) => {
    init(state);
    const receipt = apply(state).receipt!;
    const dir = projectDir(projectId, false, state);
    unlinkSync(join(dir, "lifecycle-000001-complete.json"));
    if (step === "before") {
      unlinkSync(profile(state));
      const updated = { ...inventory, observations: [{ ...runtime, version: "2.0.0" }] };
      expect(() => lifecycle("apply", updated, { plan: "setup" }, state)).toThrow("OBSERVED_RUNTIMES_CHANGED");
      expect(existsSync(profile(state))).toBe(false);
    }
    if (step === "other") writeFileSync(profile(state), "{}");
    expect(() => lifecycle("detach", inventory, { apply: true }, state)).toThrow("PENDING_PROJECT_TRANSACTION");
    if (step === "other") expect(() => apply(state)).toThrow("PROFILE_EDITED");
    else {
      expect(apply(state).receipt).toEqual(receipt);
      expect(apply(state)).toEqual({ changed: false });
    }
  });
});

test("T11 overlapping writers cannot hold the same lock and it is released at process death", () => fixture((state) => {
  const dir = projectDir(projectId, true, state);
  const script = `import { underProjectLock } from ${JSON.stringify(new URL("../../src/lifecycle/lock.ts", import.meta.url).pathname)};
    underProjectLock(${JSON.stringify(dir)}, () => process.exit(8));`;
  expect(Bun.spawnSync([process.execPath, "-e", script], { env: { HOME: state.home!, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" } }).exitCode).toBe(8);
  underProjectLock(dir, () => {
    expect(() => underProjectLock(dir, () => true)).toThrow("PROJECT_LOCK_UNAVAILABLE");
  });
  expect(underProjectLock(dir, () => true)).toBe(true);
}));

test("T11 child death at each publication phase replays against real filesystem state", () => {
  for (const phase of ["prepared", "published", "verified"] as const) fixture((state) => {
    init(state);
    const script = `import { lifecycle } from ${JSON.stringify(new URL("../../src/lifecycle/index.ts", import.meta.url).pathname)};
      lifecycle("apply", ${JSON.stringify(inventory)}, {plan:"setup"}, {
        ...${JSON.stringify(state)},
        onTransactionPhase: (current) => { if (current === ${JSON.stringify(phase)}) process.exit(19); },
      });`;
    const env = { HOME: state.home!, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
    const child = Bun.spawnSync([process.execPath, "-e", script], { env });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(19);
    expect(existsSync(profile(state))).toBe(phase !== "prepared");
    expect(() => getManagedProfile(projectId, state)).toThrow("PENDING_PROJECT_TRANSACTION");
    expect(apply(state).receipt?.id).toMatch(/^[a-f0-9]{64}$/);
    expect(apply(state)).toEqual({ changed: false });
  });
});

test("T11 aborts a drifted unpublished apply and allows a fresh plan", () => fixture((state) => {
  init(state);
  const crash = { ...state, onTransactionPhase: () => { throw new Error("test interruption"); } } as const;
  expect(() => apply(crash)).toThrow("test interruption");
  const updated = { ...inventory, observations: [{ ...runtime, version: "2.0.0" }] };
  const dir = projectDir(projectId, false, state);
  const prepared = join(dir, "lifecycle-000001.json");
  const originalJournal = readFileSync(prepared, "utf8");
  expect(() => lifecycle("apply", updated, { plan: "setup" }, state)).toThrow("OBSERVED_RUNTIMES_CHANGED");
  lifecycle("init", updated, { out: "fresh" }, state);
  expect(() => lifecycle("apply", updated, { plan: "fresh", abortPending: true }, state))
    .toThrow("NO_MATCHING_PENDING_APPLY");
  expect(() => lifecycle("apply", updated, { plan: "fresh" }, state)).toThrow("PENDING_PROJECT_TRANSACTION");

  const abort = () => lifecycle("apply", updated, { plan: "setup", abortPending: true }, state).data;
  expect(abort()).toMatchObject({ changed: false, aborted: true });
  expect(abort()).toMatchObject({ changed: false, aborted: false });
  expect(readFileSync(prepared, "utf8")).toBe(originalJournal);
  expect(getManagedProfile(projectId, state)).toBeNull();
  expect(existsSync(profile(state))).toBe(false);
  expect(lifecycle("apply", updated, { plan: "fresh" }, state).data).toMatchObject({ changed: true });
  expect(existsSync(join(dir, "lifecycle-000002-complete.json"))).toBe(true);
}));

test("T11 cancellation preserves the previous applied receipt and exact profile bytes", () => fixture((state) => {
  init(state);
  const previous = apply(state).receipt!.id;
  const original = readFileSync(profile(state), "utf8");
  lifecycle("init", inventory, { out: "empty", providers: [] }, state);
  const crash = { ...state, onTransactionPhase: () => { throw new Error("test interruption"); } };
  expect(() => lifecycle("apply", inventory, { plan: "empty" }, crash)).toThrow("test interruption");
  expect(lifecycle("apply", inventory, { plan: "empty", abortPending: true }, state).data)
    .toMatchObject({ changed: false, aborted: true });
  expect(getManagedProfile(projectId, state)).toEqual({ providers: ["codex"] });
  expect(readFileSync(profile(state), "utf8")).toBe(original);
  expect(lifecycle("rollback", inventory, { receipt: previous }, state).data).toMatchObject({ changed: true });
  expect(getManagedProfile(projectId, state)).toBeNull();
}));

test("T11 cancellation preserves published targets and user edits", () => {
  for (const step of ["prepared", "published"] as const) fixture((state) => {
    init(state);
    const crash = { ...state, onTransactionPhase: (phase: string) => {
      if (phase === step) throw new Error("test interruption");
    } };
    expect(() => apply(crash)).toThrow("test interruption");
    if (step === "prepared") writeFileSync(profile(state), "user edits", { mode: 0o600 });
    const before = readFileSync(profile(state), "utf8");
    expect(() => lifecycle("apply", inventory, { plan: "setup", abortPending: true }, state))
      .toThrow(step === "prepared" ? "PROFILE_EDITED" : "PROFILE_CHANGED_AFTER_PLAN");
    expect(readFileSync(profile(state), "utf8")).toBe(before);
    const marker = join(projectDir(projectId, false, state), "lifecycle-000001-complete.json");
    expect(existsSync(marker)).toBe(false);
  });
});

test("T11 rejects an altered cancellation marker", () => fixture((state) => {
  init(state);
  expect(() => apply({ ...state, onTransactionPhase: () => { throw new Error("test interruption"); } }))
    .toThrow("test interruption");
  lifecycle("apply", inventory, { plan: "setup", abortPending: true }, state);
  const marker = join(projectDir(projectId, false, state), "lifecycle-000001-complete.json");
  writeFileSync(marker, readFileSync(marker, "utf8").replace('"before":null', `"before":"${identity("changed")}"`));
  expect(() => getManagedProfile(projectId, state)).toThrow("JOURNAL_INVALID");
}));
