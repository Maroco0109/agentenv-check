import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { digest, isEvidenceVersion, isSourceTag } from "../domain/model";
import { checkedPath, list, metadata, object, read } from "../providers/plugin-files";
import type { ProviderId } from "../domain/model";

const packageNames: Readonly<Partial<Record<ProviderId, string>>> = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
  omx: "oh-my-codex",
  omc: "oh-my-claude-sisyphus",
  gemini: "@google/gemini-cli",
};

const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

function boundedFile(path: string, max: number): Uint8Array | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > max) return null;
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    const after = fstatSync(fd);
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null;
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function manifestRoot(executable: string, packageName: string): string | null {
  const suffix = `${sep}node_modules${sep}${packageName.replaceAll("/", sep)}${sep}`;
  const index = executable.lastIndexOf(suffix);
  if (index < 0) return null;
  return executable.slice(0, index + suffix.length - 1);
}

function packageVersion(root: string, expectedName: string, command: string, executable: string): string | null {
  const bytes = boundedFile(join(root, "package.json"), 128 * 1024);
  if (bytes === null) return null;
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (manifest?.name !== expectedName || typeof manifest.version !== "string" || manifest.version.length > 128 || !semver.test(manifest.version)) return null;
  const bin = typeof manifest.bin === "string"
    ? (command === expectedName.split("/").at(-1) ? manifest.bin : null)
    : (manifest.bin && Object.hasOwn(manifest.bin, command) ? manifest.bin[command] : null);
  if (typeof bin !== "string" || isAbsolute(bin)) return null;
  const binPath = join(root, bin);
  const within = relative(root, binPath);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) return null;
  return realpathSync(binPath) === executable ? manifest.version : null;
}

function nativeClaudeVersion(home: string, executable: string): string | null {
  try {
    const versions = realpathSync(join(home, ".local/share/claude/versions"));
    const parts = relative(versions, executable).split(sep);
    if (parts.length === 1 && semver.test(parts[0])) return parts[0];
    if (parts.length !== 6 || parts[0] !== "bundles" ||
        parts.slice(2).join("/") !== "claude.app/Contents/MacOS/claude") return null;
    const separator = parts[1].indexOf("@");
    if (separator < 0) return null;
    const version = parts[1].slice(0, separator);
    if (!semver.test(version)) return null;
    return realpathSync(join(versions, version)) === executable ? version : null;
  } catch {
    return null;
  }
}

const hermesProject = ".hermes/hermes-agent";
const hermesCommand = `${hermesProject}/.hermes/bin/hermes`;
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?:\n)?(?![\s\S])/;

function looseRevision(home: string, path: string): string | null {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(read(home, path));
  return commitId.test(raw) ? raw.trimEnd() : null;
}

function hermesRevision(home: string): { sourceTag: string; revision: string } | undefined {
  const gitDir = `${hermesProject}/.git`;
  const tags = `${gitDir}/refs/tags`;
  try {
    const revision = looseRevision(home, `${gitDir}/HEAD`);
    if (revision === null) return undefined;
    let sourceTag: string | undefined;
    for (const entry of list(home, tags)) {
      if (!isSourceTag(entry.name) || entry.isDirectory()) continue;
      if (!entry.isFile()) return undefined;
      const tagged = looseRevision(home, join(tags, entry.name));
      if (tagged === null) return undefined;
      if (tagged !== revision) continue;
      if (sourceTag !== undefined) return undefined;
      sourceTag = entry.name;
    }
    if (sourceTag) return { sourceTag, revision };
  } catch {
    // Only a directly readable detached HEAD and unique matching loose tag are reported.
  }
}

function fixedHermesWrapper(executable: string, target: string): boolean {
  if (!isAbsolute(target)) return false;
  try {
    const raw = boundedFile(executable, 4096);
    if (!raw) return false;
    const wrapper = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    const unquoted = /^[a-zA-Z0-9_./-]+(?![\s\S])/.test(target);
    const quoted = !/["\\$`\p{C}]/u.test(target);
    const prefix = "#!/bin/sh\nexec ";
    const suffix = ' "$@"\n';
    return (unquoted && wrapper === prefix + target + suffix) ||
      (quoted && wrapper === prefix + '"' + target + '"' + suffix);
  } catch {
    return false;
  }
}

function hermesMetadata(home: string, executable: string) {
  try {
    const target = checkedPath(home, hermesCommand);
    const before = lstatSync(target, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return null;
    accessSync(target, constants.X_OK);
    if (executable !== target && !fixedHermesWrapper(executable, join(home, hermesCommand))) return null;
    const manifest = metadata(home, `${hermesProject}/pyproject.toml`, true);
    const project = object(manifest.data?.project);
    if (!project || project.name !== "hermes-agent" || !isEvidenceVersion(project.version)
      || (project.dynamic !== undefined && (!Array.isArray(project.dynamic) || project.dynamic.includes("version")))) {
      return null;
    }
    const after = lstatSync(checkedPath(home, hermesCommand), { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) return null;
    return { version: project.version, ...hermesRevision(home) };
  } catch {
    return null;
  }
}

interface RuntimeMetadata {
  version: string | null;
  source: string;
  fileDigest: string | null;
  unreadable: boolean;
  sourceTag?: string;
  revision?: string;
}

export function runtimeMetadata(provider: ProviderId, command: string, executable: string, home: string): RuntimeMetadata {
  const packageName = packageNames[provider];
  const root = packageName ? manifestRoot(executable, packageName) : null;
  let version: string | null = null;
  let source = "path";
  let unreadable = false;
  const hermes = provider === "hermes" ? hermesMetadata(home, executable) : null;
  if (hermes) {
    version = hermes.version;
    source = "hermes-project";
  } else if (root !== null && packageName !== undefined) {
    try {
      version = packageVersion(root, packageName, command, executable);
      if (version !== null) source = "npm-manifest";
    } catch {
      unreadable = true;
    }
  } else if (provider === "claude-code") {
    version = nativeClaudeVersion(home, executable);
    if (version !== null) source = "native-version-path";
  }
  let fileDigest: string | null = null;
  if (version !== null) {
    try {
      const binary = boundedFile(executable, 1024 * 1024);
      if (binary !== null) fileDigest = digest(binary);
    } catch {
      unreadable = true;
    }
  }
  return {
    version, source, fileDigest, unreadable,
    ...(hermes?.sourceTag ? { sourceTag: hermes.sourceTag, revision: hermes.revision } : {}),
  };
}
