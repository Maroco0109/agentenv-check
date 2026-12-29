import type { Snapshot } from "../storage/snapshots";
import { contentGapReason, contentKeyReason, desktopGapReasons, extensionSourceKey, extensionSourceReasons, isExtensionKind, isPathRuntime, semanticObservation } from "./model";
import type { DesktopApp, ExecutableEvidence, InstallationObservation, Observation, ProviderId, Result } from "./model";

export interface InstallationChange {
  provider: ProviderId;
  before: InstallationObservation;
  after: InstallationObservation;
  reasons: string[];
}

export interface DesktopChange {
  provider: DesktopApp["provider"];
  location: DesktopApp["location"];
  before: DesktopApp;
  after: DesktopApp;
  reasons: string[];
}

export interface Change {
  provider: ProviderId;
  kind: Observation["kind"];
  id: string;
  reasons: string[];
  before: Observation | null;
  after: Observation | null;
  candidateOrder?: { before: string[]; after: string[] };
  installation?: Pick<InstallationChange, "before" | "after">;
  executable?: { before: ExecutableEvidence; after: ExecutableEvidence };
}

/** An observation seen on one side only, where the other side could not rule it out. */
export interface UnconfirmedPresence {
  provider: ProviderId;
  kind: Observation["kind"];
  id: string;
  observedIn: "before" | "after";
}

interface Comparison {
  result: Result;
  reasons: string[];
  unknown: string[];
  /** The part of `unknown` that this tool leaves out by design, equally on both sides. It does not affect the result. */
  limits: string[];
  changes: Change[];
  installationChanges?: InstallationChange[];
  desktopChanges?: DesktopChange[];
  unconfirmedPresence?: UnconfirmedPresence[];
}

function compareDesktop(before: Snapshot, after: Snapshot, unknown: Set<string>): DesktopChange[] {
  const appKey = (app: DesktopApp) => `${app.provider}/${app.location}`;
  const previousApps = new Map(before.inventory.desktopApps?.map(app => [appKey(app), app]));
  const currentApps = new Map(after.inventory.desktopApps?.map(app => [appKey(app), app]));
  const changes: DesktopChange[] = [];
  if ([...before.inventory.reasons, ...after.inventory.reasons].some(reason => desktopGapReasons.some(code => code === reason))) {
    unknown.add("DESKTOP_EVIDENCE_NOT_COMPARABLE");
  }
  for (const key of new Set([...previousApps.keys(), ...currentApps.keys()])) {
    const previous = previousApps.get(key);
    const current = currentApps.get(key);
    if (before.toolVersion !== after.toolVersion || !previous || !current || previous.version === null || current.version === null) {
      unknown.add("DESKTOP_VERSION_NOT_COMPARABLE");
    } else if (previous.version !== current.version) {
      changes.push({
        provider: current.provider, location: current.location,
        before: previous, after: current, reasons: ["DESKTOP_VERSION_CHANGED"],
      });
    }
  }
  return changes;
}

function compareInstallation(
  previous: InstallationObservation | undefined, current: InstallationObservation | undefined, unknown: Set<string>,
): string[] {
  const reasons: string[] = [];
  const fields = {
    executableVersion: "EXECUTABLE_VERSION",
    receiptVersion: "RECEIPT_VERSION",
    pending: "INSTALLATION_PENDING",
  } as const;
  for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
    const before = previous?.[field];
    const after = current?.[field];
    const comparable = field === "executableVersion"
      ? previous?.candidateId !== undefined && previous.candidateId === current?.candidateId
      : field === "receiptVersion" ? previous?.receiptSource === current?.receiptSource
        : previous?.pendingSource === current?.pendingSource;
    if (before === undefined || after === undefined || !comparable) {
      unknown.add(`${fields[field]}_NOT_COMPARABLE`);
    } else if (before !== after) {
      reasons.push(`${fields[field]}_CHANGED`);
    }
  }
  return reasons;
}

function isVendorOnly(item: Observation): boolean {
  return item.kind === "plugin" && (item.source === "vendor-list" || item.source === "vendor-builtin");
}

function localPluginFlag(item: Observation, field: "installed" | "enabled") {
  return item.pluginEvidence?.local ? item.pluginEvidence.local[field] : item[field];
}

function comparePluginEvidence(before: Observation, after: Observation, reasons: string[], unknown: Set<string>, versions: boolean) {
  const left = before.pluginEvidence;
  const right = after.pluginEvidence;
  if (!isVendorOnly(before) && !isVendorOnly(after)) {
    if (versions) for (const field of ["codex", "root", "claude", "index", "folder"] as const) {
      const from = left?.[field];
      const to = right?.[field];
      if (from === to) continue;
      const evidence = field === "folder" ? "PLUGIN_FOLDER_VERSION" : "VERSION";
      if (from === undefined || to === undefined || before.scope !== after.scope) {
        unknown.add(`${evidence}_NOT_COMPARABLE`);
      } else if (!reasons.includes(`${evidence}_CHANGED`)) {
        reasons.push(`${evidence}_CHANGED`);
      }
    }
  } else if (isVendorOnly(before) !== isVendorOnly(after)) {
    unknown.add("PLUGIN_LOCAL_EVIDENCE_NOT_COMPARABLE");
  }

  if (!left?.vendor && !right?.vendor) return;
  if (!left?.vendor || !right?.vendor || left.vendor.scope !== right.vendor.scope
    || left.vendor.builtin !== right.vendor.builtin || before.scope !== after.scope) {
    unknown.add("VENDOR_PLUGIN_EVIDENCE_NOT_COMPARABLE");
    return;
  }
  const fields = {
    version: "VENDOR_PLUGIN_VERSION",
    enabled: "VENDOR_PLUGIN_ACTIVATION",
    installed: "VENDOR_PLUGIN_INSTALLATION",
  } as const;
  for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
    const from = left.vendor[field];
    const to = right.vendor[field];
    if (from === null || to === null) unknown.add(`${fields[field]}_NOT_COMPARABLE`);
    else if (from !== to) reasons.push(`${fields[field]}_CHANGED`);
  }
}

/** This reason is set only for a plugin with a single cached version. */
function singleCached(item: Observation): boolean {
  return item.reasons.includes("CACHE_CONTENT_ONLY");
}

/** The cache location is the same whatever the scope, so an unknown scope does not make these files ambiguous. */
function cachedOnly(item: Observation): boolean {
  return singleCached(item) || item.pluginEvidence?.cached !== undefined;
}

/** Earlier snapshots did not list several cached versions, so they never confirm a change here. */
function cachedVersionsChanged(before: Observation, after: Observation): boolean {
  const left = before.pluginEvidence?.cached;
  const right = after.pluginEvidence?.cached;
  if (left && right) return left.join("/") !== right.join("/");
  return left !== undefined && singleCached(after) || right !== undefined && singleCached(before);
}

/**
 * Whether this item never has a fingerprint, as opposed to one that could not be read. An item without a
 * version stays a gap because an update to it would go unnoticed. An embedded CLI follows its desktop app version.
 */
function withoutContent(item: Observation): boolean {
  const reasons = item.content.integrity?.reasons;
  return item.content.digest === null && (item.kind === "runtime" && (item.version !== null || item.embeddedOnly === true) || isVendorOnly(item)
    // Labels such as "local" and "dev" stay the same across updates.
    || (/\d/.test(item.version ?? "") || item.revision !== null) && reasons?.length === 1 && reasons[0] === "INTEGRITY_NO_ELIGIBLE_FILES");
}

function compareObservation(before: Observation, after: Observation, unknown: Set<string>, limits: Set<string>): string[] {
  const reasons: string[] = [];
  const fields = {
    version: "VERSION_CHANGED",
    source: "SOURCE_CHANGED",
    revision: "REVISION_CHANGED",
    scope: "SCOPE_CHANGED",
    installed: "INSTALLATION_CHANGED",
    enabled: "ACTIVATION_CHANGED",
    loaded: "LOADING_CHANGED",
    verified: "VERIFICATION_CHANGED",
  } as const;

  let lostEvidence = false;
  if (before.sourceTag !== after.sourceTag) {
    if (before.sourceTag && after.sourceTag && before.source === "hermes-project" && after.source === before.source
      && before.scope === after.scope) {
      reasons.push("SOURCE_TAG_CHANGED");
    } else {
      unknown.add("SOURCE_TAG_NOT_COMPARABLE");
      lostEvidence = before.sourceTag !== undefined;
    }
  }
  const plugin = before.kind === "plugin";
  const vendorOnly = isVendorOnly(before) || isVendorOnly(after);
  const hasPluginEvidence = plugin && (before.pluginEvidence !== undefined || after.pluginEvidence !== undefined);
  const versionsChanged = cachedVersionsChanged(before, after);
  if (versionsChanged) reasons.push("CACHED_VERSIONS_CHANGED");
  if (before.pluginEvidence?.cached && after.pluginEvidence?.cached) limits.add("CACHED_VERSION_IN_USE_UNKNOWN");
  if (hasPluginEvidence) comparePluginEvidence(before, after, reasons, unknown, !versionsChanged);
  for (const [field, reason] of Object.entries(fields) as [keyof typeof fields, string][]) {
    if (vendorOnly) continue;
    if (field === "version" && plugin &&
      (before.reasons.includes("PLUGIN_VERSION_FROM_CACHE_FOLDER") || after.reasons.includes("PLUGIN_VERSION_FROM_CACHE_FOLDER"))) {
      unknown.add("VERSION_NOT_COMPARABLE");
      continue;
    }
    if (field === "version" && hasPluginEvidence) continue;
    const localFlag = plugin && (field === "enabled" || field === "installed");
    const from = localFlag ? localPluginFlag(before, field) : before[field];
    const to = localFlag ? localPluginFlag(after, field) : after[field];
    if (from === to) continue;
    if (from === null || to === null ||
        (field === "scope" && (before.scope === "unknown" || after.scope === "unknown"))) {
      unknown.add(`${field.toUpperCase()}_NOT_COMPARABLE`);
      lostEvidence ||= to === null || to === "unknown";
    } else {
      reasons.push(reason);
    }
  }

  const observedBefore = before.content;
  const observedAfter = after.content;
  const compatible = observedBefore.digest !== null && observedAfter.digest !== null
    && observedBefore.coverage === observedAfter.coverage && observedBefore.coverage !== "unknown"
    && before.source === after.source && before.scope === after.scope
    && (before.kind !== "plugin" || ((before.scope !== "unknown" || cachedOnly(before) && cachedOnly(after))
      && observedBefore.fileSetDigest !== undefined && observedAfter.fileSetDigest !== undefined
      && observedBefore.ruleVersion !== undefined && observedBefore.ruleVersion === observedAfter.ruleVersion));
  if (versionsChanged && observedBefore.digest !== null && observedAfter.digest !== null) {
    // The files belong to different sets of versions, so comparing them would only repeat this change.
  } else if (!compatible) {
    (withoutContent(before) && withoutContent(after) ? limits : unknown).add("CONTENT_NOT_COMPARABLE");
    lostEvidence ||= observedBefore.digest !== null;
  } else if (observedBefore.fileSetDigest !== observedAfter.fileSetDigest) {
    reasons.push("CONTENT_FILE_SET_CHANGED");
    unknown.add("CONTENT_NOT_COMPARABLE");
  } else if (observedBefore.digest !== observedAfter.digest) {
    reasons.push("CONTENT_CHANGED");
  } else if (observedAfter.coverage === "partial") {
    limits.add("CONTENT_PARTIALLY_OBSERVED");
  }
  if (before.verified === true && (reasons.length > 0 || lostEvidence)) {
    reasons.push("PREVIOUS_VERIFICATION_STALE");
  }
  return reasons;
}

function observationKey(item: Observation): string {
  return JSON.stringify([observationGroup(item), item.id]);
}

function method(snapshot: Snapshot, provider: ProviderId, kind: Observation["kind"]) {
  const version = snapshot.adapterVersions[provider];
  // P8 changed the plugin method for these providers while retaining their runtime method.
  return kind === "runtime" && version === "2" && (provider === "codex" || provider === "claude-code") ? "1" : version;
}

function observationGroup(item: Observation) {
  return `${item.provider}/${item.embeddedOnly ? "embedded-runtime" : item.kind}`;
}

function groupBy<T, Key>(values: Iterable<T>, key: (value: T) => Key): Map<Key, T[]> {
  const result = new Map<Key, T[]>();
  for (const value of values) {
    const group = result.get(key(value));
    if (group) group.push(value);
    else result.set(key(value), [value]);
  }
  return result;
}

function compareExtensions(before: Snapshot, after: Snapshot, unknown: Set<string>, limits: Set<string>): Change[] {
  const leftSources = new Map(before.inventory.extensionSources?.map(row => [extensionSourceKey(row), row]));
  const rightSources = new Map(after.inventory.extensionSources?.map(row => [extensionSourceKey(row), row]));
  const comparable = new Set<string>();
  const [leftContent, rightContent] = [before.inventory.extensionContent, after.inventory.extensionContent];
  const keyed = leftContent !== undefined && leftContent.method === rightContent?.method && leftContent.keyId === rightContent.keyId;
  for (const key of new Set([...leftSources.keys(), ...rightSources.keys()])) {
    const left = leftSources.get(key);
    const right = rightSources.get(key);
    const sameMethod = before.toolVersion === after.toolVersion && left !== undefined && left.method === right?.method;
    if (sameMethod && left.coverage === "complete" && right?.coverage === "complete") {
      comparable.add(key);
    } else if (sameMethod && left.unresolved && right?.unresolved
      && JSON.stringify(left.unresolved) === JSON.stringify(right.unresolved)) {
      // Nothing outside the same unread locations is hidden on either side, so the remaining rows can be compared.
      comparable.add(key);
      const unavailable = [left, right].some(source => source.reason === "EXTENSION_SOURCE_UNAVAILABLE");
      (unavailable ? unknown : limits).add("EXTENSION_SOURCE_PARTIALLY_OBSERVED");
    } else {
      unknown.add("EXTENSION_SOURCE_NOT_COMPARABLE");
    }
  }

  const keyFor = (row: Observation) => JSON.stringify([extensionSourceKey(row), row.id]);
  const leftRows = groupBy(before.inventory.observations.filter(row => isExtensionKind(row.kind)), keyFor);
  const rightRows = groupBy(after.inventory.observations.filter(row => isExtensionKind(row.kind)), keyFor);
  const changes: Change[] = [];
  for (const key of new Set([...leftRows.keys(), ...rightRows.keys()])) {
    const previous = leftRows.get(key) ?? [];
    const current = rightRows.get(key) ?? [];
    const row = (current[0] ?? previous[0])!;
    if (!comparable.has(extensionSourceKey(row)) || previous.length > 1 || current.length > 1) {
      unknown.add("EXTENSION_SOURCE_NOT_COMPARABLE");
      continue;
    }
    if (previous[0] && current[0]) {
      if (!keyed) {
        // Earlier snapshots recorded no content. A key that could not be used is a gap of its own.
        const unusable = [before, after].some(({ inventory }) => inventory.extensionContent || inventory.reasons.includes(contentKeyReason));
        if (unusable) unknown.add("EXTENSION_CONTENT_NOT_COMPARABLE");
        else limits.add("EXTENSION_CONTENT_NOT_OBSERVED");
      } else if (previous[0].content.digest === null || current[0].content.digest === null) {
        unknown.add("EXTENSION_CONTENT_NOT_COMPARABLE");
      } else {
        if (row.kind === "skill") limits.add("SKILL_FILES_NOT_OBSERVED");
        if (previous[0].content.digest !== current[0].content.digest) {
          changes.push({ provider: row.provider, kind: row.kind, id: row.id, before: previous[0], after: current[0], reasons: ["CONTENT_CHANGED"] });
        }
      }
      continue;
    }
    changes.push({
      provider: row.provider, kind: row.kind, id: row.id,
      before: previous[0] ?? null, after: current[0] ?? null,
      reasons: [previous.length ? "OBSERVATION_REMOVED" : "OBSERVATION_ADDED"],
    });
  }
  return changes;
}

const sharedPluginSettingsGaps = new Set([
  "PLUGIN_SETTINGS_UNAVAILABLE", "PLUGIN_SETTINGS_LIMIT", "UNSUPPORTED_PLUGIN_ID",
]);
const pluginReadGaps = {
  codex: new Set(["CODEX_CACHE_UNAVAILABLE", "CODEX_PLUGIN_LIMIT"]),
  "claude-code": new Set([
    "CLAUDE_PLUGIN_INDEX_UNAVAILABLE", "CLAUDE_PLUGIN_INDEX_UNSUPPORTED", "CLAUDE_PLUGIN_INDEX_LIMIT",
    "CLAUDE_PLUGIN_RECORD_INVALID", "CLAUDE_PLUGIN_PROJECT_UNKNOWN",
  ]),
};
const pluginSettingsGaps = {
  codex: new Set([
    "CODEX_CONFIG_UNAVAILABLE", "CODEX_PROJECT_CONFIG_UNAVAILABLE", "CODEX_PLUGIN_CONFIG_UNKNOWN",
  ]),
  "claude-code": new Set(["CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE", "CLAUDE_PLUGIN_CONFIG_UNKNOWN"]),
};
const ambiguousPlugin = new Set([
  "MULTIPLE_INSTALL_RECORDS", "MULTIPLE_CACHED_VERSIONS", "CODEX_PROJECT_TRUST_UNCONFIRMED",
]);
const vendorPluginGaps = new Set([
  "VENDOR_PLUGIN_PARTIAL", "VENDOR_PLUGIN_DUPLICATE", "VENDOR_PLUGIN_SCOPE_AMBIGUOUS",
  "VENDOR_PLUGIN_PROJECT_UNOBSERVED", "VENDOR_PLUGIN_LIMIT",
]);

function pluginScopeObservable(snapshot: Snapshot, item: Observation): boolean {
  if (item.scope === "unknown" || item.reasons.some(reason => ambiguousPlugin.has(reason))) return false;
  const provider = item.provider;
  if (provider !== "codex" && provider !== "claude-code") return snapshot.inventory.coverage === "complete";
  const prefix = provider === "codex" ? "CODEX_" : "CLAUDE_";
  for (const reason of snapshot.inventory.reasons) {
    if (pluginReadGaps[provider].has(reason)) return false;
    if (localPluginFlag(item, "installed") === true) continue;
    if (pluginSettingsGaps[provider].has(reason) || sharedPluginSettingsGaps.has(reason)
      || (reason.startsWith(prefix) && sharedPluginSettingsGaps.has(reason.slice(prefix.length)))) return false;
  }
  return true;
}

function pathObservable(snapshot: Snapshot): boolean {
  return !snapshot.inventory.reasons.some(reason => reason === "PATH_CANDIDATE_UNREADABLE" || reason === "PATH_ENTRY_UNOBSERVED");
}

/** Whether an observation missing from this snapshot was absent, rather than hidden by a scan gap. */
function absenceObservable(snapshot: Snapshot, item: Observation): boolean {
  const { coverage, reasons } = snapshot.inventory;
  if (coverage === "complete") return true;
  if (item.kind === "runtime") return pathObservable(snapshot);
  const provider = item.provider;
  if (item.kind !== "plugin" || (provider !== "codex" && provider !== "claude-code")) return false;
  const prefix = provider === "codex" ? "CODEX_" : "CLAUDE_";
  return !reasons.some(reason => {
    // These entries keep their row or can never match a supported plugin ID.
    if (reason.endsWith("_PLUGIN_CONFIG_UNKNOWN") || reason.endsWith("UNSUPPORTED_PLUGIN_ID")) return false;
    return pluginReadGaps[provider].has(reason) || pluginSettingsGaps[provider].has(reason)
      || sharedPluginSettingsGaps.has(reason)
      || (reason.startsWith(prefix) && sharedPluginSettingsGaps.has(reason.slice(prefix.length)));
  });
}

// These are compared on their own or leave the plugin and CLI lists complete.
const separateReasons = new Set<string>([
  "MULTIPLE_RUNTIME_CANDIDATES", "PLUGIN_MANIFEST_VERSION_CONFLICT", ...extensionSourceReasons, contentGapReason, contentKeyReason, ...desktopGapReasons,
]);

/** Whether the inventory is incomplete only because local files never prove some installations. */
function completeByDesign({ inventory }: Snapshot): boolean {
  return inventory.coverage === "complete" || inventory.coverage === "partial" && inventory.reasons.every(reason =>
    separateReasons.has(reason) || reason.startsWith("EXECUTABLE_") || reason.startsWith("VENDOR_PLUGIN_"));
}

export function compareSnapshots(before: Snapshot, after: Snapshot): Comparison {
  if (before.inventory.projectId !== after.inventory.projectId) {
    return { result: "invalid", reasons: ["PROJECT_SCOPE_MISMATCH"], unknown: [], limits: [], changes: [] };
  }

  const unknown = new Set<string>();
  const limits = new Set<string>();
  const changes = compareExtensions(before, after, unknown, limits);
  const desktopChanges = compareDesktop(before, after, unknown);
  const beforeObservations = before.inventory.observations.filter(row => !isExtensionKind(row.kind));
  const afterObservations = after.inventory.observations.filter(row => !isExtensionKind(row.kind));
  const left = groupBy(beforeObservations, observationKey);
  const right = groupBy(afterObservations, observationKey);
  const additions: Observation[] = [];
  const removals: Observation[] = [];
  const incomparableGroups = new Set<string>();
  const complete = before.inventory.coverage === "complete" && after.inventory.coverage === "complete";
  if (!complete) (completeByDesign(before) && completeByDesign(after) ? limits : unknown).add("INVENTORY_INCOMPLETE");
  const sameMethod = before.toolVersion === after.toolVersion;
  const previousVendorProviders = before.inventory.vendorProviders ?? [];
  const currentVendorProviders = after.inventory.vendorProviders ?? [];
  if (previousVendorProviders.length !== currentVendorProviders.length
    || previousVendorProviders.some(provider => !currentVendorProviders.includes(provider))
    || [...before.inventory.reasons, ...after.inventory.reasons].some(reason => vendorPluginGaps.has(reason))) {
    unknown.add("VENDOR_PLUGIN_EVIDENCE_NOT_COMPARABLE");
  }

  function add(previous: Observation | null, current: Observation | null, reasons: string[]) {
    const item = current ?? previous;
    if (!item || !reasons.length) return undefined;
    const change: Change = {
      provider: item.provider, kind: item.kind, id: item.id, reasons, before: previous, after: current,
    };
    changes.push(change);
    return change;
  }

  function addRuntimeEvidence(previous: Observation, current: Observation, reasons: string[]) {
    let change = changes.find(item => item.before === previous && item.after === current);
    if (change) change.reasons.push(...reasons);
    else if (previous.id === current.id) change = add(previous, current, reasons);
    if (change && previous.verified === true && !change.reasons.includes("PREVIOUS_VERIFICATION_STALE")) {
      change.reasons.push("PREVIOUS_VERIFICATION_STALE");
    }
    return change;
  }

  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const previous = left.get(key) ?? [];
    const current = right.get(key) ?? [];
    const item = current[0] ?? previous[0]!;
    const provider = item.provider;
    if (!sameMethod || method(before, provider, item.kind) !== method(after, provider, item.kind)) {
      unknown.add("OBSERVATION_METHOD_CHANGED");
      incomparableGroups.add(observationGroup(item));
      if (previous.length === 1 && previous[0]?.verified === true) {
        add(previous[0], current.length === 1 ? current[0]! : null, ["PREVIOUS_VERIFICATION_STALE"]);
      }
      continue;
    }
    if (previous.length > 1 || current.length > 1) {
      unknown.add("AMBIGUOUS_OBSERVATION_ID");
      incomparableGroups.add(observationGroup(item));
      continue;
    }
    if (!previous[0]) additions.push(current[0]!);
    else if (!current[0]) removals.push(previous[0]);
    else add(previous[0], current[0], compareObservation(previous[0], current[0], unknown, limits));
  }

  const matched = new Set<Observation>();
  const unconfirmedPresence: UnconfirmedPresence[] = [];

  function leaveUnconfirmed(item: Observation, observedIn: UnconfirmedPresence["observedIn"], reason: string) {
    unknown.add(reason);
    unconfirmedPresence.push({ provider: item.provider, kind: item.kind, id: item.id, observedIn });
  }

  // The same plugin seen without a scope on either side may only have moved between sources.
  function scopeUnresolved(item: Observation, counterparts: Observation[] | undefined) {
    return unresolvedScope.has(item) || item.kind === "plugin" && item.logicalId !== undefined && !!counterparts?.length
      && (item.scope === "unknown" || counterparts.some(other => other.scope === "unknown"));
  }
  const added = new Set(additions);
  const unresolvedScope = new Set<Observation>();

  function addReplacement(previous: Observation, current: Observation) {
    matched.add(previous);
    matched.add(current);
    const reasons = compareObservation(previous, current, unknown, limits);
    if (previous.kind === "runtime") reasons.unshift("RUNTIME_CANDIDATE_REPLACED");
    if (previous.verified === true && !reasons.includes("PREVIOUS_VERIFICATION_STALE")) {
      reasons.push("PREVIOUS_VERIFICATION_STALE");
    }
    add(previous, current, reasons);
  }

  const logicalKey = (item: Observation) => JSON.stringify([item.provider, item.kind, item.logicalId]);
  const logicalBefore = groupBy(beforeObservations.filter(item => item.logicalId), logicalKey);
  const logicalAfter = groupBy(afterObservations.filter(item => item.logicalId), logicalKey);
  for (const previous of removals) {
    if (!previous.logicalId || previous.embeddedOnly || incomparableGroups.has(observationGroup(previous))) continue;
    const key = logicalKey(previous);
    const candidates = logicalAfter.get(key) ?? [];
    if (logicalBefore.get(key)?.length !== 1 || candidates.length !== 1) continue;
    const current = candidates[0]!;
    if (!added.has(current) || current.embeddedOnly || isVendorOnly(previous) || isVendorOnly(current)) continue;
    if (previous.kind === "plugin" && previous.scope !== current.scope &&
      ((localPluginFlag(previous, "installed") === true) !== (localPluginFlag(current, "installed") === true)
        || !pluginScopeObservable(before, previous) || !pluginScopeObservable(after, current))) {
      unknown.add("SCOPE_NOT_COMPARABLE");
      unresolvedScope.add(previous).add(current);
      continue;
    }
    addReplacement(previous, current);
  }

  const runtimeGroup = (item: Observation) => item.provider;
  const previousRuntimes = groupBy(beforeObservations.filter(isPathRuntime), runtimeGroup);
  const currentRuntimes = groupBy(afterObservations.filter(isPathRuntime), runtimeGroup);
  const pathsObservable = pathObservable(before) && pathObservable(after);
  for (const previous of removals) {
    if (!isPathRuntime(previous) || matched.has(previous) || incomparableGroups.has(observationGroup(previous))) continue;
    const current = currentRuntimes.get(previous.provider)?.[0];
    if (previousRuntimes.get(previous.provider)?.length !== 1 ||
        currentRuntimes.get(previous.provider)?.length !== 1 || !current ||
        !added.has(current) || matched.has(current)) continue;
    if (!pathsObservable) continue;
    addReplacement(previous, current);
  }

  if (pathsObservable) {
    for (const [provider, previous] of previousRuntimes) {
      const current = currentRuntimes.get(provider);
      if (incomparableGroups.has(`${provider}/runtime`) || !current?.length) continue;
      // Each discovery array preserves the order of its absolute PATH entries.
      const from = previous.map(item => item.id);
      const to = current.map(item => item.id);
      const candidates = new Set(from);
      const sameMembership = to.length === from.length && to.every(id => candidates.has(id));
      const samePriority = to[0] === from[0] && (!sameMembership || to.every((id, index) => id === from[index]));
      if (samePriority) continue;
      const existing = changes.find(change => change.before === previous[0] && change.after === current[0]);
      const reasons = [
        "RUNTIME_PRIORITY_CHANGED",
        ...(previous.some(item => item.verified === true) ? ["PREVIOUS_VERIFICATION_STALE"] : []),
      ];
      const candidateOrder = { before: from, after: to };
      if (existing) {
        existing.reasons = [...new Set([...existing.reasons, ...reasons])];
        existing.candidateOrder = candidateOrder;
      } else {
        changes.push({
          provider, kind: "runtime", id: current[0]!.id, before: previous[0]!, after: current[0]!,
          reasons, candidateOrder,
        });
      }
    }
  }

  for (const item of removals) {
    if (matched.has(item)) continue;
    if (item.embeddedOnly) {
      unknown.add("EMBEDDED_RUNTIME_NOT_COMPARABLE");
      continue;
    }
    if (isVendorOnly(item) || (logicalAfter.get(logicalKey(item)) ?? []).some(isVendorOnly)) {
      unknown.add("VENDOR_PLUGIN_EVIDENCE_NOT_COMPARABLE");
      continue;
    }
    if (incomparableGroups.has(observationGroup(item))) {
      if (item.verified === true) add(item, null, ["PREVIOUS_VERIFICATION_STALE"]);
    } else if (scopeUnresolved(item, logicalAfter.get(logicalKey(item)))) {
      leaveUnconfirmed(item, "before", "SCOPE_NOT_COMPARABLE");
      if (item.verified === true) add(item, null, ["PREVIOUS_VERIFICATION_STALE"]);
    } else if (absenceObservable(after, item)) {
      add(item, null, item.verified === true
        ? ["OBSERVATION_REMOVED", "PREVIOUS_VERIFICATION_STALE"]
        : ["OBSERVATION_REMOVED"]);
    } else {
      leaveUnconfirmed(item, "before", "OBSERVATION_PRESENCE_NOT_COMPARABLE");
      if (item.verified === true) add(item, null, ["PREVIOUS_VERIFICATION_STALE"]);
    }
  }

  for (const item of additions) {
    if (matched.has(item)) continue;
    if (item.embeddedOnly) {
      unknown.add("EMBEDDED_RUNTIME_NOT_COMPARABLE");
      continue;
    }
    if (isVendorOnly(item) || (logicalBefore.get(logicalKey(item)) ?? []).some(isVendorOnly)) {
      unknown.add("VENDOR_PLUGIN_EVIDENCE_NOT_COMPARABLE");
      continue;
    }
    if (incomparableGroups.has(observationGroup(item))) continue;
    if (scopeUnresolved(item, logicalBefore.get(logicalKey(item)))) {
      leaveUnconfirmed(item, "after", "SCOPE_NOT_COMPARABLE");
    } else if (absenceObservable(before, item)) add(null, item, ["OBSERVATION_ADDED"]);
    else leaveUnconfirmed(item, "after", "OBSERVATION_PRESENCE_NOT_COMPARABLE");
  }

  const installationChanges: InstallationChange[] = [];
  const previousInstallations = new Map(before.inventory.installations?.map(row => [row.provider, row]));
  const currentInstallations = new Map(after.inventory.installations?.map(row => [row.provider, row]));
  for (const provider of new Set([...previousInstallations.keys(), ...currentInstallations.keys()])) {
    const previous = previousInstallations.get(provider);
    const current = currentInstallations.get(provider);
    if (!sameMethod || method(before, provider, "runtime") !== method(after, provider, "runtime")
      || (previous && current && previous.method !== current.method)) {
      unknown.add("OBSERVATION_METHOD_CHANGED");
      continue;
    }
    const reasons = compareInstallation(previous, current, unknown);
    if (!reasons.length || !previous || !current) continue;
    const previousRuntime = previousRuntimes.get(provider)?.find(row => row.id === previous.candidateId);
    const currentRuntime = currentRuntimes.get(provider)?.find(row => row.id === current.candidateId);
    if (!previousRuntime || !currentRuntime) {
      installationChanges.push({ provider, before: previous, after: current, reasons });
      continue;
    }
    const change = addRuntimeEvidence(previousRuntime, currentRuntime, reasons);
    if (!change) {
      installationChanges.push({ provider, before: previous, after: current, reasons });
      continue;
    }
    change.installation = { before: previous, after: current };
  }

  if (before.inventory.executables !== undefined || after.inventory.executables !== undefined) {
    const previousEvidence = new Map(before.inventory.executables?.map(row => [row.candidateId, row]));
    const currentEvidence = new Map(after.inventory.executables?.map(row => [row.candidateId, row]));
    const previousCandidates = new Map(beforeObservations.filter(row => row.kind === "runtime").map(row => [row.id, row]));
    const currentCandidates = new Map(afterObservations.filter(row => row.kind === "runtime").map(row => [row.id, row]));
    if (!previousEvidence.size || !currentEvidence.size || [...before.inventory.reasons, ...after.inventory.reasons].some(
      reason => reason === "EXECUTABLE_CANDIDATE_UNMATCHED" || reason === "EXECUTABLE_PROVIDER_MISMATCH",
    )) unknown.add("EXECUTABLE_VERSION_NOT_COMPARABLE");
    for (const id of new Set([...previousEvidence.keys(), ...currentEvidence.keys()])) {
      const previous = previousEvidence.get(id);
      const current = currentEvidence.get(id);
      const previousRuntime = previousCandidates.get(id);
      const currentRuntime = currentCandidates.get(id);
      if (!sameMethod || !previous || !current || !previousRuntime || !currentRuntime
        || previous.provider !== current.provider || previousRuntime.provider !== previous.provider
        || currentRuntime.provider !== current.provider
        || previousRuntime.embeddedOnly !== currentRuntime.embeddedOnly || previousRuntime.scope !== currentRuntime.scope
        || method(before, previous.provider, "runtime") !== method(after, current.provider, "runtime")) {
        unknown.add("EXECUTABLE_VERSION_NOT_COMPARABLE");
      } else if (previous.version !== current.version) {
        const change = addRuntimeEvidence(previousRuntime, currentRuntime, ["EXECUTABLE_VERSION_CHANGED"]);
        if (change) change.executable = { before: previous, after: current };
      }
    }
  }

  changes.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const change of changes) {
    if (change.before) change.before = semanticObservation(change.before);
    if (change.after) change.after = semanticObservation(change.after);
  }
  const detectedChanges = [...changes, ...installationChanges, ...desktopChanges];
  return {
    result: detectedChanges.length > 0 ? "changed" : unknown.size > 0 ? "unknown" : "success",
    reasons: [...new Set(detectedChanges.flatMap(change => change.reasons))].sort(),
    unknown: [...new Set([...unknown, ...limits])].sort(),
    limits: [...limits].filter(code => !unknown.has(code)).sort(),
    changes,
    ...(installationChanges.length > 0 ? { installationChanges } : {}),
    ...(desktopChanges.length > 0 ? { desktopChanges } : {}),
    ...(unconfirmedPresence.length > 0 ? { unconfirmedPresence } : {}),
  };
}
