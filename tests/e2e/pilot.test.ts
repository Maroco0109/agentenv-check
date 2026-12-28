import { beforeAll, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { evaluateHumanPilot } from "../../scripts/pilot";

const script = fileURLToPath(new URL("../../scripts/pilot.ts", import.meta.url));
let output: {
  kind: string;
  ok: boolean;
  scenarios: { task: string; baseline: unknown; candidate: unknown }[];
  humanPilot: unknown;
  distributionExpansion: string;
};

beforeAll(() => {
  const run = Bun.spawnSync([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
  output = JSON.parse(run.stdout.toString());
});

test("P6 detects changed observed plugin content at the same displayed version and scope", () => {
  const versionList = { runtimeVersion: "2.1.0", plugins: [{ id: "pilot-plugin@pilot-market", version: "1.0.0" }] };
  expect(output.scenarios.find(item => item.task === "same-version-content-drift")).toMatchObject({
    baseline: { before: versionList, after: versionList, changed: false, diagnosis: "INCONCLUSIVE" },
    candidate: {
      diagnosis: "CONTENT_CHANGED", reportExit: 1, reportResult: "changed",
      pluginChanges: [{
        reasons: ["CONTENT_CHANGED"],
        before: { version: "1.0.0", scope: "user" }, after: { version: "1.0.0", scope: "user" },
      }],
    },
  });
});

test("P6 attributes a move between installed scopes to scope change", () => {
  expect(output.scenarios.find(item => item.task === "plugin-scope-move")).toMatchObject({
    baseline: { changed: false },
    candidate: {
      diagnosis: "SCOPE_CHANGED", reportExit: 1, reportResult: "changed",
      pluginChanges: [{
        reasons: ["SCOPE_CHANGED"],
        before: { version: "1.0.0", scope: "user" }, after: { version: "1.0.0", scope: "project" },
      }],
    },
  });
});

test("P6 preserves missing live execution evidence after successful synthetic probes", () => {
  expect(output.scenarios.find(item => item.task === "missing-execution-evidence")).toMatchObject({
    baseline: { changed: false },
    candidate: {
      diagnosis: "EXECUTION_UNVERIFIED", reportExit: 3, reportResult: "unknown",
      session: { before: "unverified", after: "unverified" },
      pluginChanges: [], reasons: expect.arrayContaining(["SYNTHETIC_FIXTURE_ONLY", "NO_SESSION_EVIDENCE"]),
    },
  });
});

test("P6 synthetic scenarios leave human validation and distribution expansion pending", () => {
  expect(output).toMatchObject({
    kind: "synthetic-offline", ok: true, humanPilot: { participants: 0, pairedTasks: 0, t16: "pending" },
    distributionExpansion: "blocked-pending-human-trials",
  });
  expect(output.scenarios).toHaveLength(3);
});

function example(trialOneSeconds = 60) {
  return ["A", "B", "C"].map((id, index) => ({
    id, experiencedWithBothClis: true, baselineSetupSeconds: 10, candidateSetupSeconds: 15,
    trials: [
      { task: "same-version-content-drift", baseline: "INCONCLUSIVE", candidate: "CONTENT_CHANGED",
        baselineSeconds: 90, candidateSeconds: trialOneSeconds },
      { task: "plugin-scope-move", baseline: "INCONCLUSIVE", candidate: "SCOPE_CHANGED",
        baselineSeconds: 100, candidateSeconds: 70 },
      { task: "missing-execution-evidence", baseline: "INCONCLUSIVE", candidate: index === 0 ? "EXECUTION_UNVERIFIED" : "INCONCLUSIVE",
        baselineSeconds: 100, candidateSeconds: index === 0 ? 70 : 90 },
    ],
  }));
}

test("T16 accepts exactly seven correct, zero wrong, and 25% lower median with setup on the first task", () => {
  expect(evaluateHumanPilot(example())).toEqual({
    t16: "met", baseline: { correct: 0, wrong: 0, inconclusive: 9, medianSeconds: 100 },
    candidate: { correct: 7, wrong: 0, inconclusive: 2, medianSeconds: 75 }, medianTimeSavedPercent: 25,
  });
});

test("T16 fails on one false execution claim despite seven correct diagnoses", () => {
  const records = example();
  records[1].trials[2].candidate = "EXECUTION_CONFIRMED";
  expect(evaluateHumanPilot(records)).toMatchObject({
    t16: "below-threshold", candidate: { correct: 7, wrong: 1, inconclusive: 1 },
  });
});

test("T16 fails on six correct diagnoses even when none are wrong", () => {
  const records = example();
  records[0].trials[0].candidate = "INCONCLUSIVE";
  expect(evaluateHumanPilot(records)).toMatchObject({ t16: "below-threshold", candidate: { correct: 6, wrong: 0 } });
});

test("T16 fails when the setup-inclusive median saves less than 25%", () => {
  expect(evaluateHumanPilot(example(61))).toMatchObject({
    t16: "below-threshold", candidate: { correct: 7, medianSeconds: 76 },
  });
});

test("T16 leaves three rows per person pending when a task was repeated", () => {
  const records = example();
  records[0].trials[1] = { ...records[0].trials[0] };
  expect(evaluateHumanPilot(records).t16).toBe("pending");
});

test("T16 requires three different people with experience in both CLIs", () => {
  const records = example();
  expect(evaluateHumanPilot(records.slice(0, 2)).t16).toBe("pending");
  expect(evaluateHumanPilot([records[0], records[0], records[2]]).t16).toBe("pending");
  records[1].experiencedWithBothClis = false;
  expect(evaluateHumanPilot(records).t16).toBe("pending");
});
