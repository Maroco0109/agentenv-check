import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDependencyFree, earlierShebang, executable, manifest, manifestName, verifyDist, verifyPayload } from "../../scripts/build";
import { verifyArchive } from "../../scripts/verify-package";

const testBundle = Buffer.from("#!/usr/bin/env node\nconsole.log('preview');\n");
const testManifest = Buffer.from(JSON.stringify(manifest(testBundle)));

function fixture(run: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "agentenv-package-"));
  try {
    const payload = join(directory, executable);
    const index = join(directory, manifestName);
    writeFileSync(payload, testBundle);
    writeFileSync(index, testManifest);
    chmodSync(payload, 0o755);
    chmodSync(index, 0o644);
    run(directory);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

function pack(directory: string, archive: string, names: string[]) {
  const { exitCode } = Bun.spawnSync([
    "/usr/bin/tar", "--format", "ustar", "--uid", "0", "--gid", "0",
    "--uname", "root", "--gname", "root", "-czf", archive, "-C", directory, ...names,
  ], { env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" } });
  expect(exitCode).toBe(0);
}

test("T12 the published package installs nothing else, while bundled development packages are allowed", () => {
  expect(() => assertDependencyFree({ dependencies: {}, peerDependencies: {}, bundleDependencies: [] })).not.toThrow();
  expect(() => assertDependencyFree({ devDependencies: { demo: "1.0.0" } })).not.toThrow();
  for (const group of ["dependencies", "optionalDependencies", "peerDependencies", "overrides"]) {
    expect(() => assertDependencyFree({ [group]: { demo: "1.0.0" } })).toThrow(group);
  }
  expect(() => assertDependencyFree({ bundledDependencies: ["demo"] })).toThrow("bundledDependencies");
});

test("T12–15 manifest binds executable bytes, size, mode and version", () => {
  expect(() => verifyPayload(testBundle, testManifest)).not.toThrow();
  expect(() => verifyPayload(Buffer.concat([testBundle, Buffer.from(" ")]), testManifest)).toThrow();
  expect(() => verifyPayload(testBundle, Buffer.from(testManifest.toString().replace('"mode":493', '"mode":420')))).toThrow();
});

test("T12 an earlier Bun build can be replaced but is not a valid new build", () => {
  const bundle = Buffer.from("#!/usr/bin/env bun\nconsole.log('preview');\n");
  const contents = Buffer.from(JSON.stringify(manifest(bundle)));
  expect(() => verifyPayload(bundle, contents)).toThrow("shebang");
  expect(() => verifyPayload(bundle, contents, earlierShebang)).not.toThrow();
  expect(() => verifyPayload(Buffer.concat([bundle, Buffer.from(" ")]), contents, earlierShebang)).toThrow("manifest");
});

test("T13 dist verification rejects extra files and non-executable payloads", () => fixture(directory => {
  expect(verifyDist(directory).bundle.equals(testBundle)).toBe(true);
  const payload = join(directory, executable);
  chmodSync(payload, 0o644);
  expect(() => verifyDist(directory)).toThrow();
  chmodSync(payload, 0o755);
  writeFileSync(join(directory, "extra.txt"), "synthetic");
  expect(() => verifyDist(directory)).toThrow();
}));

test("T13 strict archive rejects added members and executable mode changes", () => fixture(directory => {
  const archive = join(directory, "preview.tar.gz");
  pack(directory, archive, [executable, manifestName]);
  expect(() => verifyArchive(archive, "release", { bundle: testBundle, contents: testManifest })).not.toThrow();
  writeFileSync(join(directory, "extra.txt"), "synthetic");
  pack(directory, archive, [executable, manifestName, "extra.txt"]);
  expect(() => verifyArchive(archive, "release")).toThrow("Unexpected archive file list");
  chmodSync(join(directory, executable), 0o644);
  pack(directory, archive, [executable, manifestName]);
  expect(() => verifyArchive(archive, "release")).toThrow("Unexpected archive file type or permissions");
}));

test("T13 npm archive requires the exact source LICENSE", () => fixture(directory => {
  const archive = join(directory, "preview.tgz");
  const dist = join(directory, "package", "dist");
  mkdirSync(dist, { recursive: true });
  for (const name of [executable, manifestName]) {
    renameSync(join(directory, name), join(dist, name));
  }
  for (const name of ["README.md", "package.json", "LICENSE"]) {
    const target = join(directory, "package", name);
    writeFileSync(target, readFileSync(name));
    chmodSync(target, 0o644);
  }
  const members = [`package/dist/${executable}`, `package/dist/${manifestName}`, "package/package.json", "package/README.md"];
  const license = "package/LICENSE";

  pack(directory, archive, [...members, license]);
  expect(() => verifyArchive(archive, "npm", { bundle: testBundle, contents: testManifest })).not.toThrow();
  pack(directory, archive, members);
  expect(() => verifyArchive(archive, "npm")).toThrow("Unexpected archive file list");

  const licensePath = join(directory, license);
  writeFileSync(licensePath, Buffer.concat([readFileSync(licensePath), Buffer.from("\n")]));
  pack(directory, archive, [...members, license]);
  expect(() => verifyArchive(archive, "npm")).toThrow("Archive LICENSE differs from source");
}));
