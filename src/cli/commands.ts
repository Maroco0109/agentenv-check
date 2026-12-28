import { canonicalProject, discover, InvalidProjectError } from "../discovery/inventory";
import { isManagedProvider, projectIdentity } from "../domain/model";
import type { ManagedProvider } from "../domain/model";
import { lifecycle } from "../lifecycle";
import { runProbe } from "../probes";
import { StorageError } from "../storage/files";
import { readSnapshot } from "../storage/snapshots";
import { parseArgs } from "./args";
import { emit, errorResponse } from "./output";

type LifecycleCommand = "init" | "apply" | "rollback" | "detach";
type Command = LifecycleCommand | "probe";

const values: Readonly<Record<Command, readonly string[]>> = {
  init: ["--out", "--providers"],
  apply: ["--plan"],
  rollback: ["--receipt"],
  detach: [],
  probe: ["--provider", "--fixture", "--snapshot"],
};

function providerIds(raw: string): ManagedProvider[] | null {
  const ids = raw.split(",");
  const managed = ids.filter(isManagedProvider);
  return managed.length === ids.length && new Set(managed).size === ids.length ? managed : null;
}

export function runCommand(command: Command, args: readonly string[]): number {
  const json = args.includes("--json");
  const parsed = parseArgs(args, {
    flags: ["--json", ...(command === "detach" ? ["--apply"] : []),
      ...(command === "apply" ? ["--abort-pending"] : [])],
    values: ["--project", ...values[command]],
  });
  if (!parsed) return errorResponse("INVALID_ARGUMENTS", json);

  const out = parsed.values.get("--out");
  const plan = parsed.values.get("--plan");
  const receipt = parsed.values.get("--receipt");
  const source = parsed.values.get("--providers");
  const providers = source === undefined ? undefined : providerIds(source);
  if (providers === null || (command === "apply" && !plan) || (command === "rollback" && !receipt)) {
    return errorResponse("INVALID_ARGUMENTS", json);
  }
  const provider = parsed.values.get("--provider");
  const fixture = parsed.values.get("--fixture");
  const label = parsed.values.get("--snapshot");
  const request = (provider === "codex" || provider === "claude-code")
    && (fixture === "hook" || fixture === "self-test") && label ? { provider, fixture, label } as const : null;
  if (command === "probe" && request === null) return errorResponse("INVALID_ARGUMENTS", json);

  try {
    const project = canonicalProject(parsed.values.get("--project") ?? process.cwd());
    const scope = { projectId: projectIdentity(project) };
    const state = { project };
    if (command === "probe") {
      if (!request) return errorResponse("INVALID_ARGUMENTS", json);
      const snapshot = readSnapshot(request.label, scope.projectId, state);
      const { result, reasons, data, summary } = runProbe(snapshot, request.provider, request.fixture, project, state);
      return emit({
        schemaVersion: 1, scope, result, reasons, unknown: result === "unknown" ? reasons : [], data,
      }, json, [summary, ...reasons]);
    }
    const inventory = discover(project);
    const output = lifecycle(command, inventory, {
      out, plan, receipt, apply: parsed.flags.has("--apply"), abortPending: parsed.flags.has("--abort-pending"), providers,
    }, state);
    const lines = [output.summary];
    if ("desired" in output.data) {
      lines.push(`  Providers: ${output.data.desired.providers.join(", ") || "none"}`);
      lines.push(out ? `  Saved plan: ${out}` : "  Preview only. Use --out to save the plan.");
    }
    if ("receipt" in output.data && typeof output.data.receipt === "object" && output.data.receipt !== null
        && "id" in output.data.receipt && typeof output.data.receipt.id === "string") {
      lines.push(`  Receipt: ${output.data.receipt.id}`);
    }
    if ("wouldDetach" in output.data) {
      lines.push(output.data.wouldDetach ? "  Use --apply to detach this project's managed profile." : "  No managed profile can be detached.");
    }
    return emit({
      schemaVersion: 1, scope, result: "success", reasons: [], unknown: [], data: output.data,
    }, json, lines);
  } catch (error) {
    if (error instanceof InvalidProjectError) return errorResponse("PROJECT_UNAVAILABLE", json);
    if (error instanceof StorageError) {
      const safeReason = /^[A-Z][A-Z0-9_]{0,95}$/.test(error.message) ? error.message : "STATE_UNAVAILABLE";
      return errorResponse(safeReason, json, error.code === "CONFLICT" ? "conflict" : "invalid");
    }
    return errorResponse("COMMAND_UNAVAILABLE", json, "unknown");
  }
}
