import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, extensionSourceKey } from "../../src/domain/model";
import { createJson, projectDir } from "../../src/storage/files";
import { readSnapshot, saveSnapshot } from "../../src/storage/snapshots";
import type { Envelope } from "../../src/domain/model";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

test("PATH priority changes expire scoped profile plans and snapshot probes", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-path-order-")));
  try {
    const home = join(root, "synthetic home");
    const project = join(root, "synthetic project");
    const first = join(root, "private first executable");
    const second = join(root, "private second executable");
    const marker = join(root, "vendor-executed");
    const stateHome = join(root, "state");
    for (const dir of [home, project, first, second]) mkdirSync(dir);
    for (const dir of [first, second]) {
      writeFileSync(join(dir, "codex"), `#!/bin/sh\n: > "${marker}"\n`, { mode: 0o700 });
    }
    const run = (paths: string[], ...args: string[]) => {
      const result = Bun.spawnSync([process.execPath, entry, ...args, "--project", project, "--json"], {
        cwd: project,
        env: {
          HOME: home, XDG_STATE_HOME: stateHome, PATH: paths.join(delimiter),
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        },
        stdout: "pipe", stderr: "pipe",
      });
      expect(result.stderr.toString()).toBe("");
      const text = result.stdout.toString();
      expect(text).not.toContain(root);
      return { exit: result.exitCode, report: JSON.parse(text) as Envelope };
    };
    const forward = [first, second];
    const reverse = [second, first];
    const before = run(forward, "snapshot", "save", "before");
    expect(before.exit).toBe(0);
    const projectId = before.report.scope.projectId!;
    const storage = { home, stateHome };
    const snapshot = readSnapshot("before", projectId, storage);
    const dir = projectDir(projectId, false, storage);
    const sorted = snapshot.inventory.observations.toSorted((a, b) => a.id.localeCompare(b.id));
    expect(run(forward, "init", "--providers", "codex", "--out", "setup").exit).toBe(0);
    expect(run(forward, "probe", "--provider", "codex", "--fixture", "self-test", "--snapshot", "before").exit).toBe(0);
    expect(run(reverse, "snapshot", "save", "after").exit).toBe(0);
    const diff = run(reverse, "diff", "before", "after");
    expect(diff.exit).toBe(1);
    expect(diff.report.reasons).toContain("RUNTIME_PRIORITY_CHANGED");
    const apply = run(reverse, "apply", "--plan", "setup");
    expect(apply.exit).toBe(4);
    expect(apply.report.reasons).toContain("OBSERVED_RUNTIMES_CHANGED");
    const probe = run(reverse, "probe", "--provider", "codex", "--fixture", "self-test", "--snapshot", "before");
    expect(probe.exit).toBe(3);
    expect(probe.report.reasons).toContain("PROBE_TARGET_MISMATCH");
    const attemptPath = join(dir, `probe-${snapshot.id}-0.json`);
    const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
    const report = run(reverse, "report", "--from", "before", "--to", "after");
    expect(report.exit).toBe(1);
    expect(report.report.data).toMatchObject({
      probes: { groups: [{ name: "codex/self-test", status: "unknown", before: [
        expect.objectContaining({ status: "pass", reason: "SYNTHETIC_FIXTURE_ONLY" }),
        expect.objectContaining({ status: "unknown", reason: "PROBE_TARGET_MISMATCH" }),
      ], after: [] }] },
    });

    // Build a snapshot and attempt in the format from before priority and extension coverage were recorded.
    const legacyInventory = { ...snapshot.inventory };
    delete legacyInventory.extensionSources;
    const legacy = saveSnapshot("legacy", legacyInventory, storage);
    const legacyAttemptPath = join(dir, `probe-${legacy.id}-0.json`);
    const oldTarget = digest(JSON.stringify([projectId, sorted, snapshot.inventory.reasons.toSorted()]));
    const legacyAttempt = { ...attempt, snapshotId: legacy.id, target: oldTarget, before: oldTarget, after: oldTarget };
    createJson(legacyAttemptPath, legacyAttempt, storage);
    const legacyReport = run(reverse, "report", "--from", "legacy", "--to", "after");
    expect(legacyReport.exit).toBe(1);
    expect(legacyReport.report.reasons).toContain("PRIORITY_UNOBSERVED");
    expect(legacyReport.report.data).toMatchObject({
      probes: { groups: [{ name: "codex/self-test", status: "unknown", before: [
        expect.objectContaining({ status: "unknown", reason: "PRIORITY_UNOBSERVED" }),
      ], after: [] }] },
    });
    writeFileSync(legacyAttemptPath, JSON.stringify({ ...legacyAttempt, target: digest("arbitrary") }));
    expect(run(reverse, "report", "--from", "legacy", "--to", "after").exit).toBe(2);

    const planPath = join(dir, "plan-setup.json");
    const { id: currentId, ...oldPlan } = JSON.parse(readFileSync(planPath, "utf8"));
    oldPlan.observed = digest(JSON.stringify(sorted));
    const oldPlanId = digest(JSON.stringify(oldPlan));
    expect(oldPlanId).not.toBe(currentId);
    writeFileSync(planPath, JSON.stringify({ ...oldPlan, id: oldPlanId }));
    const after = { schemaVersion: 1, projectId, providers: ["codex"] };
    const body = { schemaVersion: 1, projectId, planId: oldPlanId, before: null,
      after: digest(JSON.stringify(after)), status: "pending", createdAt: new Date().toISOString() };
    const request = digest(JSON.stringify(["apply", oldPlanId]));
    const id = digest(JSON.stringify({ body, action: "apply", request }));
    createJson(join(dir, "lifecycle-000001.json"), {
      receipt: { ...body, id }, before: null, after, action: "apply", request,
    }, storage);
    const retry = run(forward, "apply", "--plan", "setup");
    expect(retry.exit).toBe(4);
    expect(retry.report.reasons).toContain("OBSERVED_RUNTIMES_CHANGED");
    const abort = run(forward, "apply", "--plan", "setup", "--abort-pending");
    expect(abort.exit).toBe(0);
    expect(abort.report.data).toMatchObject({ changed: false, aborted: true });
    expect(existsSync(join(dir, "profile.json"))).toBe(false);

    expect(run([first], "snapshot", "save", "single").exit).toBe(0);
    const single = readSnapshot("single", projectId, storage).inventory;
    const singleSorted = single.observations.toSorted((a, b) => a.id.localeCompare(b.id));
    const sources = single.extensionSources!.toSorted((a, b) => extensionSourceKey(a).localeCompare(extensionSourceKey(b)));
    const singleAttempt = run([first], "probe", "--provider", "codex", "--fixture", "self-test", "--snapshot", "single");
    expect(singleAttempt.exit).toBe(0);
    expect(singleAttempt.report.data).toMatchObject({
      target: digest(JSON.stringify([projectId, singleSorted, single.reasons.toSorted(), sources])),
    });
    const plan = run([first], "init", "--providers", "codex", "--out", "single-plan");
    expect(plan.report.data).toMatchObject({ observed: digest(JSON.stringify(singleSorted)) });
    expect(run([first], "apply", "--plan", "single-plan").exit).toBe(0);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
