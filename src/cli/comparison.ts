import type { Change, compareSnapshots, InstallationChange } from "../domain/compare";
import type { Observation } from "../domain/model";
import { cachedVersionLabel, isExtensionKind } from "../domain/model";
import type { FileDigests, LocalDetails } from "../storage/details";
import type { Snapshot } from "../storage/snapshots";
import { printable } from "./output";

type Comparison = ReturnType<typeof compareSnapshots>;
type Details = { before: LocalDetails | null; after: LocalDetails | null };

const maxListedFiles = 20;
const descriptions: Record<string, string> = {
  AMBIGUOUS_OBSERVATION_ID: "one identifier matches several items",
  CACHED_VERSION_IN_USE_UNKNOWN: "a plugin has several cached versions, and local files do not show which one is in use",
  CONTENT_NOT_COMPARABLE: "an item has no readable version or file fingerprint, or its file set changed",
  CONTENT_PARTIALLY_OBSERVED: "fingerprints cover selected files only",
  DESKTOP_VERSION_NOT_COMPARABLE: "a desktop app version is missing on one side",
  EXTENSION_CONTENT_NOT_OBSERVED: "these snapshots were saved without fingerprints of skills, hooks, and MCP servers, so edits to them are not detected",
  EXTENSION_CONTENT_KEY_UNAVAILABLE: "the saved content key is not usable, so edits to skills, hooks, and MCP servers cannot be detected",
  EXTENSION_CONTENT_NOT_COMPARABLE: "the content of a skill, hook, or MCP server was not fingerprinted in the same way on both sides",
  EXTENSION_CONTENT_UNAVAILABLE: "a skill, hook, or MCP server could not be fingerprinted, so edits to it cannot be detected",
  EXTENSION_SOURCE_NOT_COMPARABLE: "a skill, hook, or MCP source was read differently or could not be read",
  EXTENSION_SOURCE_PARTIALLY_OBSERVED: "the same skill folders were left unread in both snapshots, so changes inside them are not detected",
  INVENTORY_INCOMPLETE: "some installation details could not be observed",
  OBSERVATION_METHOD_CHANGED: "the snapshots come from different versions of this tool",
  OBSERVATION_PRESENCE_NOT_COMPARABLE: "an item is missing on a side that had a scan gap",
  SCOPE_NOT_COMPARABLE: "an item's scope is unknown on one side",
  SKILL_FILES_NOT_OBSERVED: "only SKILL.md is compared, so edits to other files in a skill folder are not detected",
  VENDOR_PLUGIN_EVIDENCE_NOT_COMPARABLE: "the supplied plugin lists do not match in coverage",
};

export function describe(code: string, limit = false) {
  const text = limit && code === "CONTENT_NOT_COMPARABLE" ? "some items have no file fingerprint, so only their versions are compared" : descriptions[code];
  return text ? `    ${code} · ${text}` : `    ${code}`;
}

export function installationSteps({ before, after, reasons }: Omit<InstallationChange, "provider">): string[] {
  const steps: string[] = [];
  if (reasons.includes("EXECUTABLE_VERSION_CHANGED")) {
    steps.push(`executable ${before.executableVersion} → ${after.executableVersion}`);
  }
  if (reasons.includes("RECEIPT_VERSION_CHANGED")) {
    steps.push(`receipt ${before.receiptVersion} → ${after.receiptVersion}`);
  }
  if (reasons.includes("INSTALLATION_PENDING_CHANGED")) {
    steps.push(`pending ${before.pending} → ${after.pending}`);
  }
  return steps;
}

function cachedVersions({ pluginEvidence, version }: Observation): string {
  // The name of a single folder is recorded only when it is a version.
  return pluginEvidence?.cached?.map(cachedVersionLabel).join(", ") ?? pluginEvidence?.folder
    ?? (version ? `one version (manifest ${version})` : "one version");
}

function changeSteps(item: Change): string[] {
  const { before, after, reasons } = item;
  const steps: string[] = [];
  if (!before || !after) {
    const version = (after ?? before)?.version;
    const step = reasons.includes("OBSERVATION_REMOVED") ? "removed" : reasons.includes("OBSERVATION_ADDED") ? "added" : "last seen";
    steps.push(`${step}${version ? ` ${version}` : ""}`);
  } else if (reasons.includes("CACHED_VERSIONS_CHANGED")) {
    steps.push(`cached ${cachedVersions(before)} → ${cachedVersions(after)}`);
  } else if (before.pluginEvidence?.cached && after.pluginEvidence?.cached) {
    steps.push(`cached ${cachedVersions(after)}`);
  } else if (!isExtensionKind(item.kind)) {
    steps.push(`${before.version ?? "unknown"} → ${after.version ?? "unknown"}`);
  }
  if (before && after && isExtensionKind(item.kind)) steps.push(item.kind === "skill" ? "SKILL.md edited" : "definition edited");
  if (before && after) {
    const enabled = (row: Observation) => (row.pluginEvidence?.local ?? row).enabled ? "enabled" : "disabled";
    if (reasons.includes("ACTIVATION_CHANGED")) steps.push(`${enabled(before)} → ${enabled(after)}`);
    if (reasons.includes("SCOPE_CHANGED")) steps.push(`${before.scope} → ${after.scope}`);
    if (reasons.includes("SOURCE_TAG_CHANGED")) steps.push(`source tag ${before.sourceTag} → ${after.sourceTag}`);
  }
  if (item.installation) steps.push(...installationSteps({ ...item.installation, reasons }));
  if (item.executable) steps.push(`executable ${item.executable.before.version} → ${item.executable.after.version}`);
  return steps;
}

function changedFiles(before: FileDigests | undefined, after: FileDigests | undefined): string[] {
  if (!before || !after) return ["      changed files were not recorded"];
  const left = new Map(before);
  const right = new Map(after);
  const rows = [...new Set([...left.keys(), ...right.keys()])].sort().flatMap(path => {
    const mark = !left.has(path) ? "+" : !right.has(path) ? "-" : left.get(path) !== right.get(path) ? "~" : "";
    return mark ? [`      ${mark} ${printable(path, 200)}`] : [];
  });
  return rows.length > maxListedFiles
    ? [...rows.slice(0, maxListedFiles), `      and ${rows.length - maxListedFiles} more files`] : rows;
}

/** Pass details only for local terminal output. Without them, items keep their hashed aliases. */
export function formatComparison(before: Snapshot, after: Snapshot, comparison: Comparison, details?: Details): string[] {
  const { changes, installationChanges = [], desktopChanges = [], unconfirmedPresence = [], unknown, limits } = comparison;
  const lines = [`Snapshot comparison · ${before.label} → ${after.label}`];
  const alias = (id: string, previous = id) => {
    const name = details?.after?.names.get(id) ?? details?.before?.names.get(previous);
    return `${name === undefined ? "" : `${printable(name)} `}[${id.slice(0, 10)}]`;
  };
  for (const item of changes) {
    const kind = item.before?.embeddedOnly || item.after?.embeddedOnly ? "Desktop embedded runtime" : item.kind;
    lines.push(`  ${item.provider} ${kind} ${alias(item.id, item.before?.id)}  ${[...changeSteps(item), item.reasons.join(", ")].join(" · ")}`);
    if (details && item.before && item.after && !isExtensionKind(item.kind) && item.reasons.some(reason => reason === "CONTENT_CHANGED" || reason === "CONTENT_FILE_SET_CHANGED")) {
      lines.push(...changedFiles(details.before?.files.get(item.before.id), details.after?.files.get(item.after.id)));
    }
  }
  for (const item of installationChanges) {
    lines.push(`  ${item.provider} installation  ${installationSteps(item).join(" · ")}  ${item.reasons.join(", ")}`);
  }
  for (const item of desktopChanges) {
    const name = item.provider === "codex" ? "ChatGPT" : "Claude";
    lines.push(`  ${name} Desktop · ${item.location} · app version ${item.before.version} → ${item.after.version}  ${item.reasons.join(", ")}`);
  }
  if (!changes.length && !installationChanges.length && !desktopChanges.length) {
    lines.push(unknown.length > limits.length ? "  No confirmed changes. Some evidence could not be compared." : limits.length ? "  No changes found in what was compared." : "  No changes found.");
  }
  for (const item of unconfirmedPresence) {
    lines.push(`  ${item.provider} ${item.kind} ${alias(item.id)}  observed only in ${item.observedIn === "before" ? before.label : after.label} · unconfirmed`);
  }
  const gaps = unknown.filter(code => !limits.includes(code));
  if (gaps.length) lines.push("  Could not be compared", ...gaps.map(code => describe(code)));
  if (limits.length) lines.push("  Outside this comparison, the same in both snapshots", ...limits.map(code => describe(code, true)));
  if (details) {
    for (const [snapshot, saved] of [[before, details.before], [after, details.after]] as const) {
      if (!saved) lines.push(`  Local names and files are not available for ${snapshot.label}.`);
    }
  } else if (changes.length || unconfirmedPresence.length) {
    lines.push("  Add --local-names to show names and changed files in this terminal.");
  }
  return lines;
}
