import { closeSync, constants, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

export interface StateOptions {
  home?: string;
  stateHome?: string;
  project?: string;
}

export class StorageError extends Error {
  constructor(readonly code: "CONFLICT" | "INVALID" | "NOT_FOUND", message: string) {
    super(message);
  }
}

export const sha256 = /^[a-f0-9]{64}$/;
export const maxStateBytes = 2 * 1024 * 1024;

function code(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function directory(path: string, create: boolean, privateFrom?: string) {
  const root = parse(path).root;
  let current = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      lstatSync(current);
    } catch (error) {
      if (code(error) !== "ENOENT") throw error;
      if (!create) return;
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError) {
        if (code(mkdirError) !== "EEXIST") throw mkdirError;
      }
    }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || (privateFrom && inside(privateFrom, current)
        && ((stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid?.()))) {
      throw new StorageError("CONFLICT", "UNSAFE_STATE_DIRECTORY");
    }
  }
}

function folded(path: string) {
  return path.normalize("NFD").toLowerCase();
}

function anchors(path: string) {
  const result = new Map<string, string[]>();
  for (let current = path; ; current = dirname(current)) {
    try {
      const stat = statSync(current, { bigint: true, throwIfNoEntry: false });
      if (stat?.isDirectory()) {
        const inode = `${stat.dev}:${stat.ino}`;
        const tail = folded(relative(current, path));
        const existing = result.get(inode);
        if (existing) existing.push(tail);
        else result.set(inode, [tail]);
      }
    } catch (error) {
      if (!["EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes(code(error) ?? "")) throw error;
    }
    if (current === dirname(current)) return result;
  }
}

function protectedTarget(path: string): string {
  let current = parse(path).root;
  let pending = relative(current, path).split(sep);
  let redirects = 0;

  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    let target: string;
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        current = next;
        continue;
      }
      target = readlinkSync(next);
    } catch (error) {
      const status = code(error);
      if (status === "ENOENT") {
        // A later ".." may reach another existing link after this missing component.
        current = next;
        continue;
      }
      if (!["EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes(status ?? "")) throw error;
      return join(next, ...pending);
    }
    if (++redirects > 40) return path;
    if (isAbsolute(target)) current = parse(target).root;
    pending = [...target.split(sep), ...pending];
  }

  return current;
}

function tailsIntersect(a: string, b: string) {
  return a === b || a === "" || b === "" || a.startsWith(b + sep) || b.startsWith(a + sep);
}

function overlapsPersonal(root: string, personalPaths: string[]) {
  const statePaths = [...new Set([root, protectedTarget(root)])];
  const protectedPaths = [...new Set(personalPaths.flatMap((path) => [path, protectedTarget(path)]))];
  if (statePaths.some((path) => protectedPaths.some((personal) =>
    inside(folded(personal), folded(path)) || inside(folded(path), folded(personal))))) return true;

  // A volume alias can share a directory even when the absolute path strings differ.
  // Retain all unresolved tails when multiple anchors refer to the same inode.
  const candidates = statePaths.map(anchors);
  return protectedPaths.some((path) => [...anchors(path)].some(([inode, protectedTails]) =>
    candidates.some((candidate) => candidate.get(inode)?.some((candidateTail) => protectedTails.some((protectedTail) =>
      tailsIntersect(candidateTail, protectedTail))))));
}

function stateRoot(options: StateOptions) {
  const home = realpathSync(options.home ?? homedir());
  const base = (options.stateHome ?? process.env.XDG_STATE_HOME) || join(home, ".local", "state");
  if (!isAbsolute(base) || base.includes("\0")) throw new StorageError("INVALID", "INVALID_STATE_HOME");
  const root = resolve(base, "agentenv-check");
  const personalPaths = [
    join(home, ".local/share/harnessctl"), join(home, ".local/state/harnessctl"),
    join(home, ".config/harnessctl"), join(home, ".codex"), join(home, ".claude"), join(home, ".agents"),
    join(home, ".gemini"), join(home, ".hermes"), join(home, ".claude.json"),
  ];
  if (options.project !== undefined) {
    const project = realpathSync(options.project);
    personalPaths.push(...[".agents", ".codex", ".claude"].map(name => join(project, name)));
    // Claude Code also reads .mcp.json from every parent directory.
    for (let current = project; ; current = dirname(current)) {
      personalPaths.push(join(current, ".mcp.json"));
      if (current === dirname(current)) break;
    }
  }
  if (overlapsPersonal(root, personalPaths)) throw new StorageError("CONFLICT", "STATE_HOME_OVERLAP");
  return root;
}

export function projectDir(projectId: string, create: boolean, options: StateOptions = {}): string {
  if (!sha256.test(projectId)) throw new StorageError("INVALID", "INVALID_PROJECT_ID");
  const root = stateRoot(options);
  const project = join(root, "projects", projectId);
  directory(project, create, root);
  return project;
}

function privateFile(path: string, options: StateOptions) {
  const root = stateRoot(options);
  const parts = relative(root, path).split(sep);
  if (path !== resolve(path) || !inside(root, path) || parts[0] !== "projects"
      || !sha256.test(parts[1] ?? "") || parts.length < 3 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.json$/.test(basename(path))) {
    throw new StorageError("INVALID", "INVALID_STATE_FILE");
  }
  directory(dirname(path), false, root);
}

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function createJson(path: string, data: unknown, options: StateOptions = {}): void {
  privateFile(path, options);
  const raw = Buffer.from(JSON.stringify(data));
  if (raw.length > maxStateBytes) throw new StorageError("INVALID", "STATE_FILE_LIMIT");
  const parent = dirname(path);
  const temp = join(parent, ".tmp-" + randomUUID());
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, raw);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Linking the complete file publishes it atomically without replacing an existing label.
    linkSync(temp, path);
  } catch (error) {
    if (code(error) === "EEXIST") throw new StorageError("CONFLICT", "STATE_FILE_EXISTS");
    throw error;
  } finally {
    unlinkSync(temp);
  }
  syncDirectory(parent);
}

function linkedOnlyByPublication(path: string, pre: ReturnType<typeof fstatSync>) {
  if (pre.nlink === 1) return true;
  if (pre.nlink !== 2) return false;
  const parent = dirname(path);
  return readdirSync(parent).some((name) => {
    if (!/^\.tmp-[\da-f-]{36}$/.test(name)) return false;
    try {
      const staged = lstatSync(join(parent, name));
      return staged.isFile() && staged.dev === pre.dev && staged.ino === pre.ino;
    } catch (error) {
      if (code(error) === "ENOENT") return false;
      throw error;
    }
  });
}

export function readText(path: string, options: StateOptions = {}): string {
  privateFile(path, options);
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const pre = fstatSync(fd);
      if (!pre.isFile() || pre.uid !== process.getuid?.() || (pre.mode & 0o777) !== 0o600 || pre.size > maxStateBytes || !linkedOnlyByPublication(path, pre)) {
        throw new StorageError("INVALID", "UNSAFE_STATE_FILE");
      }
      const buffer = Buffer.alloc(pre.size + 1);
      let total = 0;
      while (total < buffer.length) {
        const count = readSync(fd, buffer, total, buffer.length - total, null);
        if (count === 0) break;
        total += count;
      }
      const post = fstatSync(fd);
      const current = lstatSync(path);
      if (total !== pre.size || [post, current].some((stat) =>
        stat.size !== pre.size || stat.mtimeMs !== pre.mtimeMs || stat.ctimeMs !== pre.ctimeMs
        || stat.ino !== pre.ino || stat.dev !== pre.dev || stat.nlink !== pre.nlink)) {
        throw new StorageError("CONFLICT", "STATE_FILE_CHANGED");
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (code(error) === "ENOENT") throw new StorageError("NOT_FOUND", "STATE_FILE_MISSING");
    if (code(error) === "ELOOP") throw new StorageError("CONFLICT", "UNSAFE_STATE_FILE");
    throw new StorageError("INVALID", "STATE_FILE_UNREADABLE");
  }
}

export function readJson(path: string, options: StateOptions = {}): unknown {
  const raw = readText(path, options);
  try { return JSON.parse(raw) as unknown; }
  catch { throw new StorageError("INVALID", "INVALID_STATE_JSON"); }
}
