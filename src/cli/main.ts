#!/usr/bin/env bun
import { fileURLToPath } from "node:url";
import { version } from "../../package.json";
import type { Observation } from "../domain/model";
import { canonicalProject, discover, InvalidProjectError } from "../discovery/inventory";

import { interruptedIntegrityReasons, isExtensionKind, projectIdentity } from "../domain/model";
import { getManagedProfile } from "../lifecycle";
import { StorageError } from "../storage/files";
import { verifyInstallation } from "../release/verify-install";
import { queryStatus } from "../providers/query";
import { EvidenceError, readEvidence } from "../providers/evidence";
import { evidenceFlags, parseArgs } from "./args";
import { history, loadIntegrityIndex } from "./history";
import { runCommand } from "./commands";
import { emit, errorResponse, formatDesktopApp, formatInstallation, formatIntegrity, inventoryResult, printable, summarizeIntegrity } from "./output";

export const help = `Usage: agentenv-check [--help | --version]
       agentenv-check doctor [--verify] [--project DIR] [--profile | --query-provider codex|claude-code] [--local-names | --json]
       agentenv-check doctor [--evidence-stdin] [--harnessctl-readonly] [--reuse-integrity LABEL] [--project DIR] [--local-names | --json]
       agentenv-check snapshot save LABEL [--evidence-stdin] [--harnessctl-readonly] [--reuse-integrity LABEL] [--integrity-cache] [--project DIR] [--json]
       agentenv-check snapshot list [--project DIR] [--json]
       agentenv-check diff BEFORE AFTER [--project DIR] [--local-names | --json]
       agentenv-check report --from BEFORE --to AFTER [--project DIR] [--local-names | --json]
       agentenv-check init [--out LABEL.json] [--providers LIST] [--project DIR] [--json]
       agentenv-check apply --plan LABEL.json [--abort-pending] [--project DIR] [--json]
       agentenv-check rollback --receipt ID [--project DIR] [--json]
       agentenv-check detach [--apply] [--project DIR] [--json]
       agentenv-check probe --provider NAME --fixture hook|self-test --snapshot LABEL [--project DIR] [--json]

  doctor               Inspect installed agents and extensions
  --local-names         Show names, and changed plugin files in diff and report, in this terminal
  --evidence-stdin      Read up to 512 KiB of JSON installation, executable, or installed-list observations
  --harnessctl-readonly Read fixed local OMX receipt and interruption records
  --reuse-integrity     Reuse a saved plugin file hash index from this project
  --integrity-cache     Include a bounded plugin file hash index in the new snapshot
  --help               Show this help
  --version            Show the CLI version`;

export { emit } from "./output";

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
  }
  return `  ${label}${name ? ` ${name}` : ""}  ${fields.join(" · ")}`;
}

function doctor(args: readonly string[]): number {
  const json = args.includes("--json");
  const parsed = parseArgs(args, {
    flags: ["--json", "--local-names", "--profile", "--verify", ...evidenceFlags],
    values: ["--project", "--query-provider", "--reuse-integrity"],
  });
  if (!parsed) return errorResponse("INVALID_ARGUMENTS", json);
  const project = parsed.values.get("--project");
  const requested = parsed.values.get("--query-provider");
  const query = requested === "codex" || requested === "claude-code" ? requested : undefined;
  if (requested !== undefined && query === undefined) return errorResponse("INVALID_ARGUMENTS", json);
  const localNames = parsed.flags.has("--local-names");
  const profileOnly = parsed.flags.has("--profile");
  const hasEvidence = evidenceFlags.some((flag) => parsed.flags.has(flag));
  const reuseLabel = parsed.values.get("--reuse-integrity");
  if ((hasEvidence || reuseLabel !== undefined) && (parsed.flags.has("--verify") || profileOnly || query !== undefined)) {
    return errorResponse("INVALID_ARGUMENTS", json);
  }
  if (parsed.flags.has("--verify")) {
    if (profileOnly || query || localNames) return errorResponse("INVALID_ARGUMENTS", json);
    const verified = verifyInstallation(fileURLToPath(import.meta.url), version, process.env.PATH ?? "");
    return emit({
      schemaVersion: 1, scope: { projectId: null }, result: verified.result,
      reasons: verified.reasons, unknown: ["PROVENANCE_NOT_VERIFIED", "NO_SESSION_EVIDENCE"], data: verified.data,
    }, json, verified.lines);
  }
  if ((json && localNames) || (profileOnly && query !== undefined)) return errorResponse("INVALID_ARGUMENTS", json);
  const displayNames = localNames ? new Map<string, string>() : undefined;

  try {
    const selectedProject = canonicalProject(project ?? process.cwd());
    const projectId = projectIdentity(selectedProject);
    const state = { project: selectedProject };
    const profile = profileOnly ? getManagedProfile(projectId, state) : null;
    if (profileOnly && profile === null) return errorResponse("MANAGED_PROFILE_UNAVAILABLE", json);
    const observed = discover(selectedProject, {
      displayNames, evidence: readEvidence(parsed.flags), reuseIntegrity: loadIntegrityIndex(reuseLabel, projectId, state),
    });
    const inventory = profile ? {
      ...observed,
      coverage: observed.coverage === "unknown" ? "unknown" as const : "partial" as const,
      observations: observed.observations.filter((item) => profile.providers.includes(item.provider) && !item.embeddedOnly),
      desktopApps: undefined,
      extensionSources: observed.extensionSources?.filter((source) => profile.providers.includes(source.provider)),
      reasons: [...observed.reasons, "PROFILE_SCOPE_SELECTED"],
    } : observed;
    const providerQuery = query === undefined ? null : { ...queryStatus(query), provider: query } as const;
    const unknown = [...new Set(inventory.observations.flatMap((item) => item.reasons))].sort();
    const lines = [profile
      ? `Agent environment · managed profile subset (${profile.providers.map((id) => providerLabels[id]).join(", ") || "none"})`
      : "Agent environment · local inventory"];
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
    if (providerQuery) {
      lines.push("", `Isolated provider query · ${providerLabels[providerQuery.provider]}`);
      lines.push(...providerQuery.observations.map((item) => formatObservation(item)));
      lines.push(...providerQuery.reasons.map((reason) => `  ${reason}`));
    }
    return emit({
      schemaVersion: 1,
      result: providerQuery?.reasons.length ? "unknown" : inventoryResult(observed),
      reasons: [...new Set([
        ...inventory.reasons, ...interruptedIntegrityReasons(inventory),
        ...(inventory.integrityReasons ?? []), ...(providerQuery?.reasons ?? []),
      ])],
      scope: { projectId: inventory.projectId },
      unknown,
      data: providerQuery ? { inventory, providerQuery } : inventory,
    }, json, lines);
  } catch (error) {
    if (error instanceof EvidenceError) return errorResponse(error.code, json);
    if (error instanceof InvalidProjectError) return errorResponse("PROJECT_UNAVAILABLE", json);
    if (reuseLabel !== undefined && error instanceof StorageError) {
      if (error.message === "STATE_HOME_OVERLAP") return errorResponse(error.message, json, "conflict");
      if (error.code === "CONFLICT") return errorResponse("SNAPSHOT_CONFLICT", json, "conflict");
      return errorResponse("SNAPSHOT_UNAVAILABLE", json);
    }
    if (error instanceof StorageError && error.code === "CONFLICT") return errorResponse("PROFILE_EDITED", json, "conflict");
    return errorResponse("DISCOVERY_FAILED", json, "unknown");
  }
}

export function main(args: readonly string[]): number {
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
  if (command === "init" || command === "apply" || command === "rollback" || command === "detach" || command === "probe") {
    return runCommand(command, args.slice(1));
  }
  return errorResponse("INVALID_ARGUMENTS", args.includes("--json"));
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
