import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope, Inventory } from "../../src/domain/model";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

function run(home: string, paths: string[], project = home, extra: string[] = []) {
  const result = Bun.spawnSync([process.execPath, entry, "doctor", "--project", project, "--json", ...extra], {
    env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: home, PATH: paths.join(delimiter) },
    cwd: home,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  const output = result.stdout.toString();
  return { exit: result.exitCode, output, report: JSON.parse(output) as Envelope };
}

test("T02 doctor reads a clean home without writing to it", () => {
  const home = mkdtempSync(join(tmpdir(), "agentenv-check-doctor-"));
  try {
    const { report, exit } = run(home, []);
    expect(exit).toBe(0);
    expect(report.result).toBe("success");
    expect((report.data as Inventory).observations).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
    const missing = run(home, [], join(home, "missing-private-project"));
    expect(missing.exit).toBe(2);
    expect(missing.report.reasons).toEqual(["PROJECT_UNAVAILABLE"]);
    expect(missing.output).not.toContain("missing-private-project");
    const incompatible = run(home, [], home, ["--local-names"]);
    expect(incompatible.exit).toBe(2);
    expect(incompatible.report.data).toBeNull();
    const isolatedQuery = run(home, [], home, ["--query-provider", "codex"]);
    expect(isolatedQuery.exit).toBe(3);
    expect(isolatedQuery.report.data).toMatchObject({
      inventory: { observations: [] },
      providerQuery: { provider: "codex", observations: [], reasons: ["NO_QUALIFIED_OFFLINE_PROVIDER"] },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T02–T03 doctor preserves opaque candidates and never launches them", () => {
  const home = mkdtempSync(join(tmpdir(), "agentenv-check-doctor-"));
  try {
    const first = join(home, "private bin");
    const second = join(home, "other bin");
    const marker = join(home, "execution");
    const hook = join(home, "existing hook");
    mkdirSync(first);
    mkdirSync(second);
    const executable = join(first, "codex");
    writeFileSync(executable, '#!/bin/sh\n: > "' + marker + '"\n', { mode: 0o700 });
    symlinkSync(executable, join(second, "codex"));
    writeFileSync(hook, "unchanged");
    const { report, exit, output } = run(home, [first, second]);
    const inventory = report.data as Inventory;
    expect(exit).toBe(0);
    expect(inventory.reasons).toContain("MULTIPLE_RUNTIME_CANDIDATES");
    expect(inventory.observations).toHaveLength(2);
    expect(new Set(inventory.observations.map((item) => item.id)).size).toBe(2);
    for (const item of inventory.observations) {
      expect(item).toMatchObject({ installed: true, version: null, enabled: null, loaded: null, verified: null });
    }
    expect(output).not.toContain(home);
    expect(output).not.toContain("private bin");
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(hook, "utf8")).toBe("unchanged");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T03 plugin names are visible only by human-output opt-in", () => {
  const home = mkdtempSync(join(tmpdir(), "agentenv-check-local-names-"));
  try {
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), '[plugins."private-plugin@private-market"]\nenabled = true\n');
    const invoke = (extra: string[]) => Bun.spawnSync([process.execPath, entry, "doctor", ...extra], {
      cwd: home,
      env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: home, PATH: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(invoke([]).stdout.toString()).not.toContain("private-plugin");
    expect(invoke(["--json"]).stdout.toString()).not.toContain("private-plugin");
    expect(invoke(["--local-names"]).stdout.toString()).toContain("private-plugin@private-market");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
