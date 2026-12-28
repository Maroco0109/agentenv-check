import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { runtimeCandidates } from "../discovery/inventory";
import { digest, identity } from "../domain/model";
import type { Result } from "../domain/model";

const payload = "agentenv-check.js";
const manifest = "manifest.json";

interface Manifest {
  schemaVersion: 1;
  version: string;
  files: { path: string; size: number; mode: number; sha256: string }[];
}

function exactProperties(value: unknown, keys: string[]): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value!).length === keys.length
    && keys.every((key) => Object.hasOwn(value!, key));
}

function matchesManifest(value: unknown, version: string): value is Manifest {
  if (!exactProperties(value, ["schemaVersion", "version", "files"]) || value.schemaVersion !== 1
      || value.version !== version || !Array.isArray(value.files) || value.files.length !== 1) return false;
  const file: unknown = value.files[0];
  return exactProperties(file, ["path", "size", "mode", "sha256"])
    && file.path === payload && file.mode === 0o755
    && typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size >= 1
    && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256);
}

function readRegular(path: string, max: number, mode: number): Uint8Array {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size > max || (before.mode & 0o7777) !== mode) throw new Error("Invalid file");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(descriptor);
    if (before.size !== offset || after.size !== before.size || after.ctimeMs !== before.ctimeMs
        || after.mtimeMs !== before.mtimeMs) throw new Error("File changed while reading");
    return bytes.subarray(0, offset);
  } finally {
    closeSync(descriptor);
  }
}

function verifyPayload(file: string, version: string) {
  if (basename(file) !== payload) return { status: "unknown", reason: "RUNNING_BUILD_NOT_PACKAGED" } as const;
  try {
    const dir = dirname(file);
    const manifestFile = join(dir, manifest);
    if (lstatSync(dir).isSymbolicLink() || lstatSync(file).isSymbolicLink() || lstatSync(manifestFile).isSymbolicLink()) {
      return { status: "mismatch", reason: "PACKAGE_LINK_UNSUPPORTED" } as const;
    }
    const files = readdirSync(dir).sort();
    if (files.length !== 2 || files[0] !== payload || files[1] !== manifest) {
      return { status: "mismatch", reason: "PACKAGE_FILE_LIST_MISMATCH" } as const;
    }
    const contents: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readRegular(manifestFile, 16 * 1024, 0o644)));
    if (!matchesManifest(contents, version)) return { status: "mismatch", reason: "PACKAGE_MANIFEST_MISMATCH" } as const;
    const record = contents.files[0];
    const bytes = readRegular(file, 2 * 1024 * 1024, record.mode);
    if (bytes.length !== record.size || digest(bytes) !== record.sha256) {
      return { status: "mismatch", reason: "PACKAGE_PAYLOAD_MISMATCH" } as const;
    }
    return { status: "matches-local-manifest", reason: "LOCAL_MANIFEST_MATCH" } as const;
  } catch {
    return { status: "mismatch", reason: "PACKAGE_FILES_UNAVAILABLE_OR_INVALID" } as const;
  }
}

export function verifyInstallation(file: string, version: string, searchPath: string) {
  const integrity = verifyPayload(file, version);
  const checks = runtimeCandidates("agentenv-check", searchPath);
  const ids = checks.candidates.map((item) => identity("install-path", item.entryPath, item.executablePath));
  let pathStatus: "missing" | "multiple" | "points-to-running" | "points-elsewhere" | "unknown" = "missing";
  if (checks.candidates.length > 1) pathStatus = "multiple";
  else if (checks.reasons.length > 0) pathStatus = "unknown";
  else if (checks.candidates.length === 1) {
    try {
      pathStatus = checks.candidates[0].executablePath === realpathSync(file) ? "points-to-running" : "points-elsewhere";
    } catch {
      pathStatus = "unknown";
    }
  }
  const conflict = integrity.status === "mismatch" || pathStatus === "multiple" || pathStatus === "points-elsewhere";
  const result: Result = conflict ? "conflict" : "unknown";
  const provenance = { status: "unknown", reason: "PROVENANCE_NOT_VERIFIED" } as const;
  const data = { version, integrity, provenance, path: { status: pathStatus, candidateIds: ids }, runtime: "ready", integrations: "unverified" };
  const reasons = [integrity.reason, provenance.reason, ...checks.reasons];
  if (pathStatus !== "points-to-running") reasons.push("PATH_" + pathStatus.toUpperCase().replaceAll("-", "_"));
  return {
    result, reasons, data,
    lines: [
      "Installation inspection",
      `  Runtime: ready (${version})`,
      `  Files: ${integrity.status}`,
      `  PATH: ${pathStatus}`,
      "  Release provenance: unverified",
      "  Agent integration: unverified",
    ],
  };
}
