import { desktopGapReasons, exitCodes, interruptedIntegrityReasons } from "../domain/model";
import type { DesktopApp, Envelope, InstallationObservation, IntegrityStats, Inventory, Result } from "../domain/model";

export function emit(response: Envelope, json: boolean, lines: readonly string[] = []): number {
  if (json) {
    console.log(JSON.stringify(response));
  } else {
    const output = lines.length ? lines : response.reasons;
    for (const line of output) console.log(line);
  }
  return exitCodes[response.result];
}

/** Local names come from configuration files, so control and separator characters are removed. */
export function printable(name: string, limit = 120): string {
  return name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, limit);
}

export function errorResponse(reason: string, json: boolean, result: Result = "invalid"): number {
  return emit({ schemaVersion: 1, result, reasons: [reason], scope: { projectId: null }, unknown: [], data: null }, json);
}

const resultPriority: Record<Result, number> = { conflict: 4, invalid: 3, changed: 2, unknown: 1, success: 0 };

export function mergeResults(left: Result, right: Result): Result {
  return resultPriority[left] >= resultPriority[right] ? left : right;
}

export function formatInstallation(row: InstallationObservation): string {
  const version = row.executableVersion ?? "unobserved";
  const receipt = row.receiptVersion ?? "unobserved";
  const pending = row.pending === undefined ? "unobserved" : String(row.pending);
  const receiptSource = row.receiptVersion === undefined ? "" : row.receiptSource === "manager" ? " (local receipt)" : " (supplied)";
  const pendingSource = row.pending === undefined ? "" : row.pendingSource === "manager" ? " (local marker)" : " (supplied)";
  return `  ${row.provider} installation · executable ${version} · receipt ${receipt}${receiptSource} · pending ${pending}${pendingSource}`;
}

export function formatDesktopApp(app: DesktopApp): string {
  const name = app.provider === "codex" ? "ChatGPT" : "Claude";
  const candidates = app.candidateIds.length
    ? ` · executable candidates ${app.candidateIds.map((id) => id.slice(0, 10)).join(", ")}` : "";
  return `  ${name} Desktop · app version ${app.version ?? "unobserved"} · ${app.location}${candidates}`;
}

export function summarizeIntegrity(inventory: Inventory): IntegrityStats {
  const summary: IntegrityStats = { inspected: 0, hashed: 0, reused: 0, excluded: 0, manifestReads: 0, reasons: [] };
  const reasons = new Set(inventory.integrityReasons);
  for (const row of inventory.observations) {
    const stats = row.content.integrity;
    if (!stats) continue;
    summary.inspected += stats.inspected;
    summary.hashed += stats.hashed;
    summary.reused += stats.reused;
    summary.excluded += stats.excluded;
    summary.manifestReads += stats.manifestReads;
    for (const reason of stats.reasons) reasons.add(reason);
  }
  summary.reasons = [...reasons].sort();
  return summary;
}

export function formatIntegrity(stats: IntegrityStats, reuse: boolean): string[] {
  return [
    `  Plugin fingerprints · inspected ${stats.inspected} · hashed ${stats.hashed} · reused ${stats.reused} · excluded ${stats.excluded} · manifest reads ${stats.manifestReads}`,
    ...(reuse ? ["  Reuse depends on unchanged file metadata. Fingerprints cover only the selected files."] : []),
    ...stats.reasons.map(reason => `  ${reason}`),
  ];
}

export function inventoryResult(inventory: Inventory): "success" | "unknown" {
  if (inventory.coverage !== "complete" || inventory.installations?.some((row) => row.reasons.length > 0) ||
      inventory.reasons.some((reason) => reason.startsWith("VENDOR_PLUGIN_") ||
        desktopGapReasons.some((code) => code === reason) ||
        reason === "PLUGIN_MANIFEST_VERSION_CONFLICT" ||
        reason === "EXECUTABLE_CANDIDATE_UNMATCHED" || reason === "EXECUTABLE_PROVIDER_MISMATCH" ||
        reason === "EXECUTABLE_PACKAGE_VERSION_MISMATCH") ||
      interruptedIntegrityReasons(inventory).length > 0 ||
      inventory.extensionSources?.some((source) => source.coverage !== "complete")) return "unknown";
  return "success";
}
