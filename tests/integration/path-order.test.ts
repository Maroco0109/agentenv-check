import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope } from "../../src/domain/model";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

test("diff and report show PATH priority changes without running a candidate", () => {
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
    expect(run(forward, "snapshot", "save", "before").exit).toBe(0);
    expect(run(reverse, "snapshot", "save", "after").exit).toBe(0);
    const diff = run(reverse, "diff", "before", "after");
    expect(diff.exit).toBe(1);
    expect(diff.report.reasons).toContain("RUNTIME_PRIORITY_CHANGED");
    const report = run(reverse, "report", "--from", "before", "--to", "after");
    expect(report.exit).toBe(1);
    expect(report.report.reasons).toContain("RUNTIME_PRIORITY_CHANGED");
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
