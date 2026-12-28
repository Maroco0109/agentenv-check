import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { version } from "../../package.json";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

function invoke(home: string, args: string[]) {
  return Bun.spawnSync([process.execPath, entry, ...args], {
    cwd: home,
    env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: home, PATH: join(home, "bin") },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("T01 bootstrap preserves an existing command and hook in a synthetic home", () => {
  const home = mkdtempSync(join(tmpdir(), "agentenv-check-"));
  try {
    mkdirSync(join(home, "bin"));
    mkdirSync(join(home, ".codex"));
    const target = join(home, "personal-cli");
    const existing = join(home, "bin", "harnessctl");
    const hook = join(home, ".codex", "hooks.json");
    writeFileSync(target, "personal CLI", { mode: 0o700 });
    symlinkSync(target, existing);
    writeFileSync(hook, '{"hooks":[]}', { mode: 0o600 });
    const before = [lstatSync(existing).mode, lstatSync(target).mode, lstatSync(hook).mode];
    expect(invoke(home, ["--help"]).exitCode).toBe(0);
    expect(invoke(home, ["--version"]).stdout.toString().trim()).toBe(version);
    expect(readFileSync(existing, "utf8")).toBe("personal CLI");
    expect(readFileSync(hook, "utf8")).toBe('{"hooks":[]}');
    expect([lstatSync(existing).mode, lstatSync(target).mode, lstatSync(hook).mode]).toEqual(before);
    expect(readdirSync(home).sort()).toEqual([".codex", "bin", "personal-cli"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T02 bootstrap displays help in a clean home without creating files", () => {
  const home = mkdtempSync(join(tmpdir(), "agentenv-check-"));
  try {
    const result = invoke(home, []);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("Usage: agentenv-check");
    expect(invoke(home, ["unsupported"]).exitCode).toBe(2);
    expect(readdirSync(home)).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
