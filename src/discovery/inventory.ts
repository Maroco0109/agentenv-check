import { constants, accessSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { contentKeyReason, identity, projectIdentity } from "../domain/model";
import { contentMethod } from "../providers/extension-content";
import { discoverExtensions } from "../providers/extensions";
import { createIntegrityCache } from "../providers/integrity-cache";
import { discoverPlugins } from "../providers/plugins";
import { discoverDesktopApps } from "./desktop";
import type { AppRoots } from "./desktop";
import type { ContentOptions } from "../providers/plugin-files";
import { runtimeMetadata } from "./runtime-metadata";
import type {
  Evidence, ExecutableEvidence, InstallationEvidence, IntegrityEntry, InstallationObservation, Inventory, Observation, ProviderId,
} from "../domain/model";

export const providerCommands: Readonly<Record<ProviderId, string>> = {
  codex: "codex",
  "claude-code": "claude",
  omx: "omx",
  omc: "omc",
  gemini: "gemini",
  hermes: "hermes",
};

export interface DiscoveryOptions {
  home?: string;
  path?: string;
  displayNames?: Map<string, string>;
  pluginFiles?: ContentOptions["files"];
  evidence?: Evidence;
  appRoots?: AppRoots;
  integrityCache?: boolean;
  reuseIntegrity?: IntegrityEntry[] | null;
  /** Fingerprints skills, hooks, and MCP servers with this key. Null means that the key could not be used. */
  contentKey?: string | null;
}

export interface Candidate {
  entryPath: string;
  executablePath: string;
}

export class InvalidProjectError extends Error {}

export function canonicalProject(project: string): string {
  try {
    const canonical = realpathSync(project);
    if (statSync(canonical).isDirectory()) return canonical;
  } catch {
    // The human-facing error does not include a private path.
  }
  throw new InvalidProjectError("PROJECT_UNAVAILABLE");
}

export function runtimeCandidates(name: string, searchPath: string) {
  const candidates: Candidate[] = [];
  const reasons = new Set<string>();
  const entries = [...new Set(searchPath.split(delimiter).filter(isAbsolute))];
  for (const entry of entries) {
    const entryPath = join(entry, name);
    try {
      const executablePath = realpathSync(entryPath);
      if (!statSync(executablePath).isFile()) continue;
      accessSync(executablePath, constants.X_OK);
      if (!candidates.some((item) => item.entryPath === entryPath)) {
        candidates.push({ entryPath, executablePath });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") reasons.add("PATH_CANDIDATE_UNREADABLE");
    }
  }
  return { candidates, reasons: [...reasons] };
}

function observeInstallation(input: InstallationEvidence, candidate?: Observation): InstallationObservation {
  const { provider, executableVersion, receiptVersion, pending, manager, receiptSource, pendingSource } = input;
  const reasons: InstallationObservation["reasons"] = [];
  if (executableVersion === undefined) reasons.push("EXECUTABLE_VERSION_UNOBSERVED");
  else if (!candidate) reasons.push("EXECUTABLE_VERSION_UNBOUND");
  if (receiptVersion === undefined) reasons.push("RECEIPT_VERSION_UNOBSERVED");
  if (pending === undefined) reasons.push("INSTALLATION_PENDING_UNOBSERVED");
  else if (pending) reasons.push("INSTALLATION_PENDING");
  if (manager && receiptVersion !== undefined && receiptSource !== "manager") reasons.push("MANAGER_RECEIPT_UNOBSERVED");
  if (manager && pending !== undefined && pendingSource !== "manager") reasons.push("MANAGER_PENDING_UNOBSERVED");
  const packageVersion = candidate?.version ?? undefined;
  if (packageVersion !== undefined && executableVersion !== undefined && packageVersion !== executableVersion) {
    reasons.push("PACKAGE_VERSION_MISMATCH");
  }
  const observedVersion = executableVersion ?? packageVersion;
  if (receiptVersion !== undefined && observedVersion !== undefined && receiptVersion !== observedVersion) {
    reasons.push("RECEIPT_VERSION_MISMATCH");
  }
  return {
    provider, method: "installation-v1",
    ...(executableVersion !== undefined ? { executableVersion } : {}),
    ...(receiptVersion !== undefined ? { receiptVersion } : {}),
    ...(pending !== undefined ? { pending } : {}),
    ...(manager ? { manager: true } : {}),
    ...(receiptSource ? { receiptSource } : {}),
    ...(pendingSource ? { pendingSource } : {}),
    ...(candidate ? { candidateId: candidate.id } : {}),
    reasons,
  };
}

export function discover(project: string, options: DiscoveryOptions = {}): Inventory {
  const canonical = canonicalProject(project);
  const projectId = projectIdentity(canonical);
  const home = options.home ?? homedir();
  const observations: Observation[] = [];
  const installations: InstallationObservation[] = [];
  const runtimePaths = new Map<string, Observation[]>();
  const evidence = new Map(options.evidence?.installations?.map(row => [row.provider, row]));
  const reasons = new Set<string>();
  const configuredPath = options.path ?? process.env.PATH;
  const searchPath = configuredPath ?? "";
  // A shell also searches relative and empty entries, or a default path when PATH is unset. The scan skips them.
  if (configuredPath === undefined || (searchPath !== "" && !searchPath.split(delimiter).every(isAbsolute))) {
    reasons.add("PATH_ENTRY_UNOBSERVED");
  }

  for (const [provider, command] of Object.entries(providerCommands) as [ProviderId, string][]) {
    const scan = runtimeCandidates(command, searchPath);
    for (const reason of scan.reasons) reasons.add(reason);
    if (scan.candidates.length > 1) reasons.add("MULTIPLE_RUNTIME_CANDIDATES");
    for (const candidate of scan.candidates) {
      const meta = runtimeMetadata(provider, command, candidate.executablePath, home);
      if (meta.unreadable) reasons.add("RUNTIME_METADATA_UNREADABLE");
      const item: Observation = {
        id: identity("runtime", provider, candidate.entryPath, candidate.executablePath),
        logicalId: identity("runtime-entry", provider, candidate.entryPath),
        provider,
        kind: "runtime",
        scope: "unknown",
        version: meta.version,
        source: meta.source,
        revision: meta.revision ?? null,
        ...(meta.sourceTag ? { sourceTag: meta.sourceTag } : {}),
        content: { digest: meta.fileDigest, coverage: meta.fileDigest === null ? "unknown" : "partial" },
        installed: true,
        enabled: null,
        loaded: null,
        verified: null,
        reasons: [
          ...(meta.version === null ? ["VERSION_UNOBSERVED"] : []),
          ...(meta.source === "hermes-project" && !meta.sourceTag ? ["HERMES_SOURCE_TAG_UNOBSERVED"] : []),
          "NO_SESSION_EVIDENCE",
        ],
      };
      observations.push(item);
      const atPath = runtimePaths.get(candidate.executablePath);
      if (atPath) atPath.push(item);
      else runtimePaths.set(candidate.executablePath, [item]);
    }
    const input = evidence.get(provider);
    if (input) {
      const candidate = scan.candidates.length === 1 && scan.reasons.length === 0 ? observations.at(-1) : undefined;
      const installation = observeInstallation(input, candidate);
      installations.push(installation);
      for (const reason of installation.reasons) reasons.add(reason);
    }
  }

  const desktop = discoverDesktopApps(home, options.appRoots);
  for (const reason of desktop.reasons) reasons.add(reason);
  const desktopApps = desktop.apps.map(({ app, executable }) => {
    if (!executable) return app;
    const matches = runtimePaths.get(executable)?.filter((row) => row.provider === app.provider);
    if (matches?.length) {
      app.candidateIds = matches.map((row) => row.id);
    } else {
      const id = identity("runtime-embedded", app.provider, executable);
      observations.push({
        id, provider: app.provider, kind: "runtime", scope: "unknown",
        source: "desktop-embedded", embeddedOnly: true,
        version: null, revision: null, content: { digest: null, coverage: "unknown" },
        installed: true, enabled: null, loaded: null, verified: null,
        reasons: ["VERSION_UNOBSERVED", "NO_SESSION_EVIDENCE"],
      });
      app.candidateIds = [id];
    }
    return app;
  });

  const suppliedExecutables = options.evidence?.executables;
  const executables: ExecutableEvidence[] = [];
  if (suppliedExecutables) {
    const candidates = new Map(observations.map((row) => [row.id, row]));
    for (const supplied of suppliedExecutables) {
      const candidate = candidates.get(supplied.candidateId);
      if (!candidate) reasons.add("EXECUTABLE_CANDIDATE_UNMATCHED");
      else if (candidate.provider !== supplied.provider) reasons.add("EXECUTABLE_PROVIDER_MISMATCH");
      else {
        executables.push(supplied);
        if (candidate.version !== null && candidate.version !== supplied.version) {
          reasons.add("EXECUTABLE_PACKAGE_VERSION_MISMATCH");
        }
      }
    }
  }

  const integrity = options.integrityCache || options.reuseIntegrity !== undefined
    ? createIntegrityCache(options.integrityCache === true, options.reuseIntegrity) : undefined;
  const plugins = discoverPlugins(home, canonical, options.displayNames, options.evidence?.vendorPlugins,
    { cache: integrity, files: options.pluginFiles });
  for (const reason of plugins.reasons) reasons.add(reason);
  observations.push(...plugins.observations);
  const extensions = discoverExtensions(home, canonical, options.displayNames, options.contentKey ?? undefined);
  if (options.contentKey === null) reasons.add(contentKeyReason);
  for (const reason of extensions.reasons) reasons.add(reason);
  observations.push(...extensions.observations);
  const partial = reasons.has("PATH_CANDIDATE_UNREADABLE") || reasons.has("PATH_ENTRY_UNOBSERVED") || reasons.has("RUNTIME_METADATA_UNREADABLE");

  return {
    projectId,
    observations,
    extensionSources: extensions.extensionSources,
    ...(options.contentKey ? { extensionContent: contentMethod(options.contentKey) } : {}),
    reasons: [...reasons].sort(),
    coverage: partial ? "partial" : plugins.coverage,
    ...(installations.length ? { installations } : {}),
    ...(desktopApps.length ? { desktopApps } : {}),
    ...(suppliedExecutables ? { executables } : {}),
    ...(plugins.vendorProviders ? { vendorProviders: plugins.vendorProviders } : {}),
    ...(integrity?.index ? { integrityIndex: [...integrity.index.values()].sort((a, b) => a.key.localeCompare(b.key)) } : {}),
    ...(integrity?.reasons.size ? { integrityReasons: [...integrity.reasons].sort() } : {}),
  };
}
