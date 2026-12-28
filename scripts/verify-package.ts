import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import packageInfo from "../package.json";
import { earlierShebang, executable, localDirectory, manifestName, regularFile, verifyDist, verifyPayload } from "./build";

type ArchiveKind = "npm" | "release";

const tarPath = "/usr/bin/tar";
const fileMode = 0o644;
const archiveMtime = new Date("2000-01-01T00:00:00.000Z");

function makeReleaseArchive(staging: string, name: string, payload: ReturnType<typeof verifyDist>) {
  const members = [
    { name: executable, bytes: payload.bundle, mode: 0o755 },
    { name: manifestName, bytes: payload.contents, mode: fileMode },
  ];
  for (const member of members) {
    const path = join(staging, member.name);
    writeFileSync(path, member.bytes, { flag: "wx", mode: member.mode });
    chmodSync(path, member.mode);
    utimesSync(path, archiveMtime, archiveMtime);
  }
  run([tarPath, "--format", "ustar", "--uid", "0", "--gid", "0",
    "--uname", "root", "--gname", "root", "-czf", join(staging, name),
    "-C", staging, executable, manifestName]);
}

function run(args: string[]): Buffer {
  const { exitCode, stdout } = Bun.spawnSync(args, {
    env: { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" },
    stdout: "pipe", stderr: "pipe",
  });
  if (exitCode !== 0) throw new Error(`Packaging command failed: ${args.slice(0, 3).join(" ")}`);
  return stdout;
}

export function verifyArchive(path: string, kind: ArchiveKind,
  expected?: ReturnType<typeof verifyDist>, shebang?: RegExp) {
  const prefix = kind === "npm" ? "package/dist/" : "";
  const bin = `${prefix}${executable}`;
  const manifest = `${prefix}${manifestName}`;
  const allowed = kind === "npm"
    ? [bin, manifest, "package/package.json", "package/README.md", "package/LICENSE"]
    : [bin, manifest];
  const normalizedPath = resolve(path);
  const names = run([tarPath, "-tf", normalizedPath]).toString().trimEnd().split("\n");
  if (names.length !== allowed.length || new Set(names).size !== names.length || names.some(name => !allowed.includes(name))) {
    throw new Error("Unexpected archive file list");
  }
  const entries = run([tarPath, "-tvf", normalizedPath]).toString().trimEnd().split("\n");
  if (entries.length !== names.length || entries.some((line, index) => {
    const name = names[index];
    const mode = name === bin ? "-rwxr-xr-x" : "-rw-r--r--";
    const invalidMode = !line.startsWith(mode + " ");
    const invalidName = !line.endsWith(" " + name);
    const invalidOwner = expected && !/^[^ ]+ +\d+ +(?:root|0) +(?:root|0) +/.test(line);
    return invalidMode || invalidName || invalidOwner;
  })) {
    throw new Error("Unexpected archive file type or permissions");
  }
  const readEntry = (name: string) => run([tarPath, "-xOf", normalizedPath, name]);
  const bundle = readEntry(bin);
  const contents = readEntry(manifest);
  verifyPayload(bundle, contents, shebang);
  if (expected && (!expected.bundle.equals(bundle) || !expected.contents.equals(contents))) {
    throw new Error("Archive payload differs from dist");
  }
  if (kind === "npm" && !readEntry("package/LICENSE").equals(readFileSync("LICENSE"))) {
    throw new Error("Archive LICENSE differs from source");
  }
  if (kind === "npm" && expected) {
    const metadata = JSON.parse(readEntry("package/package.json").toString()) as unknown;
    if (JSON.stringify(metadata) !== JSON.stringify(packageInfo)) {
      throw new Error("Archive package metadata differs from source");
    }
    if (!readEntry("package/README.md").equals(readFileSync("README.md"))) {
      throw new Error("Archive README differs from source");
    }
  }
}

function packageRelease() {
  const expected = verifyDist("dist");
  localDirectory("work");
  localDirectory("work/release");
  const staging = mkdtempSync(resolve("work/release/.pack-"));
  try {
    const archives = [
      { kind: "npm", name: `agentenv-check-${packageInfo.version}.tgz` },
      { kind: "release", name: `agentenv-check-${packageInfo.version}.tar.gz` },
    ] as const;
    run([process.execPath, "pm", "pack", "--ignore-scripts", "--destination", staging]);
    makeReleaseArchive(staging, archives[1].name, expected);
    for (const { name, kind } of archives) {
      const path = join(staging, name);
      chmodSync(path, fileMode);
      verifyArchive(path, kind, expected);
      const destination = join("work/release", name);
      if (regularFile(destination, fileMode)) verifyArchive(destination, kind, undefined, earlierShebang);
    }
    for (const { name } of archives) renameSync(join(staging, name), join("work/release", name));
    console.log("Verified npm and release archives against the same local payload.");
    console.log("Release provenance: unverified (local build).");
  } finally {
    rmSync(staging, { recursive: true });
  }
}

if (import.meta.main) packageRelease();
