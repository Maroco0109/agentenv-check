import type { Snapshot } from "./snapshots";
import { join } from "node:path";
import { createJson, maxStateBytes, projectDir, readJson, sha256, StorageError } from "./files";
import type { StateOptions } from "./files";

export type FileDigests = [path: string, digest: string][];

/** Names and plugin files behind the hashed identifiers of one snapshot. They stay in local state and never enter JSON output. */
export interface LocalDetails {
  names: Map<string, string>;
  files: Map<string, FileDigests>;
}

const maxName = 200;
const maxPath = 2048;
const fileDigest = /^[a-f0-9]{16}$/;

function pathFor(snapshot: Snapshot, create: boolean, options: StateOptions) {
  return join(projectDir(snapshot.inventory.projectId, create, options), `details-${snapshot.id}.json`);
}

/** Returns false when the record could not be written. The snapshot itself does not depend on it. */
export function saveDetails(snapshot: Snapshot, details: LocalDetails, options: StateOptions = {}): boolean {
  const ids = new Set(snapshot.inventory.observations.map(row => row.id));
  const names = Object.fromEntries([...details.names].filter(([id]) => ids.has(id)).map(([id, name]) => [id, name.slice(0, maxName)]));
  const files: Record<string, FileDigests> = {};
  let bytes = Buffer.byteLength(JSON.stringify({ schemaVersion: 1, snapshotId: snapshot.id, names, files }));
  const lists = [...details.files].filter(([id]) => ids.has(id))
    .map(([id, list]) => [id, list.map(([path, digest]) => [path, digest.slice(0, 16)])] as [string, FileDigests])
    .sort(([, a], [, b]) => a.length - b.length);
  for (const [id, list] of lists) {
    bytes += Buffer.byteLength(JSON.stringify([id, list]));
    if (bytes > maxStateBytes) break;
    files[id] = list;
  }
  try {
    createJson(pathFor(snapshot, true, options), { schemaVersion: 1, snapshotId: snapshot.id, names, files }, options);
    return true;
  } catch {
    return false;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => sha256.test(key));
}

/** Returns null when this snapshot has no usable record, for example because an earlier version saved it. */
export function readDetails(snapshot: Snapshot, options: StateOptions = {}): LocalDetails | null {
  let raw: { schemaVersion?: unknown; snapshotId?: unknown; names?: unknown; files?: unknown } | null;
  try {
    raw = readJson(pathFor(snapshot, false, options), options) as typeof raw;
  } catch (error) {
    if (error instanceof StorageError) return null;
    throw error;
  }
  if (raw?.schemaVersion !== 1 || raw.snapshotId !== snapshot.id || !record(raw.names) || !record(raw.files)) return null;
  const valid = Object.values(raw.names).every(name => typeof name === "string" && name.length <= maxName)
    && Object.values(raw.files).every(list => Array.isArray(list) && list.every(row => Array.isArray(row) && row.length === 2
      && typeof row[0] === "string" && row[0].length <= maxPath && typeof row[1] === "string" && fileDigest.test(row[1])));
  return valid ? {
    names: new Map(Object.entries(raw.names as Record<string, string>)),
    files: new Map(Object.entries(raw.files as Record<string, FileDigests>)),
  } : null;
}
