import { readdirSync } from "node:fs";
import { join } from "node:path";
import { version } from "../../package.json";
import {
  desktopAppReasons, digest, extensionMethods, extensionSourceDefinitions, extensionSourceKey, extensionSourceReasons,
  installationReasons, integrityIndexReasons, integrityStatReasons, isEvidenceVersion, isExtensionKind,
  isLocalPluginVersion, isCoreProvider, isPathRuntime, isSourceTag, coreProviderIds, maxExecutableEvidence,
  maxFingerprintDirectoryEntries, maxFingerprintEntries, maxIntegrityBytes, maxIntegrityEntries,
  maxUnresolvedSkills,
} from "../domain/model";
import type {
  DesktopApp, ExecutableEvidence, ExtensionSource, InstallationObservation, Inventory, Observation, PluginEvidence, ProviderId,
} from "../domain/model";
import { createJson, maxStateBytes, projectDir, readJson, sha256, StorageError } from "./files";
import type { StateOptions } from "./files";

export interface Snapshot {
  schemaVersion: 1;
  id: string;
  label: string;
  createdAt: string;
  toolVersion: string;
  adapterVersions: Record<string, string>;
  inventory: Inventory;
}

const adapterVersions: Record<ProviderId, string> = {
  codex: "2", "claude-code": "2", omx: "1", omc: "1", gemini: "1", hermes: "1",
};
const providers = Object.keys(adapterVersions);
const pluginProviders = ["codex", "claude-code"];
const extensionSourceLimit = Object.values(extensionSourceDefinitions)
  .reduce((count, source) => count + source.kinds.length * source.scopes.length, 0);
const coverage = ["complete", "partial", "unknown"];
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const safeText = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/;
const reasonCode = /^[A-Z][A-Z0-9_]{0,95}$/;
const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const sourceRevision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/;
const candidateHash = /^[a-f0-9]{64}(?![\s\S])/;

function assert(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new StorageError("INVALID", reason);
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function oneOf(value: unknown, values: readonly string[]): boolean {
  return typeof value === "string" && values.includes(value);
}

function nullableText(value: unknown, pattern: RegExp) {
  return value === null || (typeof value === "string" && pattern.test(value));
}

function reasons(value: unknown) {
  return Array.isArray(value) && value.length <= 256
    && value.every((item: unknown) => typeof item === "string" && reasonCode.test(item));
}

function enumReasons(value: unknown, allowed: readonly string[]): boolean {
  return Array.isArray(value) && value.length <= allowed.length && new Set(value).size === value.length
    && value.every((reason: unknown) => allowed.some(code => code === reason));
}

function boundedCount(value: unknown, limit: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= limit;
}

function validIntegrityStats(value: unknown): boolean {
  return exact(value, ["inspected", "manifestReads", "hashed", "reused", "excluded", "reasons"])
    && boundedCount(value.inspected, maxFingerprintEntries) && boundedCount(value.manifestReads, 3)
    && boundedCount(value.hashed, maxFingerprintEntries) && boundedCount(value.reused, maxFingerprintEntries)
    && value.hashed + value.reused <= value.inspected && boundedCount(value.excluded, maxFingerprintEntries * maxFingerprintDirectoryEntries)
    && enumReasons(value.reasons, integrityStatReasons);
}

function validContent(content: unknown, kind: unknown): boolean {
  const hasFootprint = content !== null && typeof content === "object"
    && (Object.hasOwn(content, "fileSetDigest") || Object.hasOwn(content, "ruleVersion"));
  const keys = hasFootprint ? ["digest", "coverage", "fileSetDigest", "ruleVersion"] : ["digest", "coverage"];
  const hasIntegrity = content !== null && typeof content === "object" && Object.hasOwn(content, "integrity");
  if (hasIntegrity) keys.push("integrity");
  return exact(content, keys) && nullableText(content.digest, sha256) && oneOf(content.coverage, coverage)
    && (!hasIntegrity || kind === "plugin" && validIntegrityStats(content.integrity))
    && (!hasFootprint || (typeof content.digest === "string" && content.coverage !== "unknown"
      && typeof content.fileSetDigest === "string" && sha256.test(content.fileSetDigest)
      && typeof content.ruleVersion === "string" && safeText.test(content.ruleVersion)));
}

function nullableBoolean(value: unknown): boolean {
  return value === null || typeof value === "boolean";
}

function validVendorPlugin(value: unknown): value is NonNullable<PluginEvidence["vendor"]> {
  const keys = ["version", "enabled", "installed", "builtin"];
  if (value && typeof value === "object" && Object.hasOwn(value, "scope")) keys.push("scope");
  return exact(value, keys)
    && (value.version === null || isEvidenceVersion(value.version)) && nullableBoolean(value.enabled)
    && typeof value.installed === "boolean" && typeof value.builtin === "boolean"
    && (!Object.hasOwn(value, "scope") || oneOf(value.scope, ["user", "project", "local", "managed"]));
}

function validCachedVersions(value: unknown): boolean {
  return Array.isArray(value) && value.length > 1 && value.length <= 256
    && value.every((entry: unknown, index) => typeof entry === "string" && entry !== "unknown"
      && (isLocalPluginVersion(entry) || candidateHash.test(entry)) && (index === 0 || value[index - 1] < entry));
}

function validPluginEvidence(evidence: unknown, source: unknown, provider: unknown): boolean {
  const versions = ["codex", "root", "claude", "index", "folder"];
  const keys = [...versions, "cached", "local", "vendor"].filter(key =>
    evidence && typeof evidence === "object" && Object.hasOwn(evidence, key));
  if (!keys.length || !exact(evidence, keys) || !oneOf(provider, pluginProviders)) return false;
  if (versions.some(key => Object.hasOwn(evidence, key)
    && (!isLocalPluginVersion(evidence[key]) || evidence[key] === "unknown"))) return false;
  if (Object.hasOwn(evidence, "cached") && (provider !== "codex" || versions.some(key => Object.hasOwn(evidence, key))
    || !validCachedVersions(evidence.cached))) return false;
  const vendorOnly = source === "vendor-list" || source === "vendor-builtin";
  if (Object.hasOwn(evidence, "vendor")) {
    const vendor = evidence.vendor;
    if (!validVendorPlugin(vendor) || (vendor.builtin && provider !== "claude-code")) return false;
    if (vendorOnly) return keys.length === 1 && vendor.builtin === (source === "vendor-builtin");
    return exact(evidence.local, ["enabled", "installed"])
      && nullableBoolean(evidence.local.enabled) && nullableBoolean(evidence.local.installed);
  }
  return !vendorOnly && !Object.hasOwn(evidence, "local");
}

function validObservation(value: unknown): value is Observation {
  const keys = ["id", "provider", "kind", "scope", "version", "source", "revision",
    "content", "installed", "enabled", "loaded", "verified", "reasons"];
  if (value && typeof value === "object" && Object.hasOwn(value, "logicalId")) keys.push("logicalId");
  if (value && typeof value === "object" && Object.hasOwn(value, "pluginEvidence")) keys.push("pluginEvidence");
  const tagged = value !== null && typeof value === "object" && Object.hasOwn(value, "sourceTag");
  if (tagged) keys.push("sourceTag");
  const embedded = value !== null && typeof value === "object" && Object.hasOwn(value, "embeddedOnly");
  if (embedded) keys.push("embeddedOnly");
  return exact(value, keys)
    && (!Object.hasOwn(value, "logicalId") || (typeof value.logicalId === "string" && sha256.test(value.logicalId)))
    && typeof value.id === "string" && sha256.test(value.id)
    && oneOf(value.provider, providers)
    && oneOf(value.kind, ["runtime", "plugin", "skill", "hook", "mcp"])
    && (isCoreProvider(value.provider) || value.kind === "runtime")
    && oneOf(value.scope, ["user", "project", "local", "managed", "unknown"])
    && nullableText(value.version, safeText) && nullableText(value.source, safeText)
    && nullableText(value.revision, revision)
    && (tagged
      ? value.provider === "hermes" && value.source === "hermes-project" && isSourceTag(value.sourceTag)
        && typeof value.revision === "string" && sourceRevision.test(value.revision)
      : value.provider !== "hermes" || value.revision === null)
    && validContent(value.content, value.kind)
    && [value.installed, value.enabled, value.loaded, value.verified].every(nullableBoolean)
    && (Object.hasOwn(value, "pluginEvidence")
      ? value.kind === "plugin" && validPluginEvidence(value.pluginEvidence, value.source, value.provider)
      : value.source !== "vendor-list" && value.source !== "vendor-builtin")
    && reasons(value.reasons)
    && (embedded
      ? value.embeddedOnly === true && value.kind === "runtime" && value.source === "desktop-embedded"
        && oneOf(value.provider, pluginProviders) && value.scope === "unknown" && value.version === null
        && value.installed === true && value.enabled === null && value.loaded === null && value.verified === null
        && value.revision === null && validEmbeddedContent(value.content)
      : value.source !== "desktop-embedded");
}

function validEmbeddedContent(value: unknown) {
  return exact(value, ["digest", "coverage"]) && value.digest === null && value.coverage === "unknown";
}

function validInstallation(value: unknown): value is InstallationObservation {
  const required = ["provider", "method", "reasons"];
  const optional = ["executableVersion", "receiptVersion", "pending", "manager", "candidateId", "receiptSource", "pendingSource"];
  const keys = [...required, ...optional.filter(key => value && typeof value === "object" && Object.hasOwn(value, key))];
  return exact(value, keys)
    && oneOf(value.provider, providers) && value.method === "installation-v1"
    && (!Object.hasOwn(value, "executableVersion") || isEvidenceVersion(value.executableVersion))
    && (!Object.hasOwn(value, "receiptVersion") || isEvidenceVersion(value.receiptVersion))
    && (!Object.hasOwn(value, "pending") || typeof value.pending === "boolean")
    && (!Object.hasOwn(value, "manager") || value.manager === true && value.provider === "omx")
    && (!Object.hasOwn(value, "receiptSource") || value.manager === true && value.receiptSource === "manager"
      && value.receiptVersion !== undefined)
    && (!Object.hasOwn(value, "pendingSource") || value.manager === true && value.pendingSource === "manager"
      && value.pending !== undefined)
    && [value.executableVersion, value.receiptVersion, value.pending, value.manager].some(field => field !== undefined)
    && (!Object.hasOwn(value, "candidateId") || typeof value.candidateId === "string" && sha256.test(value.candidateId))
    && Array.isArray(value.reasons) && value.reasons.length <= installationReasons.length
    && new Set(value.reasons).size === value.reasons.length
    && value.reasons.every((reason: unknown) => installationReasons.some(code => code === reason));
}

function validIntegrityIndex(value: unknown): boolean {
  return Array.isArray(value) && value.length <= maxIntegrityEntries
    && value.every((entry: unknown) => exact(entry, ["key", "metadata", "digest"])
      && [entry.key, entry.metadata, entry.digest].every(part => typeof part === "string" && candidateHash.test(part)))
    && new Set(value.map(entry => entry.key)).size === value.length
    && Buffer.byteLength(JSON.stringify(value)) <= maxIntegrityBytes;
}

function inventoryRows(inventory: Inventory) {
  return inventory.observations.length + (inventory.installations?.length ?? 0)
    + (inventory.extensionSources?.length ?? 0) + (inventory.desktopApps?.length ?? 0) + (inventory.executables?.length ?? 0);
}

function validInventory(value: unknown, projectId: string, saving = false): value is Inventory {
  if (value === null || typeof value !== "object") return false;
  const optionalKeys = ["installations", "vendorProviders", "extensionSources", "extensionContent", "desktopApps", "executables",
    "integrityIndex", "integrityReasons"].filter((key) => Object.hasOwn(value, key));
  const keys = ["projectId", "coverage", "observations", "reasons", ...optionalKeys];
  return exact(value, keys)
    && value.projectId === projectId && sha256.test(projectId) && oneOf(value.coverage, coverage)
    && Array.isArray(value.observations) && value.observations.length <= 2500
    && value.observations.every(validObservation)
    && new Set(value.observations.map((row: Observation) => row.id)).size === value.observations.length
    && reasons(value.reasons)
    && validVendorProviders(value.observations, value.vendorProviders, optionalKeys.includes("vendorProviders"))
    && (!optionalKeys.includes("installations") || validInstallations(value.installations, value.observations))
    && (!optionalKeys.includes("extensionSources") || validExtensions(value.extensionSources, value.observations, optionalKeys.includes("extensionContent")))
    && (!optionalKeys.includes("extensionContent") || optionalKeys.includes("extensionSources") && validExtensionContent(value.extensionContent))
    && validDesktopApps(value.desktopApps, value.observations, optionalKeys.includes("desktopApps"))
    && (!optionalKeys.includes("executables") || validExecutables(value.executables, value.observations,
      Array.isArray(value.installations) ? value.installations : []))
    && (!Object.hasOwn(value, "integrityIndex") || validIntegrityIndex(value.integrityIndex))
    && (!Object.hasOwn(value, "integrityReasons") || enumReasons(value.integrityReasons, integrityIndexReasons))
    && inventoryRows(value as unknown as Inventory)
      + (!saving && Array.isArray(value.integrityIndex) ? value.integrityIndex.length : 0) <= 2500;
}

function validDesktopApp(value: unknown): value is DesktopApp {
  return exact(value, ["provider", "location", "version", "candidateIds", "reasons"])
    && oneOf(value.provider, pluginProviders) && oneOf(value.location, ["user", "system"])
    && (value.version === null || isEvidenceVersion(value.version))
    && Array.isArray(value.candidateIds) && value.candidateIds.length <= 2500
    && new Set(value.candidateIds).size === value.candidateIds.length
    && value.candidateIds.every((id: unknown) => typeof id === "string" && candidateHash.test(id))
    && enumReasons(value.reasons, desktopAppReasons);
}

function validDesktopApps(rows: unknown, observations: Observation[], present: boolean): boolean {
  const embedded = observations.filter(row => row.embeddedOnly);
  if (!present) return embedded.length === 0;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 4 || !rows.every(validDesktopApp)) return false;
  if (new Set(rows.map(app => `${app.provider}/${app.location}`)).size !== rows.length) return false;
  const runtimeProviders = new Map(observations.filter(row => row.kind === "runtime").map(row => [row.id, row.provider]));
  return rows.every(app => app.candidateIds.every(id => runtimeProviders.get(id) === app.provider))
    && embedded.every(row => rows.some(app => app.candidateIds.includes(row.id)));
}

function validExecutable(value: unknown): value is ExecutableEvidence {
  return exact(value, ["provider", "candidateId", "version"])
    && oneOf(value.provider, providers) && typeof value.candidateId === "string"
    && candidateHash.test(value.candidateId) && isEvidenceVersion(value.version);
}

function validExecutables(rows: unknown, observations: Observation[], installations: InstallationObservation[]): boolean {
  if (!Array.isArray(rows) || rows.length > maxExecutableEvidence || !rows.every(validExecutable)) return false;
  const runtimeProviders = new Map(observations.filter(row => row.kind === "runtime").map(row => [row.id, row.provider]));
  const providerDirect = new Set(installations.filter(row => row.executableVersion !== undefined).map(row => row.provider));
  return new Set(rows.map(row => row.candidateId)).size === rows.length
    && rows.every(row => runtimeProviders.get(row.candidateId) === row.provider && !providerDirect.has(row.provider));
}

function validUnresolved(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.length <= maxUnresolvedSkills
    && value.every((id: unknown, index) => typeof id === "string" && candidateHash.test(id) && (index === 0 || value[index - 1] < id));
}

function validExtensionSource(value: unknown): value is ExtensionSource {
  const keys = ["provider", "kind", "scope", "source", "coverage", "method"];
  const hasReason = value !== null && typeof value === "object" && Object.hasOwn(value, "reason");
  if (hasReason) keys.push("reason");
  const hasUnresolved = value !== null && typeof value === "object" && Object.hasOwn(value, "unresolved");
  if (hasUnresolved) keys.push("unresolved");
  if (!exact(value, keys) || typeof value.source !== "string" || !Object.hasOwn(extensionSourceDefinitions, value.source)
    || !oneOf(value.method, extensionMethods(value.source as ExtensionSource["source"])) || !oneOf(value.coverage, coverage)
    || (hasUnresolved && !(hasReason && value.kind === "skill" && value.method === "extensions-v2"
      && validUnresolved(value.unresolved)))) return false;
  const definition = extensionSourceDefinitions[value.source as ExtensionSource["source"]];
  return value.provider === definition.provider && definition.kinds.some(kind => kind === value.kind)
    && definition.scopes.some(scope => scope === value.scope)
    && (value.coverage === "complete" ? !hasReason : extensionSourceReasons.some(reason => reason === value.reason));
}

function validExtensionContent(value: unknown): boolean {
  return exact(value, ["method", "keyId"]) && value.method === "extension-content-v1"
    && typeof value.keyId === "string" && candidateHash.test(value.keyId);
}

function validExtensions(rows: unknown, observations: Observation[], fingerprinted: boolean): boolean {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > extensionSourceLimit || !rows.every(validExtensionSource)) {
    return false;
  }
  const sources = new Set(rows.map(extensionSourceKey));
  return sources.size === rows.length && observations.every(row => !isExtensionKind(row.kind) || (
    sources.has(extensionSourceKey(row)) && row.version === null && row.revision === null
    && row.content.fileSetDigest === undefined
    && (row.content.digest === null ? row.content.coverage === "unknown"
      : fingerprinted && row.content.coverage === (row.kind === "skill" ? "partial" : "complete"))
    && row.installed === (row.kind === "skill" ? true : null)
    && row.enabled === null && row.loaded === null && row.verified === null
  ));
}

function validVendorProviders(observations: Observation[], supplied: unknown, present: boolean): boolean {
  const recorded = observations.filter(row => row.pluginEvidence?.vendor).map(row => row.provider);
  if (!present) return recorded.length === 0;
  return Array.isArray(supplied) && supplied.length > 0 && supplied.length <= pluginProviders.length
    && new Set(supplied).size === supplied.length && supplied.every(provider => oneOf(provider, pluginProviders))
    && recorded.every(provider => supplied.includes(provider));
}

function validInstallations(rows: unknown, observations: Observation[]): boolean {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= providers.length
    && rows.every(validInstallation)
    && new Set(rows.map(row => row.provider)).size === rows.length
    && rows.every(row => row.candidateId === undefined || observations.some(candidate =>
      isPathRuntime(candidate) && candidate.provider === row.provider && candidate.id === row.candidateId));
}

export function isSnapshotLabel(label: string): boolean {
  return labelPattern.test(label);
}

function pathFor(label: string, projectId: string, create: boolean, options: StateOptions) {
  assert(labelPattern.test(label), "INVALID_SNAPSHOT_LABEL");
  return join(projectDir(projectId, create, options), "snapshot-" + label + ".json");
}

export function saveSnapshot(label: string, inventory: Inventory, options: StateOptions = {}): Snapshot {
  assert(validInventory(inventory, inventory?.projectId, true), "INVALID_SNAPSHOT_INVENTORY");
  const body = { schemaVersion: 1 as const, label, createdAt: new Date().toISOString(),
    toolVersion: version, adapterVersions: { ...adapterVersions }, inventory };
  let snapshot = { ...body, id: digest(JSON.stringify(body)) };
  if (inventory.integrityIndex && (
    inventoryRows(inventory) + inventory.integrityIndex.length > 2500 ||
    Buffer.byteLength(JSON.stringify(snapshot)) > maxStateBytes
  )) {
    const { integrityIndex, ...remaining } = inventory;
    body.inventory = {
      ...remaining, integrityReasons: [...new Set([...(remaining.integrityReasons ?? []), "INTEGRITY_INDEX_SNAPSHOT_LIMIT"])],
    };
    snapshot = { ...body, id: digest(JSON.stringify(body)) };
  }
  assert(Buffer.byteLength(JSON.stringify(snapshot)) <= maxStateBytes, "STATE_FILE_LIMIT");
  createJson(pathFor(label, inventory.projectId, true, options), snapshot, options);
  return snapshot;
}

export function readSnapshot(label: string, projectId: string, options: StateOptions = {}): Snapshot {
  const raw = readJson(pathFor(label, projectId, false, options), options);
  assert(exact(raw, ["schemaVersion", "id", "label", "createdAt", "toolVersion", "adapterVersions", "inventory"])
    && raw.schemaVersion === 1 && raw.label === label && typeof raw.createdAt === "string"
    && Number.isFinite(Date.parse(raw.createdAt)) && typeof raw.toolVersion === "string" && safeText.test(raw.toolVersion)
    && (exact(raw.adapterVersions, providers) || exact(raw.adapterVersions, [...coreProviderIds]))
    && Object.values(raw.adapterVersions).every((value) => typeof value === "string" && safeText.test(value))
    && validInventory(raw.inventory, projectId)
    && [...raw.inventory.observations, ...(raw.inventory.installations ?? []), ...(raw.inventory.executables ?? [])]
      .every(row => Object.hasOwn(raw.adapterVersions as object, row.provider)), "INVALID_SNAPSHOT");
  const { id, ...body } = raw;
  assert(id === digest(JSON.stringify(body)), "SNAPSHOT_DIGEST_MISMATCH");
  return raw as unknown as Snapshot;
}

export interface SnapshotList {
  snapshots: Snapshot[];
  /** Labels whose record exists but does not pass validation. */
  unreadable: string[];
}

export function listSnapshots(projectId: string, options: StateOptions = {}): SnapshotList {
  const dir = projectDir(projectId, false, options);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { snapshots: [], unreadable: [] };
    throw error;
  }
  const snapshots: Snapshot[] = [];
  const unreadable: string[] = [];
  for (const entry of entries) {
    const label = /^snapshot-(.+)\.json$/.exec(entry)?.[1];
    if (!label || !labelPattern.test(label)) continue;
    try {
      snapshots.push(readSnapshot(label, projectId, options));
    } catch (error) {
      // An unsafe state path still stops the listing. A record removed during the listing is left out.
      if (!(error instanceof StorageError) || error.code === "CONFLICT") throw error;
      if (error.code === "INVALID") unreadable.push(label);
    }
  }
  snapshots.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.label.localeCompare(b.label));
  return { snapshots, unreadable: unreadable.sort() };
}
