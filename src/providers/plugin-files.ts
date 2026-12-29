import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "smol-toml";
import { digest, identity, maxFingerprintDirectoryEntries, maxFingerprintEntries } from "../domain/model";
import type { IntegrityEntry, IntegrityStats, Observation } from "../domain/model";
import type { IntegrityCache } from "./integrity-cache";

const maxFile = 256 * 1024;
const maxFingerprintFile = 4 * 1024 * 1024;
const maxFingerprintBytes = 32 * 1024 * 1024;
const maxFingerprintDepth = 12;
export const maxDirectoryEntries = 256;
type Access = "missing" | "unavailable";

export class LocalReadError extends Error {
  constructor(readonly kind: "limit" | "unsafe" | "changed") {
    super(kind);
  }
}

export function failure(error: unknown): Access {
  return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable";
}

export function inside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

export function checkedPath(root: string, name: string): string {
  const canonicalRoot = realpathSync(root);
  const path = join(canonicalRoot, name);
  if (!inside(path, canonicalRoot)) throw new LocalReadError("unsafe");
  let current = canonicalRoot;
  for (const segment of relative(canonicalRoot, path).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (lstatSync(current).isSymbolicLink()) throw new LocalReadError("unsafe");
  }
  if (realpathSync(path) !== path) throw new LocalReadError("unsafe");
  return path;
}

export function pathExists(root: string, name: string): boolean {
  try {
    checkedPath(root, name);
    return true;
  } catch (error) {
    if (failure(error) === "missing") return false;
    throw error;
  }
}

type FileIdentity = Pick<ReturnType<typeof statFile>, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

function statFile(path: string) {
  return lstatSync(path, { bigint: true });
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function metadataIdentity(stat: FileIdentity): string {
  return identity(String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs));
}

function withReadableFile<T>(root: string, name: string, inspect: (fd: number, stat: FileIdentity) => T, limit = maxFile): T {
  const path = checkedPath(root, name);
  try {
    const initial = statFile(path);
    if (!initial.isFile() || initial.nlink !== 1n) throw new LocalReadError("unsafe");
    if (initial.size > BigInt(limit)) throw new LocalReadError("limit");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const same = (other: typeof initial) => other.isFile() && other.nlink === 1n && sameIdentity(initial, other);
      if (!same(fstatSync(fd, { bigint: true }))) throw new LocalReadError("changed");
      const result = inspect(fd, initial);
      if (!same(fstatSync(fd, { bigint: true })) || !same(statFile(checkedPath(root, name)))) {
        throw new LocalReadError("changed");
      }
      return result;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (failure(error) === "missing") throw new LocalReadError("changed");
    throw error;
  }
}

export function regularFileExists(root: string, name: string): boolean {
  try {
    return withReadableFile(root, name, () => true);
  } catch (error) {
    if (failure(error) === "missing") return false;
    throw error;
  }
}

function readBytes(fd: number, size: number): Uint8Array {
  const raw = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset < raw.length) {
    const count = readSync(fd, raw, offset, raw.length - offset, null);
    if (count === 0) break;
    offset += count;
  }
  if (offset !== size) throw new LocalReadError("changed");
  return raw.subarray(0, offset);
}

export function read(root: string, name: string, observed?: (stamp: string) => void, limit = maxFile): Uint8Array {
  const result = withReadableFile(root, name, (fd, stat) => ({
    bytes: readBytes(fd, Number(stat.size)), stamp: observed ? metadataIdentity(stat) : undefined,
  }), limit);
  if (result.stamp) observed?.(result.stamp);
  return result.bytes;
}

export function list(root: string, name: string, limit = maxDirectoryEntries) {
  const dir = opendirSync(checkedPath(root, name));
  const entries = [];
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (entries.length >= limit) throw new LocalReadError("limit");
      entries.push(entry);
    }
  } finally {
    dir.closeSync();
  }
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Whether a recorded absolute project path refers to the canonical project. */
export function sameProject(raw: unknown, project: string): boolean {
  if (typeof raw !== "string" || !isAbsolute(raw)) return false;
  try { return realpathSync(raw) === project; }
  catch { return resolve(raw) === project; }
}

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** Integers beyond the safe range must not make a whole settings file unreadable. */
export function parseToml(text: string): unknown {
  return parse(text, { integersAsBigInt: "asNeeded" });
}

export function metadata(root: string, name: string, toml = false, observed?: (stamp: string) => void) {
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(read(root, name, observed));
    const value: unknown = toml ? parseToml(raw) : JSON.parse(raw);
    const data = object(value);
    return data ? { data } : { error: "unavailable" as const };
  } catch (error) {
    return { error: failure(error) };
  }
}

export const pluginManifests = {
  codex: ".codex-plugin/plugin.json",
  root: "plugin.json",
  claude: ".claude-plugin/plugin.json",
} as const;
const componentDirs = ["skills", "commands", "agents", "hooks", "scripts"];
const componentName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ruleVersion = "plugin-content-v2";

export type ContentOptions = {
  cache?: IntegrityCache;
  /** Collects the relative path and digest of every fingerprinted file by plugin. */
  files?: Map<string, [path: string, digest: string][]>;
};

type FingerprintOptions = ContentOptions & {
  pluginId: string;
  /** Fingerprints these version folders together, within the same bounds as one. */
  folders?: readonly string[];
  requiredManifests?: readonly string[];
  manifestStamps?: ReadonlyMap<string, string>;
};

function integrityFailure(error: unknown, directory: boolean): string {
  if (!(error instanceof LocalReadError)) return "INTEGRITY_READ_FAILED";
  if (error.kind === "unsafe") return "INTEGRITY_LINK_UNSAFE";
  if (error.kind === "changed") return "INTEGRITY_FILE_CHANGED";
  return directory ? "INTEGRITY_DIRECTORY_LIMIT" : "INTEGRITY_FILE_LIMIT";
}

export function fingerprint(root: string, name: string, options: FingerprintOptions): Observation["content"] {
  const files: [string, string][] = [];
  const recorded: IntegrityEntry[] = [];
  const reasons = new Set<string>();
  const integrity: IntegrityStats = { inspected: 0, hashed: 0, reused: 0, excluded: 0, reasons: [],
    manifestReads: options.manifestStamps?.size ?? 0 };
  let bytes = 0;
  let exhausted = false;
  let incomplete = false;

  function exclude(reason: string) {
    integrity.excluded++;
    reasons.add(reason);
    incomplete = true;
  }

  function inspect() {
    if (integrity.inspected < maxFingerprintEntries && bytes <= maxFingerprintBytes) {
      integrity.inspected++;
      return true;
    }
    if (!exhausted) exclude("INTEGRITY_SCAN_LIMIT");
    exhausted = true;
    return false;
  }

  function add(file: string, required: boolean) {
    if (!inspect()) return;
    const manifestStamp = options.manifestStamps?.get(file);
    try {
      // A hit still opens and revalidates the file; it skips reading its contents.
      const result = withReadableFile(root, join(name, file), (fd, stat) => {
        bytes += Number(stat.size);
        const canCache = options.cache && (options.cache.reuse.size > 0 || options.cache.index !== undefined);
        const key = canCache ? identity(ruleVersion, options.pluginId, digest(file)) : undefined;
        const metadata = manifestStamp !== undefined || key ? metadataIdentity(stat) : undefined;
        if (manifestStamp !== undefined && manifestStamp !== metadata) throw new LocalReadError("changed");
        const previous = key ? options.cache?.reuse.get(key) : undefined;
        if (previous && previous.metadata === metadata) {
          return { digest: previous.digest, entry: previous, reused: true };
        }
        const fileDigest = digest(readBytes(fd, Number(stat.size)));
        const entry = key && metadata ? { key, metadata, digest: fileDigest } : undefined;
        return { digest: fileDigest, entry, reused: false };
      }, maxFingerprintFile);
      files.push([file, result.digest]);
      if (options.cache?.index && result.entry) recorded.push(result.entry);
      if (result.reused) integrity.reused++;
      else integrity.hashed++;
    } catch (error) {
      if (failure(error) === "missing") {
        if (required || manifestStamp !== undefined) exclude("INTEGRITY_FILE_CHANGED");
      } else {
        exclude(integrityFailure(error, false));
      }
    }
  }

  function visit(folder: string, dir: string, depth: number) {
    if (!inspect()) return;
    if (depth > maxFingerprintDepth) {
      exclude("INTEGRITY_DEPTH_LIMIT");
      return;
    }
    const path = join(name, dir);
    let listed = false;
    try {
      const before = statFile(checkedPath(root, path));
      listed = true;
      for (const entry of list(root, path, maxFingerprintDirectoryEntries)) {
        if (exhausted) break;
        if (!componentName.test(entry.name) ||
            /(?:^|[._-])(?:auth|credentials?|secrets?|tokens?|keys?|env)(?:[._-]|$)/i.test(entry.name)) {
          integrity.excluded++;
          continue;
        }
        const rel = join(dir, entry.name);
        if (entry.isSymbolicLink()) exclude("INTEGRITY_LINK_UNSAFE");
        else if (entry.isDirectory()) visit(folder, rel, depth + 1);
        else if (rel === join(folder, "hooks/hooks.json") || /\.(?:md|sh|js|mjs|cjs|ts|py)$/i.test(entry.name)) add(rel, true);
        else integrity.excluded++;
      }
      const after = statFile(checkedPath(root, path));
      if (!sameIdentity(before, after)) exclude("INTEGRITY_FILE_CHANGED");
    } catch (error) {
      if (failure(error) === "missing") {
        if (listed || depth > 0) exclude("INTEGRITY_FILE_CHANGED");
      } else {
        exclude(integrityFailure(error, true));
      }
    }
  }

  for (const folder of options.folders ?? [""]) {
    const collected = files.length;
    for (const file of Object.values(pluginManifests)) add(join(folder, file), options.requiredManifests?.includes(file) ?? false);
    for (const dir of componentDirs) visit(folder, join(folder, dir), 0);
    // Another version must not hide one without readable files.
    if (files.length === collected) {
      reasons.add("INTEGRITY_NO_ELIGIBLE_FILES");
      incomplete = true;
    }
  }
  integrity.reasons = [...reasons].sort();
  if (incomplete) return { digest: null, coverage: "unknown", integrity };

  options.cache?.record(recorded);
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  options.files?.set(options.pluginId, files);
  return {
    digest: digest(JSON.stringify([ruleVersion, files])),
    coverage: "partial",
    fileSetDigest: digest(JSON.stringify(files.map(([file]) => file))),
    ruleVersion,
    integrity,
  };
}
