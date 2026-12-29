import { createHash } from "node:crypto";

/** Snapshots saved before Gemini and Hermes were added list only these providers. */
export const coreProviderIds = ["claude-code", "codex", "omc", "omx"] as const;
export const providerIds = [...coreProviderIds, "gemini", "hermes"] as const;
export type ProviderId = (typeof providerIds)[number];

export function isCoreProvider(value: unknown): value is (typeof coreProviderIds)[number] {
  return coreProviderIds.some(provider => provider === value);
}
export type Coverage = "complete" | "partial" | "unknown";
export type PluginProvider = Extract<ProviderId, "codex" | "claude-code">;
export type ExtensionKind = "skill" | "hook" | "mcp";
export type ExtensionScope = "user" | "project" | "local";

/**
 * Combinations a snapshot may record. Earlier previews recorded MCP keys from the Claude settings files,
 * which Claude Code does not use for MCP servers. They stay valid so those snapshots remain readable.
 */
export const extensionSourceDefinitions = {
  "agents-skills": { provider: "codex", kinds: ["skill"], scopes: ["user", "project"] },
  "codex-skills": { provider: "codex", kinds: ["skill"], scopes: ["user", "project"] },
  "claude-skills": { provider: "claude-code", kinds: ["skill"], scopes: ["user", "project"] },
  "codex-hooks": { provider: "codex", kinds: ["hook"], scopes: ["user", "project"] },
  "codex-config": { provider: "codex", kinds: ["mcp"], scopes: ["user", "project"] },
  "claude-settings": { provider: "claude-code", kinds: ["hook", "mcp"], scopes: ["user", "project"] },
  "claude-settings-local": { provider: "claude-code", kinds: ["hook", "mcp"], scopes: ["local"] },
  "claude-mcp": { provider: "claude-code", kinds: ["mcp"], scopes: ["project"] },
  "claude-user-config": { provider: "claude-code", kinds: ["mcp"], scopes: ["user", "local"] },
} as const satisfies Record<string, {
  provider: PluginProvider; kinds: readonly ExtensionKind[]; scopes: readonly ExtensionScope[];
}>;

export const extensionSourceReasons = [
  "EXTENSION_SOURCE_UNAVAILABLE", "EXTENSION_SOURCE_INVALID", "EXTENSION_SOURCE_LIMIT",
  "EXTENSION_SOURCE_UNSAFE", "EXTENSION_PROJECT_TRUST_UNCONFIRMED",
] as const;

export interface ExtensionSource {
  provider: PluginProvider;
  kind: ExtensionKind;
  scope: ExtensionScope;
  source: keyof typeof extensionSourceDefinitions;
  coverage: Coverage;
  method: "extensions-v1" | "extensions-v2";
  reason?: (typeof extensionSourceReasons)[number];
  /** Hashed skill locations that could not be read, recorded only when every gap has a known location. */
  unresolved?: string[];
}

/** Version 2 covers .mcp.json files in parent directories, and skills nested below another skill. */
export function extensionMethods(source: ExtensionSource["source"]): readonly ExtensionSource["method"][] {
  const { kinds } = extensionSourceDefinitions[source];
  return source === "claude-mcp" || kinds[0] === "skill" ? ["extensions-v2", "extensions-v1"] : ["extensions-v1"];
}

export const maxUnresolvedSkills = 256;

/** How the skills, hooks, and MCP servers of a snapshot were fingerprinted. Fingerprints made with different keys cannot be compared. */
export interface ExtensionContent {
  method: "extension-content-v1";
  keyId: string;
}

export const contentKeyReason = "EXTENSION_CONTENT_KEY_UNAVAILABLE";
export const contentGapReason = "EXTENSION_CONTENT_UNAVAILABLE";

export function isExtensionKind(kind: Observation["kind"]): kind is ExtensionKind {
  return kind === "skill" || kind === "hook" || kind === "mcp";
}

export function extensionSourceKey(item: Pick<Observation, "provider" | "kind" | "scope" | "source">) {
  return JSON.stringify([item.provider, item.kind, item.scope, item.source]);
}

export const installationReasons = [
  "EXECUTABLE_VERSION_UNOBSERVED", "EXECUTABLE_VERSION_UNBOUND", "RECEIPT_VERSION_UNOBSERVED",
  "INSTALLATION_PENDING_UNOBSERVED", "INSTALLATION_PENDING", "RECEIPT_VERSION_MISMATCH", "PACKAGE_VERSION_MISMATCH",
  "MANAGER_RECEIPT_UNOBSERVED", "MANAGER_PENDING_UNOBSERVED",
] as const;

export interface InstallationEvidence {
  provider: ProviderId;
  executableVersion?: string;
  receiptVersion?: string;
  pending?: boolean;
  manager?: boolean;
  receiptSource?: "manager";
  pendingSource?: "manager";
}

export interface Evidence {
  installations?: InstallationEvidence[];
  vendorPlugins?: {
    codex?: { installed: unknown[]; available?: unknown[] };
    "claude-code"?: unknown[];
  };
  executables?: ExecutableEvidence[];
}

export interface ExecutableEvidence {
  provider: ProviderId;
  candidateId: string;
  version: string;
}

export const maxExecutableEvidence = 256;

export const desktopAppReasons = ["DESKTOP_VERSION_UNOBSERVED", "DESKTOP_EMBEDDED_CANDIDATE_UNAVAILABLE"] as const;
export const desktopGapReasons = [
  "DESKTOP_BUNDLE_UNSAFE", "DESKTOP_PLIST_UNAVAILABLE", "DESKTOP_PLIST_UNSUPPORTED",
  "DESKTOP_BUNDLE_ID_MISMATCH", ...desktopAppReasons,
] as const;

export interface DesktopApp {
  provider: PluginProvider;
  location: "system" | "user";
  version: string | null;
  candidateIds: string[];
  reasons: string[];
}

export interface InstallationObservation extends InstallationEvidence {
  method: "installation-v1";
  candidateId?: string;
  reasons: (typeof installationReasons)[number][];
}

export function isEvidenceVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?![\s\S])/.test(value);
}

export function isSourceTag(value: unknown): value is string {
  return typeof value === "string" && value.length <= 65 &&
    /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?![\s\S])/.test(value);
}

export function isLocalPluginVersion(value: unknown): value is string {
  return typeof value === "string" && /^(?:v?\d[\d.a-zA-Z+-]{0,62}|local|dev|unknown)(?![\s\S])/.test(value);
}

export function cachedVersionLabel(value: string): string {
  return /^[a-f0-9]{64}$/.test(value) ? `[${value.slice(0, 10)}]` : value;
}

/** Bounds for one plugin fingerprint. A plugin beyond any of them has no fingerprint. */
export const maxFingerprintEntries = 4096;
export const maxFingerprintDirectoryEntries = 1024;
export const maxIntegrityEntries = 1024;
export const maxIntegrityBytes = 384 * 1024;
export const integrityStatReasons = [
  "INTEGRITY_FILE_LIMIT", "INTEGRITY_SCAN_LIMIT", "INTEGRITY_DEPTH_LIMIT", "INTEGRITY_DIRECTORY_LIMIT",
  "INTEGRITY_LINK_UNSAFE", "INTEGRITY_FILE_CHANGED", "INTEGRITY_READ_FAILED", "INTEGRITY_NO_ELIGIBLE_FILES",
] as const;
export const integrityIndexReasons = [
  "INTEGRITY_INDEX_LIMIT", "INTEGRITY_INDEX_UNAVAILABLE", "INTEGRITY_INDEX_SNAPSHOT_LIMIT",
] as const;

export interface IntegrityEntry {
  key: string;
  metadata: string;
  digest: string;
}

export interface IntegrityStats {
  inspected: number;
  manifestReads: number;
  hashed: number;
  reused: number;
  excluded: number;
  reasons: string[];
}

export interface Observation {
  id: string;
  logicalId?: string;
  provider: ProviderId;
  kind: "runtime" | "plugin" | ExtensionKind;
  scope: "user" | "project" | "local" | "managed" | "unknown";
  version: string | null;
  source: string | null;
  revision: string | null;
  sourceTag?: string;
  content: {
    digest: string | null;
    coverage: Coverage;
    fileSetDigest?: string;
    ruleVersion?: string;
    integrity?: IntegrityStats;
  };
  installed: boolean | null;
  enabled: boolean | null;
  loaded: boolean | null;
  verified: boolean | null;
  reasons: string[];
  pluginEvidence?: PluginEvidence;
  embeddedOnly?: true;
}

export function semanticObservation(item: Observation): Observation {
  if (item.content.integrity === undefined) return item;
  const { integrity, ...content } = item.content;
  return { ...item, content };
}

export function isPathRuntime(item: Observation) {
  return item.kind === "runtime" && !item.embeddedOnly;
}

export interface PluginEvidence {
  codex?: string;
  root?: string;
  claude?: string;
  index?: string;
  folder?: string;
  /** Set only when a Codex plugin has several cached versions. A folder name that is not a version is hashed. */
  cached?: string[];
  local?: { installed: boolean | null; enabled: boolean | null };
  vendor?: {
    version: string | null;
    enabled: boolean | null;
    installed: boolean;
    builtin: boolean;
    scope?: Exclude<Observation["scope"], "unknown">;
  };
}

export interface Inventory {
  projectId: string;
  coverage: Coverage;
  observations: Observation[];
  reasons: string[];
  installations?: InstallationObservation[];
  vendorProviders?: PluginProvider[];
  extensionSources?: ExtensionSource[];
  /** Present when a content key was available, which is only the case for a saved snapshot. */
  extensionContent?: ExtensionContent;
  desktopApps?: DesktopApp[];
  executables?: ExecutableEvidence[];
  integrityIndex?: IntegrityEntry[];
  integrityReasons?: string[];
}

export function interruptedIntegrityReasons(inventory: Inventory): string[] {
  return [...new Set(inventory.observations.flatMap(row => row.content.integrity?.reasons ?? []))]
    .filter(reason => reason !== "INTEGRITY_NO_ELIGIBLE_FILES");
}

export const exitCodes = { success: 0, changed: 1, invalid: 2, unknown: 3, conflict: 4 } as const;
export type Result = keyof typeof exitCodes;

export interface Envelope {
  schemaVersion: 1;
  result: Result;
  reasons: string[];
  scope: { projectId: string | null };
  unknown: string[];
  data: unknown;
}

export function digest(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function identity(...parts: readonly string[]): string {
  return digest(JSON.stringify(parts));
}

export function projectIdentity(canonicalPath: string): string {
  return identity("project-v1", canonicalPath);
}
