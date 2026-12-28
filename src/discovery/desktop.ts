import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isEvidenceVersion } from "../domain/model";
import type { DesktopApp } from "../domain/model";
import { checkedPath, pathExists, read } from "../providers/plugin-files";

const supportedApps = [
  {
    provider: "codex", name: "ChatGPT.app", bundleId: "com.openai.codex",
    executable: "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  },
  { provider: "claude-code", name: "Claude.app", bundleId: "com.anthropic.claudefordesktop" },
] as const;

type Location = DesktopApp["location"];
export type AppRoots = Partial<Record<Location, string>>;

function canReadSystemApps(home: string) {
  if (process.platform !== "darwin" || !isAbsolute(home)) return false;
  try {
    const accountHome = userInfo().homedir;
    return isAbsolute(accountHome) && realpathSync(accountHome) === realpathSync(home);
  } catch {
    return false;
  }
}

function parsePlist(bytes: Uint8Array) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let cursor = 0;
  let values = 0;
  const selected = new Map<string, string | null>();

  function whitespace() {
    while (cursor < text.length) {
      const spaces = /[ \t\r\n]*/y;
      spaces.lastIndex = cursor;
      spaces.exec(text);
      cursor = spaces.lastIndex;
      if (!text.startsWith("<!--", cursor)) return;
      const end = text.indexOf("--", cursor + 4);
      if (end < 0 || text[end + 2] !== ">") throw new Error("Unsupported plist");
      cursor = end + 3;
    }
  }

  function take(pattern: RegExp) {
    whitespace();
    pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (match) cursor = pattern.lastIndex;
    return match;
  }

  function required(pattern: RegExp) {
    const match = take(pattern);
    if (match === null) throw new Error("Unsupported plist");
    return match;
  }

  function value(depth: number): string | null {
    if (++values > 8192 || depth > 32) throw new Error("Unsupported plist");
    if (take(/<dict\s*>/y)) {
      while (!take(/<\/dict\s*>/y)) {
        const key = required(/<key\s*>([^<]*)<\/key\s*>/y)[1]!;
        const data = value(depth + 1);
        if (depth === 0 && (key === "CFBundleIdentifier" || key === "CFBundleShortVersionString")) {
          if (selected.has(key)) throw new Error("Unsupported plist");
          selected.set(key, data);
        }
      }
    } else if (take(/<array\s*>/y)) {
      while (!take(/<\/array\s*>/y)) value(depth + 1);
    } else if (take(/<(?:true|false|dict|array|string|data)\s*\/>/y)) {
      return null;
    } else {
      const [_, tag, data] = required(/<(string|data|date|real|integer)\s*>([^<]*)<\/\1\s*>/y);
      return tag === "string" ? data ?? null : null;
    }
    return null;
  }

  take(/<\?xml\s+version=(["'])1\.0\1(?:\s+encoding=(["'])UTF-8\2)?\s*\?>/iy);
  take(/<!DOCTYPE\s+plist\s+PUBLIC\s+(["'])-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN\1\s+(["'])http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd\2\s*>/y);
  required(/<plist(?:\s+version=(["'])1\.0\1)?\s*>/y);
  whitespace();
  if (!/^<dict(?:\s|\/?>)/.test(text.slice(cursor, cursor + 16))) throw new Error("Unsupported plist");
  value(0);
  required(/<\/plist\s*>/y);
  whitespace();
  if (cursor !== text.length) throw new Error("Unsupported plist");
  return { bundleId: selected.get("CFBundleIdentifier"), version: selected.get("CFBundleShortVersionString") };
}

function executablePath(root: string, name: string): string | undefined {
  try {
    const path = checkedPath(root, name);
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return undefined;
    accessSync(path, constants.X_OK);
    if (checkedPath(root, name) !== path) return undefined;
    const after = lstatSync(path, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) return undefined;
    return path;
  } catch {
    return undefined;
  }
}

export function discoverDesktopApps(home: string, roots: AppRoots = {}) {
  const settings = [{ location: "user", path: roots.user ?? join(home, "Applications") }] as {
    location: Location; path: string;
  }[];
  if (canReadSystemApps(home)) settings.unshift({ location: "system", path: roots.system ?? "/Applications" });

  const apps: { app: DesktopApp; executable?: string }[] = [];
  const reasons = new Set<string>();
  for (const { path, location } of settings) {
    if (!isAbsolute(path)) continue;
    const root = dirname(path);
    const base = basename(path);
    for (const spec of supportedApps) {
      const bundle = join(base, spec.name);
      try {
        if (!pathExists(root, bundle)) continue;
        if (!lstatSync(checkedPath(root, bundle)).isDirectory()) throw new Error("Unsafe bundle");
      } catch {
        reasons.add("DESKTOP_BUNDLE_UNSAFE");
        continue;
      }

      let raw: Uint8Array;
      try {
        raw = read(root, join(bundle, "Contents/Info.plist"));
      } catch {
        reasons.add("DESKTOP_PLIST_UNAVAILABLE");
        continue;
      }

      let plist: ReturnType<typeof parsePlist>;
      try {
        plist = parsePlist(raw);
      } catch {
        reasons.add("DESKTOP_PLIST_UNSUPPORTED");
        continue;
      }
      if (plist.bundleId !== spec.bundleId) {
        reasons.add("DESKTOP_BUNDLE_ID_MISMATCH");
        continue;
      }

      const app: DesktopApp = { provider: spec.provider, location, version: null, candidateIds: [], reasons: [] };
      if (isEvidenceVersion(plist.version)) app.version = plist.version;
      else app.reasons.push("DESKTOP_VERSION_UNOBSERVED");
      const executable = "executable" in spec ? executablePath(root, join(bundle, spec.executable)) : undefined;
      if ("executable" in spec && !executable) app.reasons.push("DESKTOP_EMBEDDED_CANDIDATE_UNAVAILABLE");
      for (const reason of app.reasons) reasons.add(reason);
      apps.push({ app, executable });
    }
  }
  return { apps, reasons: [...reasons].sort() };
}
