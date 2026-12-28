import { canonicalProject, discover, InvalidProjectError } from "../discovery/inventory";
import { compareProbes } from "../probes";
import { compareSnapshots } from "../domain/compare";
import type { InstallationChange } from "../domain/compare";
import { interruptedIntegrityReasons, projectIdentity } from "../domain/model";
import { EvidenceError, readEvidence } from "../providers/evidence";
import { listSnapshots, readSnapshot, saveSnapshot } from "../storage/snapshots";
import type { Snapshot } from "../storage/snapshots";
import { StorageError } from "../storage/files";
import type { StateOptions } from "../storage/files";
import { evidenceFlags, parseArgs } from "./args";
import { emit, errorResponse, formatDesktopApp, formatInstallation, formatIntegrity, inventoryResult, mergeResults, summarizeIntegrity } from "./output";

function summary(snapshot: Snapshot) {
  return { id: snapshot.id, label: snapshot.label, createdAt: snapshot.createdAt };
}

export function loadIntegrityIndex(label: string | undefined, projectId: string, state: StateOptions) {
  return label === undefined ? undefined : readSnapshot(label, projectId, state).inventory.integrityIndex ?? null;
}

function installationSteps({ before, after, reasons }: Omit<InstallationChange, "provider">): string[] {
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
    flags: subcommand === "save" ? ["--json", "--integrity-cache", ...evidenceFlags] : ["--json"],
    values: ["--project", ...(command === "report" ? ["--from", "--to"] : []),
      ...(subcommand === "save" ? ["--reuse-integrity"] : [])],
    positionals: command !== "report",
  });
  if (!parsed) return errorResponse("INVALID_ARGUMENTS", json);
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
      const inventory = discover(project, {
        evidence: readEvidence(parsed.flags), integrityCache,
        reuseIntegrity: loadIntegrityIndex(reuseLabel, scope.projectId, state),
      });
      const snapshot = saveSnapshot(labels[0], inventory, state);
      const integrity = integrityCache || reuseLabel !== undefined ? summarizeIntegrity(snapshot.inventory) : undefined;
      const interrupted = interruptedIntegrityReasons(inventory);
      return emit({
        ...base,
        result: inventoryResult(inventory),
        reasons: [...new Set([...inventory.reasons, ...interrupted, ...(snapshot.inventory.integrityReasons ?? [])])].sort(),
        unknown: [...new Set(inventory.observations.flatMap((item) => item.reasons))].sort(),
        data: { ...summary(snapshot), ...(integrity ? { integrity } : {}) },
      }, json, [
        `Saved snapshot ${snapshot.label} [${snapshot.id.slice(0, 12)}]`,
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
    const { changes, installationChanges, desktopChanges, unconfirmedPresence, unknown, reasons, result } = compareSnapshots(before, after);
    const lines = [`Snapshot comparison · ${before.label} → ${after.label}`];
    for (const item of changes) {
      const step = `${item.before?.version ?? "unknown"} → ${item.after?.version ?? "unknown"}`;
      const installation = item.installation ? installationSteps({ ...item.installation, reasons: item.reasons }) : [];
      const executable = item.executable ? [`executable ${item.executable.before.version} → ${item.executable.after.version}`] : [];
      const tag = item.reasons.includes("SOURCE_TAG_CHANGED")
        ? [`source tag ${item.before?.sourceTag} → ${item.after?.sourceTag}`] : [];
      const kind = item.before?.embeddedOnly || item.after?.embeddedOnly ? "Desktop embedded runtime" : item.kind;
      lines.push(`  ${item.provider} ${kind} [${item.id.slice(0, 10)}]  ${[step, ...installation, ...executable, ...tag].join(" · ")}  ${item.reasons.join(", ")}`);
    }
    for (const item of installationChanges ?? []) {
      lines.push(`  ${item.provider} installation  ${installationSteps(item).join(" · ")}  ${item.reasons.join(", ")}`);
    }
    for (const item of desktopChanges ?? []) {
      const name = item.provider === "codex" ? "ChatGPT" : "Claude";
      lines.push(`  ${name} Desktop · ${item.location} · app version ${item.before.version} → ${item.after.version}  ${item.reasons.join(", ")}`);
    }
    if (changes.length === 0 && !installationChanges?.length && !desktopChanges?.length) {
      lines.push(unknown.length ? "  No confirmed changes. Some evidence could not be compared." : "  No comparable changes found.");
    }
    for (const item of unconfirmedPresence ?? []) {
      lines.push(`  ${item.provider} ${item.kind} [${item.id.slice(0, 10)}]  observed only in ${item.observedIn === "before" ? before.label : after.label} · unconfirmed`);
    }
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
    lines.push(...[...new Set([...reasons, ...unknown])].map((reason) => `  ${reason}`));
    const session = command === "report" ? { before: "unverified", after: "unverified" } : null;
    const probes = session ? compareProbes(before, after, state) : null;
    if (probes) lines.push(`  ${probes.summary}`, ...probes.reasons.map((reason) => `  ${reason}`));
    if (session) lines.push("  Session execution is unverified for both snapshots.");
    return emit({
      ...base,
      reasons: probes ? [...new Set([...reasons, ...probes.reasons])].sort() : reasons,
      unknown: session ? [...new Set([...unknown, "NO_SESSION_EVIDENCE", ...(probes?.result === "unknown" ? probes.reasons : [])])].sort() : unknown,
      result: probes ? mergeResults(result, probes.result) : result,
      data: {
        before: summary(before), after: summary(after), changes,
        ...(installationChanges ? { installationChanges } : {}),
        ...(desktopChanges ? { desktopChanges } : {}),
        ...(unconfirmedPresence ? { unconfirmedPresence } : {}),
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
