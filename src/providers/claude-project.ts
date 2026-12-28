import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { failure, LocalReadError, read } from "./plugin-files";

function readText(directory: string, name: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(read(directory, name)).trim();
  } catch (error) {
    if (failure(error) === "missing") return null;
    throw error;
  }
}

/** A moved or copied worktree no longer matches the path recorded by its repository. */
function registeredWorktree(gitDirectory: string, marker: string): boolean {
  const recorded = readText(gitDirectory, "gitdir");
  if (!recorded) throw new Error("Unrecognized Git metadata");
  try {
    return realpathSync(resolve(gitDirectory, recorded)) === marker;
  } catch (error) {
    if (failure(error) === "missing") return false;
    throw error;
  }
}

/**
 * The directory Claude Code uses as the key for local MCP servers: the enclosing Git root, or the main
 * repository for a registered linked worktree. A folder outside Git uses its own path. Throws when Git metadata is unreadable.
 */
export function claudeProjectKey(project: string): string {
  for (let directory = project; ; directory = dirname(directory)) {
    const path = join(directory, ".git");
    let marker;
    try {
      marker = lstatSync(path);
    } catch (error) {
      if (failure(error) !== "missing") throw error;
      if (directory === dirname(directory)) return project;
      continue;
    }
    if (marker.isSymbolicLink()) statSync(path);
    if (marker.isDirectory() || marker.isSymbolicLink()) return directory;
    if (!marker.isFile()) throw new LocalReadError("unsafe");
    const target = /^gitdir: (.+)$/.exec(readText(directory, ".git") ?? "")?.[1];
    if (!target) throw new Error("Unrecognized Git metadata");
    const gitDirectory = resolve(directory, target);
    // Only linked worktrees have a common directory. Submodules and separate Git directories keep their own root.
    const common = readText(gitDirectory, "commondir");
    if (common === null || !registeredWorktree(gitDirectory, path)) return directory;
    const shared = resolve(gitDirectory, common);
    return basename(shared) === ".git" ? dirname(shared) : shared;
  }
}
