import { basename, dirname, join } from "node:path";
import { contentGapReason, extensionMethods, extensionSourceDefinitions, identity, maxUnresolvedSkills } from "../domain/model";
import type { ExtensionKind, ExtensionScope, ExtensionSource, Observation } from "../domain/model";
import { claudeProjectKey } from "./claude-project";
import { contentDigest } from "./extension-content";
import { failure, list, LocalReadError, maxDirectoryEntries, object, parseToml, pathExists, read, regularFileExists, sameProject } from "./plugin-files";

const sources = {
  "agents-skills": ".agents/skills",
  "codex-skills": ".codex/skills",
  "claude-skills": ".claude/skills",
  "codex-hooks": ".codex/hooks.json",
  "codex-config": ".codex/config.toml",
  "claude-settings": ".claude/settings.json",
  "claude-settings-local": ".claude/settings.local.json",
  "claude-mcp": ".mcp.json",
  "claude-user-config": ".claude.json",
} as const satisfies Record<ExtensionSource["source"], string>;

type Source = ExtensionSource["source"];
type Gap = NonNullable<ExtensionSource["reason"]>;
type Document = { data?: Record<string, unknown>; gap?: Gap };
type Names = { names: string[]; definitions?: Map<string, unknown>; gap?: Gap; unresolved?: string[] };
const maxSkillDepth = 3;
// A skill folder also holds its own files, so the search below it has separate and larger limits per source.
const maxNestedDepth = 12;
const maxNestedEntries = 16384;
const maxNestedDirectoryEntries = 1024;
const maxNestedSkills = 64;
// Claude Code keeps per-project history next to its MCP servers, so this file outgrows other settings.
const maxUserConfig = 8 * 1024 * 1024;
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?![\s\S])/;
const eventName = /^[A-Z][a-zA-Z0-9]{0,127}(?![\s\S])/;

function readGap(error: unknown): Gap {
  if (error instanceof LocalReadError && error.kind === "limit") return "EXTENSION_SOURCE_LIMIT";
  if (error instanceof LocalReadError && error.kind === "unsafe") return "EXTENSION_SOURCE_UNSAFE";
  return "EXTENSION_SOURCE_UNAVAILABLE";
}

function readDocument(root: string, path: string, toml: boolean, limit?: number): Document {
  let bytes: Uint8Array;
  try {
    bytes = read(root, path, undefined, limit);
  } catch (error) {
    return failure(error) === "missing" ? {} : { gap: readGap(error) };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value: unknown = toml ? parseToml(text) : JSON.parse(text);
    const data = object(value);
    if (data) return { data };
  } catch {
    // Parse errors carry no document data.
  }
  return { gap: "EXTENSION_SOURCE_INVALID" };
}

function namesFrom(document: Document, kind: "hook" | "mcp", key: string): Names {
  if (document.gap) return { names: [], gap: document.gap };
  if (!document.data || !Object.hasOwn(document.data, key)) return { names: [] };
  const entries = object(document.data[key]);
  if (!entries) return { names: [], gap: "EXTENSION_SOURCE_INVALID" };
  const keys = Object.keys(entries).sort();
  if (keys.length > maxDirectoryEntries) return { names: [], gap: "EXTENSION_SOURCE_LIMIT" };
  const names: string[] = [];
  const definitions = new Map<string, unknown>();
  let gap: Gap | undefined;
  for (const name of keys) {
    const value = entries[name];
    if (kind === "hook") {
      if (!eventName.test(name) || !Array.isArray(value) || value.some((group: unknown) => !object(group))) {
        gap = "EXTENSION_SOURCE_INVALID";
      } else if (value.length > 0) {
        names.push(name);
      }
    } else if (safeName.test(name) && object(value)) {
      names.push(name);
    } else {
      gap = "EXTENSION_SOURCE_INVALID";
    }
  }
  for (const name of names) definitions.set(name, entries[name]);
  return { names, definitions, gap };
}

/** Claude Code merges the servers of every .mcp.json from the selected directory up to the filesystem root. */
function projectServers(project: string): Names {
  // Every definition of a name counts, nearest first, because this scan does not decide which one is used.
  const definitions = new Map<string, unknown[]>();
  let gap: Gap | undefined;
  for (let directory = project; ; directory = dirname(directory)) {
    const found = namesFrom(readDocument(directory, sources["claude-mcp"], false), "mcp", "mcpServers");
    gap ??= found.gap;
    for (const [name, value] of found.definitions ?? []) definitions.set(name, [...(definitions.get(name) ?? []), value]);
    if (directory === dirname(directory)) break;
  }
  if (definitions.size > maxDirectoryEntries) return { names: [], gap: "EXTENSION_SOURCE_LIMIT" };
  return { names: [...definitions.keys()].sort(), definitions, gap };
}

/** Local MCP servers live under the matching project entry of the user configuration. */
function localProject(document: Document, project: string): Document {
  if (!document.data || !Object.hasOwn(document.data, "projects")) return document.gap ? document : {};
  const projects = object(document.data.projects);
  if (!projects) return { gap: "EXTENSION_SOURCE_INVALID" };
  let root: string;
  try {
    root = claudeProjectKey(project);
  } catch (error) {
    return { gap: readGap(error) };
  }
  const keys = Object.hasOwn(projects, root) ? [root] : Object.keys(projects).filter(key => sameProject(key, root));
  if (keys.length === 0) return {};
  const data = keys.length === 1 ? object(projects[keys[0]!]) : null;
  return data ? { data } : { gap: "EXTENSION_SOURCE_INVALID" };
}

function skillNames(root: string, path: string): Names {
  const names: string[] = [];
  const unresolved: string[] = [];
  let gap: Gap | undefined;
  let located = true;
  let inspected = 0;
  let nestedEntries = 0;
  let nestedSkills = 0;
  function leave(reason: Gap, location: string) {
    // A read failure can be fixed, so it outranks the locations that are never read.
    gap = reason === "EXTENSION_SOURCE_UNAVAILABLE" ? reason : gap ?? reason;
    if (location) unresolved.push(location);
    else located = false;
  }
  /**
   * Finds skills below a skill. A parent SKILL.md must not make the skills under it look removed.
   * A recorded location never covers a listed name: a trailing slash means only the contents were not read.
   */
  function nested(skill: string) {
    const found: string[] = [];
    const gaps: [Gap, string][] = [];
    function walk(relativePath: string, depth: number): boolean {
      const directory = join(path, relativePath);
      try {
        if (depth > 0 && regularFileExists(root, join(directory, "SKILL.md"))) {
          if (relativePath.slice(skill.length + 1).split("/").every(name => safeName.test(name))) found.push(relativePath);
          else gaps.push(["EXTENSION_SOURCE_INVALID", relativePath]);
          if (++nestedSkills > maxNestedSkills) return false;
        }
      } catch (error) {
        gaps.push([readGap(error), relativePath]);
        return true;
      }
      try {
        for (const entry of list(root, directory, maxNestedDirectoryEntries)) {
          if (++nestedEntries > maxNestedEntries) return false;
          const location = join(relativePath, entry.name);
          if (entry.isSymbolicLink()) gaps.push(["EXTENSION_SOURCE_UNSAFE", location]);
          else if (!entry.isDirectory()) continue;
          else if (depth === maxNestedDepth) gaps.push(["EXTENSION_SOURCE_LIMIT", location]);
          else if (!walk(location, depth + 1)) return false;
        }
      } catch (error) {
        gaps.push([readGap(error), `${relativePath}/`]);
      }
      return true;
    }
    if (!walk(skill, 0)) return leave("EXTENSION_SOURCE_LIMIT", `${skill}/`);
    names.push(...found);
    for (const [reason, location] of gaps) leave(reason, location);
  }
  function visit(relativePath: string, depth: number) {
    const directory = join(path, relativePath);
    try {
      if (depth > 0 && regularFileExists(root, join(directory, "SKILL.md"))) {
        names.push(relativePath);
        nested(relativePath);
        return;
      }
      const entries = list(root, directory);
      if (depth === maxSkillDepth) {
        if (entries.some((entry) => entry.isDirectory() || entry.isSymbolicLink())) leave("EXTENSION_SOURCE_LIMIT", relativePath);
        return;
      }
      for (const entry of entries) {
        if (++inspected > maxDirectoryEntries) {
          leave("EXTENSION_SOURCE_LIMIT", "");
          break;
        }
        if (depth === 0 && entry.name === ".trash") continue;
        if (entry.isSymbolicLink()) {
          leave("EXTENSION_SOURCE_UNSAFE", join(relativePath, entry.name));
          continue;
        }
        if (!entry.isDirectory()) continue;
        if (!safeName.test(entry.name) && !(depth === 0 && entry.name === ".system")) {
          leave("EXTENSION_SOURCE_INVALID", join(relativePath, entry.name));
          continue;
        }
        visit(join(relativePath, entry.name), depth + 1);
      }
    } catch (error) {
      if (depth > 0 || failure(error) !== "missing") leave(readGap(error), relativePath);
    }
  }
  visit("", 0);
  return { names, gap, ...(located && unresolved.length && unresolved.length <= maxUnresolvedSkills ? { unresolved } : {}) };
}

function gated(root: string, path: string): Gap | undefined {
  try {
    if (pathExists(root, path)) return "EXTENSION_PROJECT_TRUST_UNCONFIRMED";
  } catch (error) {
    return readGap(error);
  }
}

function skillDigest(key: string, id: string, root: string, path: string): string | null {
  try {
    return contentDigest(key, id, Buffer.from(read(root, join(path, "SKILL.md"))).toString("base64"));
  } catch {
    return null;
  }
}

/** Pass a content key to fingerprint each SKILL.md, hook event, and MCP server definition. */
export function discoverExtensions(home: string, project: string, displayNames?: Map<string, string>, contentKey?: string) {
  const userConfig = readDocument(home, sources["codex-config"], true);
  const trust = object(object(userConfig.data?.projects)?.[project])?.trust_level === "trusted";
  const claudeConfig = readDocument(home, sources["claude-user-config"], false, maxUserConfig);
  const extensionSources: ExtensionSource[] = [];
  const observations: Observation[] = [];
  const reasons = new Set<string>();

  for (const source of Object.keys(sources) as Source[]) {
    const { provider, kinds, scopes } = extensionSourceDefinitions[source];
    const path = sources[source];
    for (const scope of scopes as readonly ExtensionScope[]) {
      const root = scope === "user" ? home : project;
      const trustGate = scope === "project" && provider === "codex" && !trust;
      const gap = trustGate ? gated(root, path) : undefined;
      const skills = kinds[0] === "skill";
      const document = trustGate || skills ? {}
        : source === "claude-user-config" ? scope === "local" ? localProject(claudeConfig, project) : claudeConfig
        : source === "claude-mcp" ? {}
        : source === "codex-config" && scope === "user" ? userConfig
        : readDocument(root, path, source === "codex-config");

      for (const kind of kinds as readonly ExtensionKind[]) {
        // Claude Code reads MCP servers from its user configuration and .mcp.json, never from settings files.
        if (kind === "mcp" && (source === "claude-settings" || source === "claude-settings-local")) continue;
        const visible: Names = trustGate ? { names: [], gap } : kind === "skill" ? skillNames(root, path)
          : source === "claude-mcp" ? projectServers(project)
          : namesFrom(document, kind, kind === "hook" ? "hooks" : provider === "codex" ? "mcp_servers" : "mcpServers");
        const coverage = visible.gap ? visible.names.length > 0 ? "partial" : "unknown" : "complete";
        extensionSources.push({
          provider, kind, scope, source, coverage, method: extensionMethods(source)[0]!,
          ...(visible.gap ? { reason: visible.gap } : {}),
          ...(visible.unresolved ? {
            unresolved: visible.unresolved.map(name => identity("extension-gap", provider, scope, source, name)).sort(),
          } : {}),
        });
        if (visible.gap) reasons.add(visible.gap);
        for (const name of visible.names) {
          const id = identity("extension", provider, kind, scope, source, name);
          const digest = !contentKey ? null : kind === "skill" ? skillDigest(contentKey, id, root, join(path, name))
            : contentDigest(contentKey, id, visible.definitions?.get(name));
          if (contentKey && digest === null) reasons.add(contentGapReason);
          observations.push({
            id, provider, kind, scope, source, version: null, revision: null,
            // Other files in a skill folder are not read.
            content: { digest, coverage: digest === null ? "unknown" : kind === "skill" ? "partial" : "complete" },
            installed: kind === "skill" ? true : null, enabled: null, loaded: null, verified: null,
            reasons: ["NO_SESSION_EVIDENCE"],
          });
          displayNames?.set(id, kind === "skill" ? basename(name) : name);
        }
      }
    }
  }
  return { observations, extensionSources, reasons: [...reasons].sort() };
}
