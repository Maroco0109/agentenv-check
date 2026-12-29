import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createJson, projectDir, readJson, sha256, StorageError } from "./files";
import type { StateOptions } from "./files";

/**
 * A random key for the fingerprints of skills, hooks, and MCP servers in one project. A plain hash of a short
 * secret in a definition could be guessed from shared output, so the key stays in local state and is never printed.
 * Returns null when the saved key cannot be used. It is not replaced, because that would hide the problem.
 */
export function contentKey(projectId: string, options: StateOptions = {}): string | null {
  const path = join(projectDir(projectId, true, options), "content-key.json");
  try {
    createJson(path, { schemaVersion: 1, key: randomBytes(32).toString("hex") }, options);
  } catch (error) {
    if (!(error instanceof StorageError) || error.message !== "STATE_FILE_EXISTS") throw error;
  }
  try {
    const raw = readJson(path, options) as { schemaVersion?: unknown; key?: unknown } | null;
    return raw?.schemaVersion === 1 && typeof raw.key === "string" && sha256.test(raw.key) ? raw.key : null;
  } catch (error) {
    if (error instanceof StorageError && error.code === "INVALID") return null;
    throw error;
  }
}
