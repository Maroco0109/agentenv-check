import { canonicalProject, discover, InvalidProjectError } from "../discovery/inventory";
import { compareSnapshots } from "../domain/compare";
import { interruptedIntegrityReasons, projectIdentity } from "../domain/model";
import type { Inventory } from "../domain/model";
import { EvidenceError, readEvidence } from "../providers/evidence";
import { contentKey } from "../storage/content-key";
import { readDetails, saveDetails } from "../storage/details";
import type { LocalDetails } from "../storage/details";
import { isSnapshotLabel, listSnapshots, readSnapshot, saveSnapshot } from "../storage/snapshots";
import type { Snapshot } from "../storage/snapshots";
import { StorageError } from "../storage/files";
import type { StateOptions } from "../storage/files";
import { evidenceFlags, parseArgs } from "./args";
import { describe, formatComparison } from "./comparison";
import { emit, errorResponse, formatDesktopApp, formatInstallation, formatIntegrity, mergeResults, summarizeIntegrity } from "./output";

function summary(snapshot: Snapshot) {
  return { id: snapshot.id, label: snapshot.label, createdAt: snapshot.createdAt };
}

export function loadIntegrityIndex(label: string | undefined, projectId: string, state: StateOptions) {
  return label === undefined ? undefined : readSnapshot(label, projectId, state).inventory.integrityIndex ?? null;
}

function installationWarnings(snapshot: Snapshot) {
  return (snapshot.inventory.installations ?? [])
    .filter((row) => row.reasons.length > 0)
    .map(({ provider, reasons }) => ({ provider, reasons }));
}

/** The local date and time, such as 2026-12-28_17-39-33. */
export function timeLabel(now: Date): string {
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 19).replace("T", "_").replaceAll(":", "-");
}

export function saveWithTimeLabel(inventory: Inventory, state: StateOptions, now = new Date()): Snapshot {
  const label = timeLabel(now);
  for (let count = 1; ; count++) {
    try {
      return saveSnapshot(count === 1 ? label : `${label}-${count}`, inventory, state);
    } catch (error) {
      if (count === 9 || !(error instanceof StorageError) || error.message !== "STATE_FILE_EXISTS") throw error;
    }
  }
}

export function history(command: "snapshot" | "diff" | "report", args: readonly string[]): number {
  const json = args.includes("--json");
  const subcommand = command === "snapshot" ? args[0] : null;
  if (command === "snapshot" && subcommand !== "save" && subcommand !== "list") return errorResponse("INVALID_ARGUMENTS", json);
  const parsed = parseArgs(command === "snapshot" ? args.slice(1) : args, {
    flags: ["--json", ...(subcommand === "save" ? ["--integrity-cache", ...evidenceFlags] : []),
      ...(command === "snapshot" ? [] : ["--local-names"])],
    values: ["--project", ...(command === "report" ? ["--from", "--to"] : []),
      ...(subcommand === "save" ? ["--reuse-integrity"] : [])],
    positionals: command !== "report",
  });
  if (!parsed) return errorResponse("INVALID_ARGUMENTS", json);
  const localNames = parsed.flags.has("--local-names");
  if (json && localNames) return errorResponse("INVALID_ARGUMENTS", json);
  const labels = parsed.positionals;
  if (command === "report") {
    const before = parsed.values.get("--from");
    const after = parsed.values.get("--to");
    if (!before || !after) return errorResponse("INVALID_ARGUMENTS", json);
    labels.push(before, after);
  }
  const accepted = subcommand === "save" ? [0, 1] : subcommand === "list" ? [0] : [0, 2];
  if (!accepted.includes(labels.length)) return errorResponse("INVALID_ARGUMENTS", json);

  try {
    const project = canonicalProject(parsed.values.get("--project") ?? process.cwd());
    const scope = { projectId: projectIdentity(project) };
    const state = { project };
    const base = { schemaVersion: 1 as const, scope };
    if (subcommand === "save") {
      const reuseLabel = parsed.values.get("--reuse-integrity");
      const integrityCache = parsed.flags.has("--integrity-cache");
      if (labels.length && !isSnapshotLabel(labels[0])) return errorResponse("SNAPSHOT_UNAVAILABLE", json);
      const evidence = readEvidence(parsed.flags);
      const reuseIntegrity = loadIntegrityIndex(reuseLabel, scope.projectId, state);
      const details: LocalDetails = { names: new Map(), files: new Map() };
      const inventory = discover(project, {
        displayNames: details.names, pluginFiles: details.files,
        evidence, integrityCache, reuseIntegrity,
        contentKey: contentKey(scope.projectId, state),
      });
      const snapshot = labels.length ? saveSnapshot(labels[0], inventory, state) : saveWithTimeLabel(inventory, state);
      const detailsSaved = saveDetails(snapshot, details, state);
      const integrity = integrityCache || reuseLabel !== undefined ? summarizeIntegrity(snapshot.inventory) : undefined;
      const interrupted = interruptedIntegrityReasons(inventory);
      const reasons = [...new Set([...inventory.reasons, ...interrupted, ...(snapshot.inventory.integrityReasons ?? [])])].sort();
      // Plugin coverage can be partial without a reason of its own.
      const incomplete = inventory.coverage === "complete" ? [] : ["INVENTORY_INCOMPLETE"];
      const notes = [...new Set([...inventory.reasons, ...interrupted, ...(integrity?.reasons ?? []), ...incomplete])];
      return emit({
        ...base,
        // The save itself is complete. Gaps in the scan stay in the snapshot, and a comparison reports those that affect it.
        result: "success",
        reasons,
        unknown: [...new Set([...reasons, ...incomplete, ...inventory.observations.flatMap((item) => item.reasons)])].sort(),
        data: { ...summary(snapshot), ...(integrity ? { integrity } : {}), ...(detailsSaved ? {} : { localDetails: false }) },
      }, json, [
        `Saved snapshot ${snapshot.label} [${snapshot.id.slice(0, 12)}]`,
        ...(detailsSaved ? [] : ["  Local names could not be saved. Comparisons will show hashed aliases only."]),
        ...(inventory.installations ?? []).map(formatInstallation),
        ...(inventory.desktopApps ?? []).map(formatDesktopApp),
        ...(inventory.executables ?? []).map((row) =>
          `  ${row.provider} executable [${row.candidateId.slice(0, 10)}] · supplied version ${row.version}`),
        ...(integrity ? formatIntegrity({ ...integrity, reasons: [] }, reuseLabel !== undefined) : []),
        ...(notes.length ? ["  Gaps and warnings from this scan", ...notes.map((reason) => describe(reason))] : []),
      ]);
    }
    if (subcommand === "list") {
      const { snapshots, unreadable } = listSnapshots(scope.projectId, state);
      const lines = snapshots.length || unreadable.length
        ? [...snapshots.map((item) => `  ${item.label} [${item.id.slice(0, 12)}]  ${item.createdAt}`),
          ...unreadable.map((label) => `  ${label}  unreadable record`)]
        : ["  No snapshots found for this project."];
      const gaps = unreadable.length ? ["SNAPSHOT_RECORD_UNREADABLE"] : [];
      return emit({
        ...base, result: unreadable.length ? "unknown" : "success", reasons: gaps, unknown: gaps, data: snapshots.map(summary),
      }, json, ["Project snapshots", ...lines]);
    }

    const latest = labels.length ? null : listSnapshots(scope.projectId, state);
    const skipped = latest?.unreadable ?? [];
    const skippedReasons = skipped.length ? ["SNAPSHOT_RECORD_UNREADABLE"] : [];
    if (latest && latest.snapshots.length < 2) {
      return emit({
        ...base, result: "invalid", reasons: ["TWO_SNAPSHOTS_REQUIRED", ...skippedReasons], unknown: skippedReasons, data: null,
      }, json, [
        `A comparison needs two readable snapshots. This project has ${latest.snapshots.length || "none"}.`,
        "  Run snapshot save before an update and again after it.",
        ...skipped.map((label) => `  ${label}  unreadable record`),
      ]);
    }
    const [before, after] = latest ? latest.snapshots.slice(-2)
      : labels.map((label) => readSnapshot(label, scope.projectId, state));
    const comparison = compareSnapshots(before, after);
    const { changes, installationChanges, desktopChanges, unconfirmedPresence, unknown, limits, reasons, result } = comparison;
    const lines = formatComparison(before, after, comparison,
      localNames ? { before: readDetails(before, state), after: readDetails(after, state) } : undefined);
    const warnings = before.inventory.installations || after.inventory.installations
      ? { before: installationWarnings(before), after: installationWarnings(after) } : undefined;
    if (warnings) {
      for (const { provider, reasons } of warnings.before) {
        lines.push(`  Before installation warnings · ${provider} · ${reasons.join(", ")}`);
      }
      for (const { provider, reasons } of warnings.after) {
        lines.push(`  After installation warnings · ${provider} · ${reasons.join(", ")}`);
      }
    }
    for (const label of skipped) lines.push(`  Skipped the unreadable record ${label}. It may be newer than these snapshots.`);
    const session = command === "report" ? { before: "unverified", after: "unverified" } : null;
    const missing = session ? ["NO_SESSION_EVIDENCE"] : skippedReasons;
    if (session) lines.push("  Session execution is unverified for both snapshots.");
    return emit({
      ...base,
      reasons: missing.length ? [...new Set([...reasons, ...missing])].sort() : reasons,
      unknown: missing.length ? [...new Set([...unknown, ...missing])].sort() : unknown,
      // A report also covers session execution, which is never observed.
      result: missing.length ? mergeResults(result, "unknown") : result,
      data: {
        before: summary(before), after: summary(after), changes,
        ...(installationChanges ? { installationChanges } : {}),
        ...(desktopChanges ? { desktopChanges } : {}),
        ...(unconfirmedPresence ? { unconfirmedPresence } : {}),
        ...(limits.length ? { limits } : {}),
        ...(warnings ? { installationWarnings: warnings } : {}),
        ...(session ? { session } : {}),
      },
    }, json, lines);
  } catch (error) {
    if (error instanceof EvidenceError) return errorResponse(error.code, json);
    if (error instanceof InvalidProjectError) return errorResponse("PROJECT_UNAVAILABLE", json);
    if (error instanceof StorageError && error.code === "CONFLICT" && error.message === "STATE_HOME_OVERLAP") {
      return errorResponse(error.message, json, "conflict");
    }
    const code = (error as { code?: string } | null)?.code;
    if (code === "CONFLICT") return errorResponse("SNAPSHOT_CONFLICT", json, "conflict");
    if (code === "INVALID" || code === "NOT_FOUND") return errorResponse("SNAPSHOT_UNAVAILABLE", json);
    return errorResponse("HISTORY_UNAVAILABLE", json, "unknown");
  }
}
