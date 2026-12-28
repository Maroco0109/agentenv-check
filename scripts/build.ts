import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import packageInfo from "../package.json";

const { version } = packageInfo;
export const executable = "agentenv-check.js";
export const manifestName = "manifest.json";
const allowedFiles = [executable, manifestName];
const executableMode = 0o755;
const jsonMode = 0o644;
const nodeShebang = /^#!\/usr\/bin\/env node\n/;
/** Builds from before the move to Node start with Bun. They are only accepted as output to replace. */
export const earlierShebang = /^#!\/usr\/bin\/env (?:bun|node)\n/;

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function manifest(bundle: Uint8Array) {
  return {
    schemaVersion: 1, version, files: [{
      path: executable, size: bundle.length, mode: executableMode, sha256: sha256(bundle),
    }],
  };
}

export function verifyPayload(bundle: Uint8Array, contents: Uint8Array, shebang = nodeShebang) {
  if (!shebang.test(Buffer.from(bundle.subarray(0, 64)).toString())) {
    throw new Error("Invalid executable shebang");
  }
  const observed: unknown = JSON.parse(Buffer.from(contents).toString("utf8"));
  if (JSON.stringify(observed) !== JSON.stringify(manifest(bundle))) {
    throw new Error("Payload manifest does not match the executable");
  }
}

export function localDirectory(path: string): void {
  try {
    mkdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error("Build path is not a normal directory");
}

export function regularFile(path: string, mode: number): boolean {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== mode) {
    throw new Error("Unexpected build file type or mode");
  }
  return true;
}

export function verifyDist(directory: string, shebang = nodeShebang) {
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid distribution directory");
  const names = readdirSync(directory);
  if (names.length !== allowedFiles.length || names.some((name) => !allowedFiles.includes(name))) {
    throw new Error("Unexpected distribution file list");
  }
  const bin = join(directory, executable);
  const index = join(directory, manifestName);
  if (!regularFile(bin, executableMode) || !regularFile(index, jsonMode)) {
    throw new Error("Missing distribution files");
  }
  const bundle = readFileSync(bin);
  const contents = readFileSync(index);
  verifyPayload(bundle, contents, shebang);
  return { bundle, contents };
}

export function assertDependencyFree(metadata: object) {
  const dependencyGroups = ["dependencies", "optionalDependencies", "peerDependencies",
    "bundledDependencies", "bundleDependencies", "workspaces", "overrides", "resolutions", "catalog", "catalogs"];
  const fields = metadata as Record<string, unknown>;
  for (const group of dependencyGroups) {
    if (!Object.hasOwn(fields, group)) continue;
    const value = fields[group];
    if (!value || typeof value !== "object" || Object.keys(value).length !== 0) {
      throw new Error(`Expected a dependency-free package, found ${group}`);
    }
  }
}

function build() {
  assertDependencyFree(packageInfo);
  localDirectory("dist");
  if (readdirSync("dist").length !== 0) {
    // The earlier development build produced a single executable without a manifest.
    const names = readdirSync("dist");
    if (names.length === 1 && names[0] === executable) {
      const stat = lstatSync(join("dist", executable));
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unexpected development build file");
    } else {
      verifyDist("dist", earlierShebang);
    }
  }
  localDirectory("work");
  const staging = mkdtempSync(join("work", ".bundle-"));
  try {
    const path = join(staging, executable);
    const result = Bun.spawnSync([process.execPath, "build", "./src/cli/main.ts", "--target", "node", "--outfile", path], {
      stdout: "inherit", stderr: "inherit",
    });
    if (result.exitCode !== 0) throw new Error("CLI bundle build failed");
    chmodSync(path, executableMode);
    const bundled = readFileSync(path);
    if ([process.cwd(), homedir()].some(directory => directory !== "/" && bundled.includes(directory))) {
      throw new Error("Bundle contains a local working or home path");
    }
    // The bundled TOML parser has to be distributed with its license, which its source files carry.
    if (!bundled.includes("SPDX-License-Identifier: BSD-3-Clause")) throw new Error("Bundle lacks a third-party license");
    const contents = JSON.stringify(manifest(bundled), null, 2) + "\n";
    const index = join(staging, manifestName);
    writeFileSync(index, contents, { mode: jsonMode, flag: "wx" });
    chmodSync(index, jsonMode);
    verifyDist(staging);
    renameSync(path, join("dist", executable));
    renameSync(index, join("dist", manifestName));
  } finally {
    rmSync(staging, { recursive: true });
  }
  verifyDist("dist");
}

if (import.meta.main) build();
