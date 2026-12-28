import { canonicalProject, discover, InvalidProjectError } from "../discovery/inventory";
import { compareProbes } from "../probes";
import { compareSnapshots } from "../domain/compare";
import { interruptedIntegrityReasons, projectIdentity } from "../domain/model";
import { EvidenceError, readEvidence } from "../providers/evidence";
import { readDetails, saveDetails } from "../storage/details";
import type { LocalDetails } from "../storage/details";
import { listSnapshots, readSnapshot, saveSnapshot } from "../storage/snapshots";
import type { Snapshot } from "../storage/snapshots";
import { StorageError } from "../storage/files";
import type { StateOptions } from "../storage/files";
import { evidenceFlags, parseArgs } from "./args";
import { formatComparison } from "./comparison";
import { emit, errorResponse, formatDesktopApp, formatInstallation, formatIntegrity, inventoryResult, mergeResults, summarizeIntegrity } from "./output";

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
  const required = subcommand === "save" ? 1 : subcommand === "list" ? 0 : 2;
  if (labels.length !== required) return errorResponse("INVALID_ARGUMENTS", json);

  try {
    const project = canonicalProject(parsed.values.get("--project") ?? process.cwd());
    const scope = { projectId: projectIdentity(project) };
    const state = { project };
    const base = { schemaVersion: 1 as const, scope };
    if (subcommand === "save") {
      const reuseLabel = parsed.values.get("--reuse-integrity");
      const integrityCache = parsed.flags.has("--integrity-cache");
      const details: LocalDetails = { names: new Map(), files: new Map() };
      const inventory = discover(project, {
        displayNames: details.names, pluginFiles: details.files,
        evidence: readEvidence(parsed.flags), integrityCache,
        reuseIntegrity: loadIntegrityIndex(reuseLabel, scope.projectId, state),
      });
      const snapshot = saveSnapshot(labels[0], inventory, state);
      const detailsSaved = saveDetails(snapshot, details, state);
      const integrity = integrityCache || reuseLabel !== undefined ? summarizeIntegrity(snapshot.inventory) : undefined;
      const interrupted = interruptedIntegrityReasons(inventory);
      return emit({
        ...base,
        result: inventoryResult(inventory),
        reasons: [...new Set([...inventory.reasons, ...interrupted, ...(snapshot.inventory.integrityReasons ?? [])])].sort(),
        unknown: [...new Set(inventory.observations.flatMap((item) => item.reasons))].sort(),
        data: { ...summary(snapshot), ...(integrity ? { integrity } : {}), ...(detailsSaved ? {} : { localDetails: false }) },
      }, json, [
        `Saved snapshot ${snapshot.label} [${snapshot.id.slice(0, 12)}]`,
        ...(detailsSaved ? [] : ["  Local names could not be saved. Comparisons will show hashed aliases only."]),
        ...(inventory.installations ?? []).map(formatInstallation),
        ...(inventory.desktopApps ?? []).map(formatDesktopApp),
        ...(inventory.executables ?? []).map((row) =>
          `  ${row.provider} executable [${row.candidateId.slice(0, 10)}] · supplied version ${row.version}`),
        ...inventory.reasons,
        ...(integrity ? formatIntegrity(integrity, reuseLabel !== undefined) : []),
        ...(!integrity ? interrupted : []),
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

    const before = readSnapshot(labels[0], scope.projectId, state);
    const after = readSnapshot(labels[1], scope.projectId, state);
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
    const session = command === "report" ? { before: "unverified", after: "unverified" } : null;
    const probes = session ? compareProbes(before, after, state) : null;
    if (probes) lines.push(`  ${probes.summary}`, ...probes.reasons.map((reason) => `  ${reason}`));
    if (session) lines.push("  Session execution is unverified for both snapshots.");
    return emit({
      ...base,
      reasons: probes ? [...new Set([...reasons, ...probes.reasons])].sort() : reasons,
      unknown: session ? [...new Set([...unknown, "NO_SESSION_EVIDENCE", ...(probes?.result === "unknown" ? probes.reasons : [])])].sort() : unknown,
      // A report also covers execution evidence, so it counts the limits as missing.
      result: probes ? mergeResults(mergeResults(result, limits.length ? "unknown" : "success"), probes.result) : result,
      data: {
        before: summary(before), after: summary(after), changes,
        ...(installationChanges ? { installationChanges } : {}),
        ...(desktopChanges ? { desktopChanges } : {}),
        ...(unconfirmedPresence ? { unconfirmedPresence } : {}),
        ...(limits.length ? { limits } : {}),
        ...(warnings ? { installationWarnings: warnings } : {}),
        ...(session ? { session, probes: probes?.data } : {}),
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
