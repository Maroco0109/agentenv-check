#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { version } from "../../package.json";
import type { Observation } from "../domain/model";
import { canonicalProject, discover, InvalidProjectError } from "../discovery/inventory";

import { cachedVersionLabel, interruptedIntegrityReasons, isExtensionKind, projectIdentity } from "../domain/model";
import { StorageError } from "../storage/files";
import { verifyInstallation } from "../release/verify-install";
import { EvidenceError, readEvidence } from "../providers/evidence";
import { evidenceFlags, parseArgs } from "./args";
import { history, loadIntegrityIndex } from "./history";
import { emit, errorResponse, formatDesktopApp, formatInstallation, formatIntegrity, inventoryResult, printable, summarizeIntegrity } from "./output";

const help = `Usage: agentenv-check [--help | --version]
       agentenv-check doctor [--evidence-stdin] [--harnessctl-readonly] [--reuse-integrity LABEL] [--project DIR] [--local-names | --json]
       agentenv-check doctor --verify [--json]
       agentenv-check snapshot save [LABEL] [--evidence-stdin] [--harnessctl-readonly] [--reuse-integrity LABEL] [--integrity-cache] [--project DIR] [--json]
       agentenv-check snapshot list [--project DIR] [--json]
       agentenv-check diff [BEFORE AFTER] [--project DIR] [--local-names | --json]
       agentenv-check report --from BEFORE --to AFTER [--project DIR] [--local-names | --json]

  doctor                Inspect installed agents and extensions
  snapshot              Save the current state, or list the saved snapshots. LABEL defaults to the date and time
  diff                  Compare two snapshots, or the latest two without labels
  report                Compare two snapshots, counting unverified session execution as missing
  --verify              Check the running file against its build manifest
  --local-names         Show names, and changed plugin files in diff and report, in this terminal
  --evidence-stdin      Read up to 512 KiB of JSON installation, executable, or installed-list observations
  --harnessctl-readonly Read fixed local OMX receipt and interruption records
  --reuse-integrity     Reuse a saved plugin file hash index from this project
  --integrity-cache     Include a bounded plugin file hash index in the new snapshot
  --help                Show this help
  --version             Show the CLI version`;

const providerLabels = { codex: "Codex", "claude-code": "Claude Code", omx: "OMX", omc: "OMC", gemini: "Gemini", hermes: "Hermes" };

function formatObservation(item: Observation, names?: ReadonlyMap<string, string>, executableVersion?: string): string {
  const label = `${providerLabels[item.provider]} ${item.kind} [${item.id.slice(0, 10)}]`;
  const name = printable(names?.get(item.id) ?? "");
  if (item.kind === "runtime") {
    const origin = item.embeddedOnly ? "Desktop embedded" : "PATH";
    const tag = item.source === "hermes-project" ? ` · source tag ${item.sourceTag ?? "unobserved"}` : "";
    return `  ${label}  ${origin} · static version ${item.version ?? "unobserved"} · executable version ${executableVersion ?? "unobserved"} · ${item.source ?? "source unknown"}${tag}`;
  }
  if (isExtensionKind(item.kind)) {
    const status = item.kind === "skill" ? "SKILL.md present" : item.kind === "hook" ? "event configured" : "server key configured";
    return `  ${label}${name ? ` ${name}` : ""}  ${status} · ${item.scope} · ${item.source}`;
  }
  const observed = item.version ? `v${item.version}` : "version unknown";
  const evidence = item.pluginEvidence;
  const vendorActivation = evidence?.vendor && (evidence.local?.enabled === null || evidence.local === undefined);
  const activation = item.enabled === null ? "activation unknown" : vendorActivation
    ? item.enabled ? "enabled in supplied list" : "disabled in supplied list"
    : item.enabled ? "enabled in settings" : "disabled in settings";
  const fields = [observed, item.scope, item.source ?? "source unknown", activation];
  if (item.kind === "plugin") {
    fields.push(item.installed === null ? "installation unobserved"
      : evidence?.vendor?.installed ? "installed in supplied list" : "installed in local index");
    if (evidence?.vendor) fields.push(`supplied version ${evidence.vendor.version ?? "unknown"}`);
    const declarations = [
      ["Codex", evidence?.codex], ["root", evidence?.root], ["Claude", evidence?.claude],
      ["index", evidence?.index], ["folder", evidence?.folder],
    ].filter(([, value]) => value !== undefined).map(([source, value]) => `${source} ${value}`);
    if (declarations.length) fields.push(...declarations);
    if (evidence?.cached) fields.push(`cached ${evidence.cached.map(cachedVersionLabel).join(", ")}`);
  }
  return `  ${label}${name ? ` ${name}` : ""}  ${fields.join(" · ")}`;
}

function doctor(args: readonly string[]): number {
  const json = args.includes("--json");
  const parsed = parseArgs(args, {
    flags: ["--json", "--local-names", "--verify", ...evidenceFlags],
    values: ["--project", "--reuse-integrity"],
  });
  if (!parsed) return errorResponse("INVALID_ARGUMENTS", json);
  const project = parsed.values.get("--project");
  const localNames = parsed.flags.has("--local-names");
  const hasEvidence = evidenceFlags.some((flag) => parsed.flags.has(flag));
  const reuseLabel = parsed.values.get("--reuse-integrity");
  if (parsed.flags.has("--verify")) {
    if (hasEvidence || reuseLabel !== undefined || localNames) return errorResponse("INVALID_ARGUMENTS", json);
    const verified = verifyInstallation(fileURLToPath(import.meta.url), version, process.env.PATH ?? "");
    return emit({
      schemaVersion: 1, scope: { projectId: null }, result: verified.result,
      reasons: verified.reasons, unknown: ["PROVENANCE_NOT_VERIFIED", "NO_SESSION_EVIDENCE"], data: verified.data,
    }, json, verified.lines);
  }
  if (json && localNames) return errorResponse("INVALID_ARGUMENTS", json);
  const displayNames = localNames ? new Map<string, string>() : undefined;

  try {
    const selectedProject = canonicalProject(project ?? process.cwd());
    const projectId = projectIdentity(selectedProject);
    const state = { project: selectedProject };
    const inventory = discover(selectedProject, {
      displayNames, evidence: readEvidence(parsed.flags), reuseIntegrity: loadIntegrityIndex(reuseLabel, projectId, state),
    });
    const unknown = [...new Set(inventory.observations.flatMap((item) => item.reasons))].sort();
    const lines = ["Agent environment · local inventory"];
    const executableVersions = new Map(inventory.executables?.map((row) => [row.candidateId, row.version]));
    for (const { candidateId, executableVersion } of inventory.installations ?? []) {
      if (candidateId !== undefined && executableVersion !== undefined) executableVersions.set(candidateId, executableVersion);
    }
    lines.push(...(inventory.observations.length
      ? inventory.observations.map((item) => formatObservation(item, displayNames, executableVersions.get(item.id)))
      : ["  No agent runtimes or extensions found."]));
    for (const app of inventory.desktopApps ?? []) lines.push(formatDesktopApp(app));
    for (const source of inventory.extensionSources ?? []) {
      if (source.coverage === "complete") continue;
      lines.push(`  ${providerLabels[source.provider]} ${source.kind} · ${source.scope} · ${source.source} · ${source.coverage}${source.reason ? ` · ${source.reason}` : ""}`);
    }
    for (const row of inventory.installations ?? []) lines.push(formatInstallation(row));
    if (reuseLabel !== undefined || inventory.observations.some((row) => row.content.integrity !== undefined)) {
      lines.push(...formatIntegrity(summarizeIntegrity(inventory), reuseLabel !== undefined));
    }
    if (inventory.observations.length) lines.push("  Session loading and execution are unverified by this inventory.");
    for (const reason of inventory.reasons) {
      lines.push(reason === "MULTIPLE_RUNTIME_CANDIDATES"
        ? "  Multiple runtime candidates found. No executable was selected."
        : `  ${reason}`);
    }
    return emit({
      schemaVersion: 1,
      result: inventoryResult(inventory),
      reasons: [...new Set([
        ...inventory.reasons, ...interruptedIntegrityReasons(inventory),
        ...(inventory.integrityReasons ?? []),
      ])],
      scope: { projectId: inventory.projectId },
      unknown,
      data: inventory,
    }, json, lines);
  } catch (error) {
    if (error instanceof EvidenceError) return errorResponse(error.code, json);
    if (error instanceof InvalidProjectError) return errorResponse("PROJECT_UNAVAILABLE", json);
    if (reuseLabel !== undefined && error instanceof StorageError) {
      if (error.message === "STATE_HOME_OVERLAP") return errorResponse(error.message, json, "conflict");
      if (error.code === "CONFLICT") return errorResponse("SNAPSHOT_CONFLICT", json, "conflict");
      return errorResponse("SNAPSHOT_UNAVAILABLE", json);
    }
    return errorResponse("DISCOVERY_FAILED", json, "unknown");
  }
}

function main(args: readonly string[]): number {
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
    console.log(help);
    return 0;
  }
  if (args.length === 1 && args[0] === "--version") {
    console.log(version);
    return 0;
  }
  if (args[0] === "doctor") return doctor(args.slice(1));
  const command = args[0];
  if (command === "snapshot" || command === "diff" || command === "report") return history(command, args.slice(1));
  return errorResponse("INVALID_ARGUMENTS", args.includes("--json"));
}

process.exitCode = main(process.argv.slice(2));
