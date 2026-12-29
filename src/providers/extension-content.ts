import { createHmac } from "node:crypto";
import { digest } from "../domain/model";
import type { ExtensionContent } from "../domain/model";

// A fixed limit, so that the result does not depend on the stack size of the runtime.
const maxDepth = 100;

/** Key order does not change a definition. Values that JSON would drop or merge keep their type. */
function canonical(value: unknown, depth = 0): unknown {
  if (depth > maxDepth) throw new RangeError("definition depth");
  if (Array.isArray(value)) return ["array", ...value.map(item => canonical(item, depth + 1))];
  if (typeof value === "bigint" || typeof value === "number") return ["number", String(value)];
  if (value instanceof Date) return ["date", String(value.toJSON())];
  if (value !== null && typeof value === "object") {
    return ["object", ...Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item, depth + 1)])];
  }
  return value;
}

export function contentMethod(key: string): ExtensionContent {
  return { method: "extension-content-v1", keyId: digest(`extension-content-key:${key}`) };
}

/** The ID is part of the input, so equal definitions in two places cannot be linked by their fingerprints. */
export function contentDigest(key: string, id: string, content: unknown): string | null {
  try {
    return createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify([id, canonical(content)])).digest("hex");
  } catch {
    // A definition nested too deeply to encode has no fingerprint.
    return null;
  }
}
