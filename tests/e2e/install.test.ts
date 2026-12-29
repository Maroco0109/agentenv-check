import { expect, test } from "bun:test";
import {
  appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { version } from "../../package.json";
import { verifyInstallation } from "../../src/release/verify-install";
import { node } from "../cli";

const repository = fileURLToPath(new URL("../../", import.meta.url));

test("T01/T12/T14 follows a local Bun installation through verification and removal", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-installed-")));
  try {
    const home = join(root, "home");
    const repo = join(root, "build");
    const project = join(root, "user project");
    const privateBin = join(home, "private-bin");
    const installBin = join(home, "public-bin");
    const helperBin = join(home, "tools");
    const nodeBin = join(home, "node");
    const global = join(home, "bun-install");
    for (const path of [repo, project, privateBin, installBin, helperBin, nodeBin, global, join(home, ".codex")]) {
      mkdirSync(path, { recursive: true });
    }
    symlinkSync(process.execPath, join(helperBin, "bun"));
    symlinkSync(node, join(nodeBin, "node"));
    for (const source of ["src", "scripts", "schemas", "package.json", "README.md", "LICENSE", "NOTICE", "bun.lock"]) {
      if (existsSync(join(repository, source))) cpSync(join(repository, source), join(repo, source), { recursive: true });
    }
    cpSync(join(repository, "node_modules/smol-toml"), join(repo, "node_modules/smol-toml"), { recursive: true });
    // The installed CLI has to run without Bun on PATH.
    const path = [installBin, privateBin, nodeBin].join(delimiter);
    const env = {
      HOME: home,
      PATH: path,
      BUN_INSTALL: join(home, ".bun"),
      BUN_INSTALL_BIN: installBin,
      BUN_INSTALL_GLOBAL_DIR: global,
      BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_STATE_HOME: join(home, "state"),
    };
    const run = (args: string[], cwd = project, overrides: Record<string, string> = {}) => Bun.spawnSync(args, {
      cwd, env: { ...env, ...overrides }, stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    const assertExit = (result: ReturnType<typeof run>, expected = 0) => {
      if (result.exitCode !== expected) throw new Error(result.stdout.toString() + result.stderr.toString());
    };
    const personalTool = join(home, "dummy-personal-tool");
    const personalCommand = join(privateBin, "harnessctl");
    const personalHook = join(home, ".codex", "hooks.json");
    const options = join(home, ".codex", "config.toml");
    writeFileSync(personalTool, "#!/bin/sh\nprintf 'personal tool\\n'\n", { mode: 0o700 });
    symlinkSync(personalTool, personalCommand);
    writeFileSync(personalHook, '{"hooks":[]}', { mode: 0o600 });
    writeFileSync(options, "# preserve these options\n", { mode: 0o600 });
    const privateFiles = [personalTool, personalHook, options];
    const before = privateFiles.map((file) => [readFileSync(file, "utf8"), lstatSync(file).mode]);
    const preserved = () => {
      expect(readlinkSync(personalCommand)).toBe(personalTool);
      expect(privateFiles.map((file) => [readFileSync(file, "utf8"), lstatSync(file).mode])).toEqual(before);
      expect(run([personalCommand]).stdout.toString().trim()).toBe("personal tool");
    };

    const buildEnv = { PATH: [helperBin, "/usr/bin", "/bin"].join(delimiter) };
    assertExit(run([process.execPath, "run", "build"], repo, buildEnv));

    assertExit(run([process.execPath, "run", "verify:package"], repo, buildEnv));
    const archive = join(repo, `work/release/agentenv-check-${version}.tgz`);
    const install = [process.execPath, "install", "--global", "--offline", "--ignore-scripts", archive];
    const launcher = join(installBin, "agentenv-check");
    const cold = run([process.execPath, "install", "--global", "--offline", "--ignore-scripts", `agentenv-check@${version}`]);
    expect(cold.exitCode).not.toBe(0);
    expect(existsSync(launcher)).toBe(false);
    assertExit(run(install));
    const installed = realpathSync(launcher);
    const check = run([launcher, "doctor", "--verify", "--json"]);
    assertExit(check, 3);
    const report = JSON.parse(check.stdout.toString());
    expect(report.data).toMatchObject({
      integrity: { status: "matches-local-manifest" },
      provenance: { status: "unknown" },
      path: { status: "points-to-running" },
      integrations: "unverified",
    });
    expect(check.stdout.toString()).not.toContain(home);

    assertExit(run(install));
    expect(realpathSync(launcher)).toBe(installed);
    for (const label of ["before", "after"]) assertExit(run([launcher, "snapshot", "save", label, "--json"]));
    // The preserved settings are not valid configuration, so the comparison reports a gap.
    const compared = run([launcher, "diff", "before", "after", "--json"]);
    assertExit(compared, 3);
    expect(JSON.parse(compared.stdout.toString()).data).toMatchObject({ before: { label: "before" }, after: { label: "after" }, changes: [] });

    const duplicate = join(privateBin, "agentenv-check");
    symlinkSync(installed, duplicate);
    const collision = run([launcher, "doctor", "--verify", "--json"]);
    assertExit(collision, 4);
    expect(JSON.parse(collision.stdout.toString()).data.path.status).toBe("multiple");
    rmSync(duplicate);
    preserved();

    assertExit(run([process.execPath, "remove", "--global", "--offline", "agentenv-check"]));
    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(env.XDG_STATE_HOME)).toBe(true);
    preserved();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("T13 local installation validation rejects a changed payload, mode or manifest link", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-integrity-")));
  try {
    const entry = join(root, "agentenv-check.js");
    const manifest = join(root, "manifest.json");
    const bytes = "fixture";
    writeFileSync(entry, bytes, { mode: 0o755 });
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const metadata = JSON.stringify({ schemaVersion: 1, version, files: [{ path: "agentenv-check.js", size: bytes.length, mode: 0o755, sha256 }] });
    writeFileSync(manifest, metadata, { mode: 0o644 });
    expect(verifyInstallation(entry, version, "").data.integrity.status).toBe("matches-local-manifest");
    appendFileSync(entry, " changed");
    expect(verifyInstallation(entry, version, "").data.integrity.status).toBe("mismatch");
    writeFileSync(entry, bytes);
    chmodSync(entry, 0o644);
    expect(verifyInstallation(entry, version, "").result).toBe("conflict");
    chmodSync(entry, 0o755);
    rmSync(manifest);
    symlinkSync(entry, manifest);
    expect(verifyInstallation(entry, version, "").data.integrity.reason).toBe("PACKAGE_LINK_UNSUPPORTED");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
