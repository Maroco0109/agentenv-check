import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope } from "../../src/domain/model";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

function fixture(testCase: (roots: {
  home: string;
  project: string;
  state: string;
  run: (...args: string[]) => { exit: number | null; report: Envelope };
}) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-check-commands-")));
  const home = join(root, "profile");
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(home);
  mkdirSync(project);
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const name of ["codex", "omx"]) writeFileSync(join(bin, name), "synthetic runtime", { mode: 0o700 });
  try {
    testCase({
      home, project, state,
      run(...args) {
        const result = Bun.spawnSync([process.execPath, entry, ...args, "--project", project, "--json"], {
          cwd: project,
          env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: home, XDG_STATE_HOME: state, PATH: bin },
          stderr: "pipe",
          stdout: "pipe",
        });
        expect(result.stderr.toString()).toBe("");
        return { exit: result.exitCode, report: JSON.parse(result.stdout.toString()) as Envelope };
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("T10 commands keep profile planning and reapplication separate from existing agent files", () => fixture(({ home, project, state, run }) => {
  mkdirSync(join(home, ".codex"));
  const config = join(home, ".codex", "config.toml");
  writeFileSync(config, "# preserve existing configuration\n");
  expect(run("doctor", "--profile").exit).toBe(2);
  expect(run("doctor", "--profile", "--query-provider", "codex").exit).toBe(2);
  expect(run("init", "--providers", "codex,omx").exit).toBe(0);
  expect(readdirSync(project)).toEqual([]);
  expect(run("init", "--providers", "codex,codex").exit).toBe(2);
  expect(run("apply").exit).toBe(2);
  expect(run("init", "--providers", "codex", "--out", "setup.json").exit).toBe(0);
  const response = run("apply", "--plan", "setup.json");
  expect(response.exit).toBe(0);
  expect(response.report.data).toMatchObject({ changed: true, receipt: { id: expect.any(String) } });
  const receipt = (response.report.data as { receipt: { id: string } }).receipt;
  const profiled = run("doctor", "--profile");
  expect(profiled.exit).toBe(0);
  expect(profiled.report.reasons).toContain("PROFILE_SCOPE_SELECTED");
  expect((profiled.report.data as { observations: { provider: string }[] }).observations.map((item) => item.provider)).toEqual(["codex"]);
  expect(run("apply", "--plan", "setup.json").report.data).toEqual({ changed: false });
  expect(run("detach").report.data).toMatchObject({ changed: false, wouldDetach: true, managed: true });
  expect(run("rollback", "--receipt", receipt.id).report.data).toMatchObject({ changed: true });
  expect(run("rollback", "--receipt", receipt.id).report.data).toEqual({ changed: false });
  expect(run("apply", "--plan", "setup.json").report.data).toMatchObject({ changed: true });
  expect(run("detach", "--apply").report.data).toMatchObject({ changed: true });
  expect(run("detach", "--apply").report.data).toEqual({ changed: false });
  expect(readdirSync(state)).toEqual(["agentenv-check"]);
  expect(readdirSync(project)).toEqual([]);
  expect(readFileSync(config, "utf8")).toBe("# preserve existing configuration\n");
}));

test("T08 reports only the requested snapshots and separates fixture evidence from live sessions", () => fixture(({ run }) => {
  expect(run("snapshot", "save", "before").exit).toBe(0);
  expect(run("snapshot", "save", "after").exit).toBe(0);
  const denied = run("probe", "--provider", "codex", "--fixture", "hook", "--snapshot", "before");
  expect(denied.exit).toBe(3);
  expect(denied.report.result).toBe("unknown");
  expect(run("probe", "--provider", "omx", "--fixture", "self-test", "--snapshot", "before").exit).toBe(2);
  const report = run("report", "--from", "before", "--to", "after");
  expect(report.exit).toBe(3);
  expect(report.report.data).toMatchObject({
    before: { label: "before" }, after: { label: "after" },
    session: { before: "unverified", after: "unverified" },
  });
  expect(report.report.unknown).toContain("NO_SESSION_EVIDENCE");

  const verifyBefore = run("probe", "--provider", "claude-code", "--fixture", "self-test", "--snapshot", "before");
  const verifyAfter = run("probe", "--provider", "claude-code", "--fixture", "self-test", "--snapshot", "after");
  expect(verifyBefore.exit).toBe(0);
  expect(verifyAfter.exit).toBe(0);
  expect(verifyBefore.report.reasons).toContain("SYNTHETIC_FIXTURE_ONLY");
  expect(run("snapshot", "save", "unrelated").exit).toBe(0);
  expect(run("probe", "--provider", "claude-code", "--fixture", "self-test", "--snapshot", "unrelated").exit).toBe(0);
  const comparison = run("report", "--from", "before", "--to", "after");
  expect(comparison.report.data).toMatchObject({
    session: { before: "unverified", after: "unverified" },
    probes: {
      groups: expect.arrayContaining([expect.objectContaining({
        name: "claude-code/self-test",
        status: "same",
        before: [verifyBefore.report.data],
        after: [verifyAfter.report.data],
      })]),
    },
  });
}));
