import { maxIntegrityBytes, maxIntegrityEntries } from "../domain/model";
import type { IntegrityEntry } from "../domain/model";

export function createIntegrityCache(store: boolean, previous: IntegrityEntry[] | null | undefined) {
  const reuse = new Map(previous?.map((entry) => [entry.key, entry]));
  const index = store ? new Map<string, IntegrityEntry>() : undefined;
  const reasons = new Set<string>();
  if (previous === null) reasons.add("INTEGRITY_INDEX_UNAVAILABLE");
  let bytes = 2;

  return {
    reuse,
    index,
    reasons,
    record(entries: readonly IntegrityEntry[]) {
      if (!index) return;
      for (const entry of entries) {
        if (index.has(entry.key)) continue;
        const size = JSON.stringify(entry).length + (index.size ? 1 : 0);
        if (index.size >= maxIntegrityEntries || bytes + size > maxIntegrityBytes) {
          reasons.add("INTEGRITY_INDEX_LIMIT");
          break;
        }
        index.set(entry.key, entry);
        bytes += size;
      }
    },
  };
}

export type IntegrityCache = ReturnType<typeof createIntegrityCache>;
