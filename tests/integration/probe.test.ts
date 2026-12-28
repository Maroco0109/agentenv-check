import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, projectIdentity, semanticObservation } from "../../src/domain/model";
import { compareSnapshots } from "../../src/domain/compare";
import type { Inventory } from "../../src/domain/model";
import { compareProbes, runProbe } from "../../src/probes";
import { createJson, projectDir } from "../../src/storage/files";
import { saveSnapshot } from "../../src/storage/snapshots";

function scenario(run: (fixture: {
  project: string;
  other: string;
  inventory: Inventory;
  state: { home: string; stateHome: string };
}) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-probe-")));
  try {
    const project = join(home, "project");
    const other = join(home, "other");
    mkdirSync(project);
    mkdirSync(other);
    run({
      project,
      other,
      state: { home, stateHome: join(home, "state") },
      inventory: {
        projectId: projectIdentity(project), coverage: "complete", reasons: [],
        observations: [{
          id: digest("synthetic-runtime"), provider: "codex", kind: "runtime", scope: "unknown",
          version: "1.0", source: "fixture", revision: null,
          content: { digest: digest("synthetic-content"), coverage: "complete" },
          installed: true, enabled: null, loaded: null, verified: null, reasons: [],
        }],
      },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("T08 explicitly selected snapshot attempts do not borrow other projects' results", () => scenario(
  ({ project, other, inventory, state }) => {
    const before = saveSnapshot("before", inventory, state);
    const otherInventory = { ...inventory, projectId: projectIdentity(other) };
    const otherSnapshot = saveSnapshot("after", otherInventory, state);
    const options = { ...state, observe: () => inventory };
    runProbe(before, "codex", "self-test", project, options);
    runProbe(otherSnapshot, "codex", "self-test", other, { ...state, observe: () => otherInventory });
    const after = saveSnapshot("after", inventory, state);
    const missing = compareProbes(before, after, state);
    expect(missing.result).toBe("unknown");
    expect(missing.reasons).toContain("PROBE_EVIDENCE_NOT_COMPARABLE");
    expect(JSON.stringify(missing)).not.toContain(otherSnapshot.id);
    expect(compareProbes(before, otherSnapshot, state).result).toBe("invalid");
    expect(runProbe(otherSnapshot, "codex", "self-test", project, options).result).toBe("invalid");
    runProbe(after, "codex", "self-test", project, options);
    const comparison = compareProbes(before, after, state);
    expect(comparison).toMatchObject({ result: "success", data: {
      before: before.id, after: after.id, groups: [{ status: "same" }],
    } });
    expect(comparison.reasons).toContain("NO_SESSION_EVIDENCE");
    expect(comparison.reasons).toContain("SYNTHETIC_FIXTURE_ONLY");
  },
));

test("T08 content drift before or during the probe cannot report success", () => scenario(
  ({ project, inventory, state }) => {
    const snapshot = saveSnapshot("before", inventory, state);
    const updated = structuredClone(inventory);
    updated.observations[0].content.digest = digest("edited");
    const pre = runProbe(snapshot, "codex", "self-test", project, { ...state, observe: () => updated });
    expect(pre).toMatchObject({ result: "unknown", reasons: ["PROBE_TARGET_MISMATCH"], data: { eventCount: null } });
    let reads = 0;
    const during = runProbe(snapshot, "codex", "self-test", project, {
      ...state, observe: () => ++reads === 1 ? inventory : updated,
    });
    expect(during).toMatchObject({
      result: "unknown", reasons: ["PROBE_TARGET_MISMATCH"], data: { status: "unknown", eventCount: null },
    });
    expect(reads).toBe(2);
  },
));

test("P11 cache work does not affect probe targets or snapshot comparisons", () => scenario(
  ({ project, inventory, state }) => {
    const row = inventory.observations[0];
    row.kind = "plugin";
    row.scope = "user";
    row.content = { coverage: "partial", digest: digest("footprint"), fileSetDigest: digest("files"), ruleVersion: "plugin-content-v2" };
    const legacy = saveSnapshot("legacy", inventory, state);
    const cold = structuredClone(inventory);
    const warm = structuredClone(inventory);
    cold.observations[0].content.integrity = {
      inspected: 3, manifestReads: 1, hashed: 2, reused: 0, excluded: 0, reasons: [],
    };
    warm.observations[0].content.integrity = {
      inspected: 3, manifestReads: 1, hashed: 0, reused: 2, excluded: 0, reasons: [],
    };
    warm.integrityIndex = [{ key: digest("key"), metadata: digest("metadata"), digest: digest("payload") }];
    warm.integrityReasons = ["INTEGRITY_INDEX_UNAVAILABLE"];
    const coldSnapshot = saveSnapshot("cold", cold, state);
    const warmSnapshot = saveSnapshot("warm", warm, state);
    expect(compareSnapshots(coldSnapshot, warmSnapshot)).toMatchObject({ changes: [], unknown: ["CONTENT_PARTIALLY_OBSERVED"] });
    const data = [legacy, coldSnapshot, warmSnapshot].map(snapshot => {
      const outcome = runProbe(snapshot, "codex", "self-test", project, { ...state, observe: () => cold });
      expect(outcome.result).toBe("success");
      return outcome.data as { target: string };
    });
    expect(new Set(data.map(item => item.target)).size).toBe(1);
    expect(compareProbes(legacy, warmSnapshot, state).result).toBe("success");
  },
));

test("P11 interrupted fingerprints stop the fixture and leave prior attempts readable as unknown", () => scenario(
  ({ project, inventory, state }) => {
    function interrupted(reason: string): Inventory {
      const row = { ...inventory.observations[0], kind: "plugin" as const };
      row.content = {
        digest: null, coverage: "unknown",
        integrity: { inspected: 1, manifestReads: 0, hashed: 0, reused: 0, excluded: 1, reasons: [reason] },
      };
      return { ...inventory, observations: [row] };
    }
    const depth = interrupted("INTEGRITY_DEPTH_LIMIT");
    const link = interrupted("INTEGRITY_LINK_UNSAFE");
    const snapshot = saveSnapshot("interrupted", depth, state);
    let invocations = 0;
    const outcome = runProbe(snapshot, "codex", "self-test", project, {
      ...state, observe: () => link, fixture: {
        definition: "internal-event-v1",
        run(emit) { invocations++; emit(); return "finished"; },
      },
    });
    expect(invocations).toBe(0);
    expect(outcome).toMatchObject({
      result: "unknown", reasons: ["PROBE_TARGET_UNOBSERVED"], data: { before: null, eventCount: null },
    });

    const target = digest(JSON.stringify([depth.projectId, depth.observations.map(semanticObservation), depth.reasons]));
    const historical = {
      ...outcome.data as object, target, before: target, after: target,
      status: "pass", reason: "SYNTHETIC_FIXTURE_ONLY", eventCount: 1,
    };
    createJson(join(projectDir(depth.projectId, false, state), `probe-${snapshot.id}-1.json`), historical, state);
    const comparison = compareProbes(snapshot, snapshot, state);
    expect(comparison).toMatchObject({
      result: "unknown", data: { groups: [{ before: [
        { status: "unknown", reason: "PROBE_TARGET_UNOBSERVED" },
        { status: "unknown", reason: "PROBE_TARGET_UNOBSERVED" },
      ] }] },
    });
  },
));

test("T08 loss, failure, timeout, and inconsistent retries remain visible", () => scenario(
  ({ project, inventory, state }) => {
    const before = saveSnapshot("before", inventory, state);
    const after = saveSnapshot("after", inventory, state);
    const options = { ...state, observe: () => inventory };
    const withFixture = (run: (emit: () => void) => "finished" | "failed" | "timeout") => ({
      ...options, fixture: { definition: "internal-event-v1", run },
    });
    runProbe(before, "codex", "self-test", project, options);
    runProbe(after, "codex", "self-test", project, options);
    expect(runProbe(after, "codex", "self-test", project, withFixture(emit => {
      emit();
      emit();
      return "finished";
    }))).toMatchObject({ result: "changed", reasons: ["PROBE_EVENT_DUPLICATE"] });
    expect(runProbe(after, "codex", "self-test", project, withFixture(() => "finished")))
      .toMatchObject({ result: "unknown", reasons: ["PROBE_EVENT_MISSING"] });
    expect(runProbe(after, "codex", "self-test", project, withFixture(() => "timeout")))
      .toMatchObject({ result: "unknown", reasons: ["PROBE_TIMEOUT"] });
    expect(runProbe(after, "codex", "self-test", project, withFixture(() => "failed")))
      .toMatchObject({ result: "changed", reasons: ["PROBE_FAILED"] });
    const comparison = compareProbes(before, after, state);
    const group = (comparison.data as { groups: { after: unknown[]; status: string }[] }).groups[0];
    expect(group.status).toBe("unknown");
    expect(group.after).toHaveLength(5);
  },
));

test("T08 comparison requires the same definition and isolates unsupported hook attempts", () => scenario(
  ({ project, inventory, state }) => {
    const before = saveSnapshot("before", inventory, state);
    const after = saveSnapshot("after", inventory, state);
    const options = { ...state, observe: () => inventory };
    runProbe(before, "codex", "self-test", project, options);
    runProbe(after, "codex", "self-test", project, {
      ...options, fixture: { definition: "changed-definition", run: emit => { emit(); return "finished"; } },
    });
    const hook = runProbe(after, "claude-code", "hook", project, options);
    expect(hook).toMatchObject({ result: "unknown", reasons: ["PROVIDER_PROBE_UNSUPPORTED"], data: { eventCount: null } });
    expect(compareProbes(before, after, state)).toMatchObject({
      result: "unknown", data: { groups: [{ status: "unknown" }, { status: "unknown" }] },
    });
  },
));
