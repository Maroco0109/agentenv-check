import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A version manager may put a shell shim on PATH, which cannot serve as the interpreter of a fixture script.
const python = Bun.spawnSync([Bun.which("python3")!, "-c", "import sys; print(sys.executable)"]).stdout.toString().trim();
const installer = fileURLToPath(new URL("../../scripts/strict_install.py", import.meta.url));
const tarFixture = `
import hashlib, io, json, sys, tarfile
path, version, variant, *bundled = sys.argv[1:]
payload = ("#!/usr/bin/env bun\\nconsole.log('" + version + "');\\n").encode()
if bundled: payload = open(bundled[0], "rb").read()
manifest = json.dumps({"schemaVersion":1,"version":version,"files":[{
    "path":"agentenv-check.js","mode":493,"size":len(payload),"sha256":hashlib.sha256(payload).hexdigest()
}]}).encode()
with tarfile.open(path, "w:gz", format=tarfile.USTAR_FORMAT) as archive:
    for name, data, mode in [("agentenv-check.js", payload, 0o755), ("manifest.json", manifest, 0o644)]:
        if name == "manifest.json" and variant == "missing": continue
        member = tarfile.TarInfo(name)
        member.mode = 0o711 if name == "agentenv-check.js" and variant == "mode" else mode
        member.size = len(data)
        archive.addfile(member, io.BytesIO(data))
    if variant in ("extra", "link"):
        extra = tarfile.TarInfo("extra")
        if variant == "link":
            extra.name = "../outside"
            extra.type = tarfile.SYMTYPE
            extra.linkname = "anything"
        archive.addfile(extra)
`;

function fixture(run: (ctx: ReturnType<typeof setup>) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "aenv-strict-")));
  try { run(setup(home)); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

function setup(home: string) {
  const gh = join(home, "fake-gh");
  const log = join(home, "trusted-gh.calls");
  const personal = join(home, ".local", "share", "harnessctl");
  const root = join(home, ".local", "share", "agentenv-check-strict");
  mkdirSync(personal, { recursive: true });
  writeFileSync(join(personal, "preserve"), "original");
  writeFileSync(gh, `#!${python}
import hashlib, json, os, sys
args=sys.argv[1:]
with open(os.environ["MOCK_LOG"], "a") as log: log.write(json.dumps(args) + "\\n")
def option(name): return args[args.index(name)+1]
need_repo=option("-R") == "example/agentenv-check"
if args[:2] == ["release", "verify-asset"]:
    valid = args[2] == os.environ["MOCK_TAG"] and hashlib.sha256(open(args[3],"rb").read()).hexdigest() == os.environ["MOCK_SHA"]
elif args[:2] == ["attestation","verify"]:
    valid = option("--signer-workflow") == "example/agentenv-check/.github/workflows/release.yml" and option("--source-ref") == "refs/tags/" + os.environ["MOCK_TAG"] and "--deny-self-hosted-runners" in args
else: valid = False
sys.exit(0 if valid and need_repo else 1)
`, { mode: 0o700 });
  function archive(version: string, variant = "valid", bundle?: string) {
    const dir = mkdtempSync(join(home, "asset-"));
    const path = join(dir, `agentenv-check-${version}.tar.gz`);
    const result = Bun.spawnSync([python, "-c", tarFixture, path, version, variant, ...(bundle ? [bundle] : [])]);
    expect(result.exitCode).toBe(0);
    const sha = createHash("sha256").update(readFileSync(path)).digest("hex");
    return { path, sha, version };
  }
  function install(asset: ReturnType<typeof archive>, flags: { repo?: string; tag?: string; workflow?: string; bun?: string } = {}) {
    return Bun.spawnSync([python, installer, "install", asset.path,
      "--repo", flags.repo ?? "example/agentenv-check", "--tag", flags.tag ?? "v" + asset.version,
      "--workflow", flags.workflow ?? ".github/workflows/release.yml",
      "--gh", gh, "--bun", flags.bun ?? process.execPath], {
      env: { HOME: home, MOCK_LOG: log, MOCK_TAG: "v" + asset.version, MOCK_SHA: asset.sha },
    });
  }
  function recover(op: string) {
    return Bun.spawnSync([python, installer, op], { env: { HOME: home } });
  }
  function installedVersion() {
    const cli = join(root, "current", "agentenv-check");
    return Bun.spawnSync([process.execPath, cli, "--version"], {
      env: { HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    }).stdout.toString().trim();
  }
  return { home, root, personal, log, archive, install, recover, installedVersion };
}

test("T13 requires both release asset identity and the pinned build provenance", () => fixture((ctx) => {
  const asset = ctx.archive("0.1.0");
  for (const options of [{ repo: "example/other" }, { tag: "0.1.0" }, { workflow: ".github/workflows/other.yml" }]) {
    expect(ctx.install(asset, options).exitCode).toBe(4);
    expect(existsSync(ctx.root)).toBe(false);
  }
  writeFileSync(asset.path, "changed");
  expect(ctx.install(asset).exitCode).toBe(4);
  expect(existsSync(ctx.root)).toBe(false);
  const calls = readFileSync(ctx.log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(calls.some((entry) => entry[0] === "attestation" && entry.includes("refs/tags/v0.1.0"))).toBe(true);
}));

test("T13 rejects verified-looking archives with malformed layout before running Bun", () => fixture((ctx) => {
  const marker = join(ctx.home, "ran-bun");
  const bun = join(ctx.home, "fake-bun");
  writeFileSync(bun, `#!${python}\nopen(${JSON.stringify(marker)}, "w").close()\nprint("0.1.0")\n`, { mode: 0o700 });
  for (const variant of ["missing", "extra", "mode", "link"]) {
    expect(ctx.install(ctx.archive("0.1.0", variant), { bun }).exitCode).toBe(4);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(ctx.root)).toBe(false);
  }
}));

test("T01/T14 clean upgrade, interrupted readiness, prior version and safe removal", () => fixture((ctx) => {
  const first = ctx.archive("0.1.0");
  const second = ctx.archive("0.1.1");
  expect(ctx.install(first).exitCode).toBe(0);
  expect(ctx.installedVersion()).toBe("0.1.0");
  expect(JSON.parse(ctx.install(first).stdout.toString()).status).toBe("unchanged");
  const interrupted = join(ctx.home, "interrupted");
  writeFileSync(interrupted, `#!${python}\nimport os, signal\nos.kill(os.getppid(), signal.SIGTERM)\n`, { mode: 0o700 });
  expect(ctx.install(second, { bun: interrupted }).signalCode).toBe("SIGTERM");
  expect(ctx.installedVersion()).toBe("0.1.0");
  expect(ctx.install(second).exitCode).toBe(0);
  expect(ctx.installedVersion()).toBe("0.1.1");
  expect(ctx.recover("rollback").exitCode).toBe(0);
  expect(ctx.installedVersion()).toBe("0.1.0");
  expect(ctx.recover("uninstall").exitCode).toBe(0);
  expect(existsSync(join(ctx.root, "current"))).toBe(false);
  expect(readFileSync(join(ctx.personal, "preserve"), "utf8")).toBe("original");
}));

test("T14 preserves a foreign activation and refuses rollback to edited release bytes", () => fixture((ctx) => {
  const first = ctx.archive("0.1.0");
  const second = ctx.archive("0.1.1");
  expect(ctx.install(first).exitCode).toBe(0);
  expect(ctx.install(second).exitCode).toBe(0);
  writeFileSync(join(ctx.root, "releases", first.sha, "dist", "agentenv-check.js"), "changed");
  expect(ctx.recover("rollback").exitCode).toBe(4);
  expect(ctx.installedVersion()).toBe("0.1.1");
  rmSync(join(ctx.root, "current"));
  symlinkSync(ctx.personal, join(ctx.root, "current"));
  expect(ctx.recover("uninstall").exitCode).toBe(4);
  expect(readFileSync(join(ctx.root, "current", "preserve"), "utf8")).toBe("original");
}));

test("T12/T15 strict install of independently built CLI verifies its installed payload", () => fixture((ctx) => {
  const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
  const bundle = join(ctx.home, "bundle.js");
  const env = { HOME: ctx.home, PATH: "/usr/bin:/bin", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  const build = Bun.spawnSync([process.execPath, "build", "--target=bun", "--outfile=" + bundle, entry], { env });
  expect(build.exitCode).toBe(0);
  const installed = ctx.install(ctx.archive("0.1.0", "valid", bundle));
  expect(installed.stderr.toString()).toBe("");
  expect(installed.exitCode).toBe(0);
  const cli = join(ctx.root, "current", "agentenv-check");
  const run = Bun.spawnSync([process.execPath, cli, "doctor", "--verify", "--json"], { env: { ...env, PATH: join(ctx.root, "current") + ":/usr/bin:/bin" }, cwd: ctx.home });
  expect(run.stderr.toString()).toBe("");
  const report = JSON.parse(run.stdout.toString());
  expect(report.reasons).toContain("LOCAL_MANIFEST_MATCH");
  expect(report.data.path.status).toBe("points-to-running");
  expect(report.data.provenance.status).toBe("unknown");
  expect(report.result).toBe("unknown");
}));
