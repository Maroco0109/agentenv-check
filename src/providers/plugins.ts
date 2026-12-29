import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { identity, isLocalPluginVersion } from "../domain/model";
import type { Evidence, Inventory, Observation } from "../domain/model";
import { failure, fingerprint, inside, list, LocalReadError, metadata, object, pluginManifests, sameProject } from "./plugin-files";
import type { ContentOptions } from "./plugin-files";
import { pluginComponent, pluginIdentifier, vendorPluginClaims, vendorPluginProviders } from "./vendor-plugins";

type PluginProvider = "codex" | "claude-code";
type Scan = Pick<Inventory, "observations" | "reasons" | "coverage" | "vendorProviders">;
type Scope = Observation["scope"];
type DisplayNames = Map<string, string>;

const revision = /^[\da-f]{40}$|^[\da-f]{64}$/i;
const claudeIndex = ".claude/plugins/installed_plugins.json";
const claudeCache = ".claude/plugins/cache";
const codexCache = ".codex/plugins/cache";

function theirVersion(raw: unknown) {
  return isLocalPluginVersion(raw) ? raw : null;
}

function newPlugin(provider: PluginProvider, key: string, scope: Scope): Observation {
  return {
    id: identity("plugin", provider, key, scope),
    logicalId: identity("plugin-logical", provider, key), provider, kind: "plugin", scope,
    version: null, source: key === "oh-my-claudecode@omc" ? "omc-marketplace" : "marketplace", revision: null,
    content: { digest: null, coverage: "unknown" },
    installed: null, enabled: null, loaded: null, verified: null, reasons: [],
  };
}

function configure(
  value: unknown, provider: PluginProvider, scan: Scan,
  parse: (setting: unknown) => boolean | null,
) {
  const result = new Map<string, boolean | null>();
  const settings = object(value);
  const prefix = provider === "codex" ? "CODEX_" : "CLAUDE_";
  if (value !== undefined && !settings) scan.reasons.push(prefix + "PLUGIN_SETTINGS_UNAVAILABLE");
  const keys = Object.keys(settings ?? {});
  if (keys.length > 256) scan.reasons.push(prefix + "PLUGIN_SETTINGS_LIMIT");
  for (const key of keys.sort().slice(0, 256)) {
    const entry = settings?.[key];
    if (!pluginIdentifier.test(key)) {
      scan.reasons.push(prefix + "UNSUPPORTED_PLUGIN_ID");
      continue;
    }
    const enabled = parse(entry);
    if (enabled === null) scan.reasons.push(provider === "codex" ? "CODEX_PLUGIN_CONFIG_UNKNOWN" : "CLAUDE_PLUGIN_CONFIG_UNKNOWN");
    result.set(key, enabled);
  }
  return result;
}

function readDeclarations(home: string, path: string, name: string, item: Observation, legacyCodex: boolean, content?: ContentOptions) {
  const evidence = item.pluginEvidence ??= {};
  const required: string[] = [];
  const manifestStamps = new Map<string, string>();
  const declared = new Set<string>();
  let found = false;
  let unreadable = false;
  for (const source of ["codex", "root", "claude"] as const) {
    const filename = pluginManifests[source];
    const manifest = metadata(home, join(path, filename), false, (stamp) => manifestStamps.set(filename, stamp));
    if (manifest.error === "missing") continue;
    found = true;
    if (!manifest.data) {
      item.reasons.push("PLUGIN_MANIFEST_INVALID");
      unreadable = true;
      continue;
    }
    const hasName = Object.hasOwn(manifest.data, "name");
    if (!hasName && !(legacyCodex && source === "codex")) {
      item.reasons.push("PLUGIN_MANIFEST_NAME_UNOBSERVED");
      continue;
    }
    if (hasName && manifest.data.name !== name) {
      item.reasons.push("PLUGIN_MANIFEST_NAME_MISMATCH");
      continue;
    }
    required.push(filename);
    const version = theirVersion(manifest.data.version);
    if (version && version !== "unknown") {
      evidence[source] = version;
      declared.add(version);
    } else {
      item.reasons.push(Object.hasOwn(manifest.data, "version")
        ? "PLUGIN_MANIFEST_VERSION_INVALID" : "PLUGIN_MANIFEST_VERSION_UNOBSERVED");
    }
  }
  if (!found) item.reasons.push("PLUGIN_MANIFEST_MISSING");
  if (declared.size === 1) item.version = [...declared][0]!;
  if (declared.size > 1) {
    item.version = null;
    item.reasons.push("PLUGIN_MANIFEST_VERSION_CONFLICT");
  }
  item.content = fingerprint(home, path, { ...content, pluginId: item.id, manifestStamps, requiredManifests: required });
  if (Object.keys(evidence).length === 0) delete item.pluginEvidence;
  return unreadable;
}

/** Version folders of a cached plugin, and links that could be another version. */
function cachedVersions(home: string, folder: string) {
  const listed = list(home, folder).filter((entry) => !entry.name.startsWith("."));
  const folders = listed.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const parent = realpathSync(join(home, folder));
  // A link can be the version in use, so it counts as another version unless it leads to a folder beside it.
  const links = listed.filter((entry) => {
    if (!entry.isSymbolicLink()) return false;
    try {
      const target = realpathSync(join(parent, entry.name));
      return !folders.some((name) => target === join(parent, name));
    } catch {
      return true;
    }
  }).map((entry) => entry.name);
  return { folders, links };
}

function codexCached(home: string, key: string, item: Observation, scan: Scan, content?: ContentOptions) {
  const [name, marketplace] = key.split("@");
  const folder = join(codexCache, marketplace!, name!);
  try {
    const { folders, links } = cachedVersions(home, folder);
    if (folders.length + links.length > 1) {
      item.reasons.push("MULTIPLE_CACHED_VERSIONS");
      if (links.length || !folders.every((entry) => pluginComponent.test(entry))) return;
      const observed = fingerprint(home, folder, { ...content, pluginId: item.id, folders });
      const after = cachedVersions(home, folder);
      if (after.links.length || after.folders.join("/") !== folders.join("/")) throw new LocalReadError("changed");
      item.content = observed;
      item.pluginEvidence = { cached: folders.map((entry) => {
        const version = theirVersion(entry);
        return version !== null && version !== "unknown" ? version : identity("cached-version", key, entry);
      }).sort() };
      return;
    }
    const entry = folders[0];
    if (entry === undefined || !pluginComponent.test(entry)) return;
    const folderVersion = theirVersion(entry);
    if (folderVersion !== null && folderVersion !== "unknown") item.pluginEvidence = { folder: folderVersion };
    if (readDeclarations(home, join(folder, entry), name!, item, true, content)) scan.reasons.push("CODEX_CACHE_UNAVAILABLE");
    item.reasons.push("CACHE_CONTENT_ONLY");
  } catch (error) {
    if (failure(error) !== "missing") scan.reasons.push("CODEX_CACHE_UNAVAILABLE");
  }
}

function codex(home: string, project: string, scan: Scan, displayNames?: DisplayNames, content?: ContentOptions) {
  const user = metadata(home, ".codex/config.toml", true);
  const local = metadata(project, ".codex/config.toml", true);
  if (user.error === "unavailable") scan.reasons.push("CODEX_CONFIG_UNAVAILABLE");
  if (local.error === "unavailable") scan.reasons.push("CODEX_PROJECT_CONFIG_UNAVAILABLE");
  const trust = object(object(user.data?.projects)?.[project])?.trust_level;
  const toggle = (value: unknown) => {
    const enabled = object(value)?.enabled;
    return typeof enabled === "boolean" ? enabled : null;
  };
  const userSettings = configure(user.data?.plugins, "codex", scan, toggle);
  const projectSettings = configure(local.data?.plugins, "codex", scan, toggle);
  const collected = new Map<string, Map<Scope, boolean | null>>();
  for (const [scope, settings] of [["user", userSettings], ["project", projectSettings]] as const) {
    for (const [key, enabled] of settings) {
      const scopes = collected.get(key) ?? new Map<Scope, boolean | null>();
      scopes.set(scope, enabled);
      collected.set(key, scopes);
    }
  }
  if (collected.size > 256) scan.reasons.push("CODEX_PLUGIN_LIMIT");
  // Links are not followed, so a linked folder may hold plugins that the scan does not list.
  function cachedFolders(path: string): string[] {
    const listed = list(home, path);
    const entries = listed.filter(entry => pluginComponent.test(entry.name));
    if (listed.some(entry => (entry.isDirectory() || entry.isSymbolicLink())
      && !entry.name.startsWith(".") && !entries.includes(entry))) {
      scan.reasons.push("CODEX_CACHE_UNSUPPORTED_NAME");
    }
    if (entries.some(entry => entry.isSymbolicLink())) scan.reasons.push("CODEX_CACHE_UNAVAILABLE");
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  }
  let markets: string[] = [];
  try {
    markets = cachedFolders(codexCache);
  } catch (error) {
    if (failure(error) !== "missing") scan.reasons.push("CODEX_CACHE_UNAVAILABLE");
  }
  for (const market of markets) {
    try {
      for (const name of cachedFolders(join(codexCache, market))) {
        const key = name + "@" + market;
        if (!collected.has(key)) collected.set(key, new Map([["unknown", null]]));
        if (collected.size > 256) throw new Error("Plugin limit");
      }
    } catch {
      // The marketplace was just listed, so even a missing folder means the scan is incomplete.
      scan.reasons.push("CODEX_CACHE_UNAVAILABLE");
      if (collected.size > 256) break;
    }
  }
  for (const [key, scopes] of [...collected].slice(0, 256)) {
    for (const [scope, enabled] of scopes) {
      const item = newPlugin("codex", key, scope);
      if (scope === "project" && trust !== "trusted") {
        item.reasons.push("CODEX_PROJECT_TRUST_UNCONFIRMED");
      } else {
        item.enabled = enabled;
      }
      codexCached(home, key, item, scan, content);
      item.reasons.push("CODEX_INSTALL_STATE_UNCONFIRMED");
      displayNames?.set(item.id, key);
      scan.observations.push(item);
    }
  }
}

function claude(home: string, project: string, scan: Scan, displayNames?: DisplayNames, content?: ContentOptions) {
  const records = metadata(home, claudeIndex);
  if (records.error === "unavailable") scan.reasons.push("CLAUDE_PLUGIN_INDEX_UNAVAILABLE");
  const layerSources = [
    ["user", home, ".claude/settings.json"],
    ["project", project, ".claude/settings.json"],
    ["local", project, ".claude/settings.local.json"],
  ] as const;
  const toggles = new Map<Scope, Map<string, boolean | null>>();
  for (const [scope, root, path] of layerSources) {
    const settings = metadata(root, path);
    if (settings.error === "unavailable") scan.reasons.push("CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE");
    toggles.set(scope, configure(settings.data?.enabledPlugins, "claude-code", scan,
      (value) => typeof value === "boolean" ? value : null));
  }
  const plugins = object(records.data?.plugins);
  if (records.data && (!plugins || records.data.version !== 2)) {
    scan.reasons.push("CLAUDE_PLUGIN_INDEX_UNSUPPORTED");
  }
  const results = new Map<string, Observation>();
  const pluginKeys = Object.keys(plugins ?? {});
  if (pluginKeys.length > 256) scan.reasons.push("CLAUDE_PLUGIN_INDEX_LIMIT");
  if (plugins && records.data?.version === 2) {
    for (const key of pluginKeys.sort().slice(0, 256)) {
      if (key.endsWith("@synced") || key.endsWith("@builtin")) continue;
      const entries = plugins[key];
      if (!pluginIdentifier.test(key) || !Array.isArray(entries) || entries.length > 64) {
        scan.reasons.push("CLAUDE_PLUGIN_RECORD_INVALID");
        continue;
      }
      for (const entry of entries) {
        const data = object(entry);
        const scope = data?.scope;
        if (!data || (scope !== "local" && scope !== "project" && scope !== "user" && scope !== "managed")) {
          scan.reasons.push("CLAUDE_PLUGIN_RECORD_INVALID");
          continue;
        }
        if ((scope === "project" || scope === "local") && !sameProject(data.projectPath, project)) {
          if (typeof data.projectPath !== "string" || !isAbsolute(data.projectPath)) scan.reasons.push("CLAUDE_PLUGIN_PROJECT_UNKNOWN");
          continue;
        }
        const item = newPlugin("claude-code", key, scope);
        if (results.has(item.id)) {
          const previous = results.get(item.id)!;
          previous.version = null;
          delete previous.pluginEvidence;
          previous.revision = null;
          previous.content = { digest: null, coverage: "unknown" };
          if (!previous.reasons.includes("MULTIPLE_INSTALL_RECORDS")) previous.reasons.push("MULTIPLE_INSTALL_RECORDS");
          continue;
        }
        item.installed = true;
        const indexVersion = theirVersion(data.version);
        item.version = indexVersion === "unknown" ? null : indexVersion;
        if (item.version) item.pluginEvidence = { index: item.version };
        const sha = data.gitCommitSha;
        if (typeof sha === "string" && revision.test(sha)) item.revision = sha.toLowerCase();
        if (typeof data.installPath === "string" && isAbsolute(data.installPath) && inside(data.installPath, join(home, claudeCache))) {
          const [name, marketplace] = key.split("@");
          const payload = relative(home, data.installPath);
          if (inside(data.installPath, join(home, claudeCache, marketplace!, name!))) {
            if (readDeclarations(home, payload, name!, item, false, content)) scan.reasons.push("CLAUDE_PLUGIN_DECLARATION_UNAVAILABLE");
          } else {
            item.content = fingerprint(home, payload, { ...content, pluginId: item.id });
          }
        } else {
          item.reasons.push("INSTALL_PAYLOAD_UNAVAILABLE");
        }
        displayNames?.set(item.id, key);
        results.set(item.id, item);
      }
    }
  }
  for (const [scope, settings] of toggles) {
    for (const [key, enabled] of settings) {
      const blank = newPlugin("claude-code", key, scope);
      const item = results.get(blank.id) ?? blank;
      item.enabled = enabled;
      displayNames?.set(item.id, key);
      results.set(item.id, item);
    }
  }
  scan.observations.push(...results.values());
}

function mergeVendorPlugins(
  scan: Scan, supplied: NonNullable<Evidence["vendorPlugins"]>, project: string, displayNames?: DisplayNames,
) {
  scan.vendorProviders = vendorPluginProviders.filter((provider) => Object.hasOwn(supplied, provider));
  for (const provider of scan.vendorProviders) {
    const result = vendorPluginClaims(provider, supplied[provider], project);
    scan.reasons.push(...result.reasons);
    const local = scan.observations.filter((row) => row.provider === provider);
    for (const { key, scope, evidence } of result.claims) {
      const logicalId = identity("plugin-logical", provider, key);
      const matching = local.filter((row) => row.logicalId === logicalId && (scope === "unknown" || row.scope === scope));
      if (matching.length > 1) {
        scan.reasons.push("VENDOR_PLUGIN_SCOPE_AMBIGUOUS");
        continue;
      }
      const existing = matching[0];
      const item = existing ?? newPlugin(provider, key, scope);
      if (existing) {
        const local = { installed: item.installed, enabled: item.enabled };
        item.pluginEvidence = { ...item.pluginEvidence, local, vendor: evidence };
        item.reasons = item.reasons.filter((reason) => reason !== "CODEX_INSTALL_STATE_UNCONFIRMED");
        if (item.version && evidence.version && item.version !== evidence.version) {
          item.reasons.push("VENDOR_PLUGIN_VERSION_DIFFERS");
          scan.reasons.push("VENDOR_PLUGIN_VERSION_DIFFERS");
        }
        if (item.enabled !== null && evidence.enabled !== null && item.enabled !== evidence.enabled) {
          item.reasons.push("VENDOR_PLUGIN_ENABLEMENT_DIFFERS");
          scan.reasons.push("VENDOR_PLUGIN_ENABLEMENT_DIFFERS");
        }
      } else {
        item.version = evidence.version;
        item.source = evidence.builtin ? "vendor-builtin" : "vendor-list";
        item.pluginEvidence = { vendor: evidence };
        displayNames?.set(item.id, key);
        scan.observations.push(item);
      }
      item.installed = evidence.installed;
      if (!item.reasons.includes("CODEX_PROJECT_TRUST_UNCONFIRMED")) item.enabled ??= evidence.enabled;
    }
  }
}

export function discoverPlugins(
  home: string, project: string, displayNames?: DisplayNames, vendorPlugins?: Evidence["vendorPlugins"], content?: ContentOptions,
): Scan {
  const scan: Scan = { observations: [], reasons: [], coverage: "complete" };
  codex(home, project, scan, displayNames, content);
  claude(home, project, scan, displayNames, content);
  scan.coverage = scan.reasons.length || scan.observations.some((item) => item.installed === null) ? "partial" : "complete";
  if (vendorPlugins) mergeVendorPlugins(scan, vendorPlugins, project, displayNames);
  scan.observations.sort((a, b) => a.id.localeCompare(b.id));
  for (const item of scan.observations) {
    if (item.reasons.includes("PLUGIN_MANIFEST_VERSION_CONFLICT")) scan.reasons.push("PLUGIN_MANIFEST_VERSION_CONFLICT");
    if (item.version === null) item.reasons.push("VERSION_UNOBSERVED");
    if (item.enabled === null) item.reasons.push("ENABLEMENT_UNOBSERVED");
    if (item.content.digest === null) item.reasons.push("CONTENT_UNOBSERVED");
    item.reasons.push("NO_SESSION_EVIDENCE");
    item.reasons = [...new Set(item.reasons)].sort();
  }
  scan.reasons = [...new Set(scan.reasons)].sort();
  return scan;
}
