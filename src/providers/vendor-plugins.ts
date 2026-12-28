import { isAbsolute } from "node:path";
import { isEvidenceVersion } from "../domain/model";
import type { Evidence, Observation, PluginProvider } from "../domain/model";
import { object } from "./plugin-files";

export const vendorPluginLimit = 256;
export const vendorPluginProviders = ["codex", "claude-code"] as const;
export const pluginComponent = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?![\s\S])/;
export const pluginIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}@[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?![\s\S])/;

type VendorEvidence = NonNullable<NonNullable<Observation["pluginEvidence"]>["vendor"]>;
type VendorList = NonNullable<Evidence["vendorPlugins"]>;

function identifier(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function pluginScope(value: unknown): Observation["scope"] {
  switch (value) {
    case "user":
    case "project":
    case "local":
    case "managed":
      return value;
    default:
      return "unknown";
  }
}

function providerPluginList(provider: PluginProvider, payload: unknown): unknown[] | null {
  const installed = provider === "codex" ? object(payload)?.installed : payload;
  return Array.isArray(installed) ? installed : null;
}

function providerPluginEntry(provider: PluginProvider, value: unknown) {
  const entry = object(value);
  if (!entry) return null;
  const codex = provider === "codex";
  const pluginId = identifier(codex ? entry.pluginId : entry.id);
  if (pluginId === null) return null;
  return {
    pluginId,
    rawScope: entry.scope,
    scope: pluginScope(entry.scope),
    market: codex ? identifier(entry.marketplaceName) ?? "" : "",
    rawMarket: codex ? entry.marketplaceName : undefined,
    hasProjectPath: Object.hasOwn(entry, "projectPath"),
    projectPath: identifier(entry.projectPath),
    enabled: flag(entry.enabled),
    rawEnabled: entry.enabled,
    rawInstalled: entry.installed,
    rawVersion: entry.version,
    syncedOnly: entry.syncedOnly === true,
    reportedIssues: !codex && (Array.isArray(entry.errors) && entry.errors.length > 0
      || Array.isArray(entry.warnings) && entry.warnings.length > 0),
  };
}

export function parseVendorEvidence(value: unknown): VendorList | null {
  const hosts = object(value);
  if (!hosts || Object.keys(hosts).length === 0 ||
      Object.keys(hosts).some((key) => key !== "codex" && key !== "claude-code")) return null;

  const supplied: VendorList = {};
  if (Object.hasOwn(hosts, "codex")) {
    const installed = providerPluginList("codex", hosts.codex);
    if (!installed || installed.length > vendorPluginLimit) return null;
    supplied.codex = { installed };
  }
  if (Object.hasOwn(hosts, "claude-code")) {
    const rows = providerPluginList("claude-code", hosts["claude-code"]);
    if (!rows || rows.length > vendorPluginLimit) return null;
    supplied["claude-code"] = rows;
  }
  return supplied;
}

export interface VendorPluginClaim {
  key: string;
  scope: Observation["scope"];
  evidence: VendorEvidence;
}

export function vendorPluginClaims(provider: PluginProvider, input: unknown, project: string) {
  const entries = providerPluginList(provider, input) ?? [];
  const reasons = new Set<string>();
  const claims = new Map<string, VendorPluginClaim>();
  const seen = new Set<string>();
  const scopedKeys = new Set<string>();
  if (entries.length > vendorPluginLimit) reasons.add("VENDOR_PLUGIN_LIMIT");

  for (const raw of entries.slice(0, vendorPluginLimit)) {
    const entry = providerPluginEntry(provider, raw);
    if (!entry) {
      reasons.add("VENDOR_PLUGIN_PARTIAL");
      continue;
    }
    if (entry.rawScope === "session" || entry.syncedOnly || entry.rawInstalled === false) continue;
    if (entry.rawInstalled !== undefined && typeof entry.rawInstalled !== "boolean") {
      reasons.add("VENDOR_PLUGIN_PARTIAL");
      continue;
    }
    const { rawScope, scope, hasProjectPath, projectPath } = entry;
    if (hasProjectPath) {
      if (projectPath === null || !isAbsolute(projectPath) || projectPath.includes("\0")) {
        reasons.add("VENDOR_PLUGIN_PROJECT_UNOBSERVED");
        continue;
      }
      if (projectPath !== project) continue;
    } else if (scope === "project" || scope === "local") {
      reasons.add("VENDOR_PLUGIN_PROJECT_UNOBSERVED");
      continue;
    }
    if (scope === "unknown" && rawScope !== undefined && rawScope !== "unknown") {
      reasons.add("VENDOR_PLUGIN_PARTIAL");
      continue;
    }

    const key = provider === "codex" && !entry.pluginId.includes("@") && pluginComponent.test(entry.market)
      ? `${entry.pluginId}@${entry.market}` : entry.pluginId;
    if (!pluginIdentifier.test(key) ||
      (entry.rawMarket !== undefined && (!pluginComponent.test(entry.market) || !key.endsWith(`@${entry.market}`)))) {
      reasons.add("VENDOR_PLUGIN_PARTIAL");
      continue;
    }
    if (key.endsWith("@synced")) continue;
    const builtin = key.endsWith("@builtin");
    if (builtin && provider !== "claude-code") {
      reasons.add("VENDOR_PLUGIN_PARTIAL");
      continue;
    }
    const version = isEvidenceVersion(entry.rawVersion) ? entry.rawVersion : null;
    if (entry.reportedIssues || (entry.rawEnabled !== undefined && entry.enabled === null) || (entry.rawVersion !== undefined && entry.rawVersion !== "unknown" && version === null)) {
      reasons.add("VENDOR_PLUGIN_PARTIAL");
    }

    if (scope !== "unknown") scopedKeys.add(key);
    const id = JSON.stringify([key, scope]);
    if (seen.has(id)) {
      claims.delete(id);
      reasons.add("VENDOR_PLUGIN_DUPLICATE");
      continue;
    }
    seen.add(id);
    claims.set(id, {
      key, scope,
      evidence: { version, builtin, enabled: entry.enabled, installed: true, ...(scope !== "unknown" ? { scope } : {}) },
    });
  }
  for (const [id, row] of claims) {
    if (row.scope === "unknown" && scopedKeys.has(row.key)) {
      claims.delete(id);
      reasons.add("VENDOR_PLUGIN_SCOPE_AMBIGUOUS");
    }
  }
  return { claims: [...claims.values()], reasons: [...reasons] };
}
