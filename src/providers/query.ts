import { identity } from "../domain/model";
import type { Observation, ProviderId } from "../domain/model";
import { object } from "./plugin-files";

export type QueryProvider = Extract<ProviderId, "codex" | "claude-code">;

export interface QueryResult {
  reasons: string[];
  observations: Observation[];
}

const MAX_JSON = 512 * 1024;
const MAX_ENTRIES = 4096;

function identifier(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null;
}

function version(value: unknown): string | null {
  return typeof value === "string" && /^(?:local|v?\d[A-Za-z0-9.+_-]{0,95})$/.test(value)
    ? value : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function scope(value: unknown): Observation["scope"] {
  switch (value) {
    case "user":
    case "project":
    case "local":
    case "managed":
      return value;
    default:
      return "unknown";
  }
}

function empty(reason: string): QueryResult {
  return { reasons: [reason], observations: [] };
}

export function providerPluginList(provider: QueryProvider, payload: unknown): unknown[] | null {
  const installed = provider === "codex" ? object(payload)?.installed : payload;
  return Array.isArray(installed) ? installed : null;
}

export function providerPluginEntry(provider: QueryProvider, value: unknown) {
  const entry = object(value);
  if (!entry) return null;
  const codex = provider === "codex";
  const pluginId = identifier(codex ? entry.pluginId : entry.id);
  if (pluginId === null) return null;
  return {
    pluginId,
    rawScope: entry.scope,
    pluginScope: scope(entry.scope),
    market: codex ? identifier(entry.marketplaceName) ?? "" : "",
    rawMarket: codex ? entry.marketplaceName : undefined,
    installed: codex ? flag(entry.installed) : scope(entry.scope) === "unknown" ? null : true,
    hasProjectPath: Object.hasOwn(entry, "projectPath"),
    projectPath: identifier(entry.projectPath),
    enabled: flag(entry.enabled),
    rawEnabled: entry.enabled,
    rawInstalled: entry.installed,
    rawVersion: entry.version,
    declaredVersion: version(entry.version),
    folderVersion: version(entry.folderVersion),
    syncedOnly: entry.syncedOnly === true,
    reportedIssues: !codex && (Array.isArray(entry.errors) && entry.errors.length > 0
      || Array.isArray(entry.warnings) && entry.warnings.length > 0),
  };
}

function parseEntry(provider: QueryProvider, value: unknown, profileId: string): Observation | null {
  const entry = providerPluginEntry(provider, value);
  if (!entry) return null;
  const { pluginId, market, enabled, declaredVersion, folderVersion } = entry;
  const codex = provider === "codex";
  const rawScope = codex ? "unknown" : entry.rawScope;
  const pluginScope = codex ? "unknown" : entry.pluginScope;
  const installed = entry.installed;
  const reasons = ["NO_SESSION_EVIDENCE", "ISOLATED_PROFILE_ONLY"];
  if (declaredVersion === null) reasons.push("VERSION_UNOBSERVED");
  if (installed === null) reasons.push("INSTALLATION_UNOBSERVED");
  if (enabled === null) reasons.push("ENABLEMENT_UNOBSERVED");
  if (pluginScope === "unknown") reasons.push("SCOPE_UNOBSERVED");
  if (folderVersion !== null && declaredVersion !== null && folderVersion !== declaredVersion) {
    reasons.push("FOLDER_VERSION_DIFFERS");
  }
  if (entry.reportedIssues) {
    reasons.push("PROVIDER_REPORTED_ISSUES");
  }

  return {
    id: identity("provider-query", provider, profileId, pluginId, market,
      typeof rawScope === "string" ? rawScope : "", codex ? "" : entry.projectPath ?? ""),
    provider,
    kind: "plugin",
    scope: pluginScope,
    version: declaredVersion,
    source: "provider-metadata",
    revision: null,
    content: { digest: null, coverage: "unknown" },
    installed,
    enabled,
    loaded: null,
    verified: null,
    reasons,
  };
}

/** Map only documented installed-list fields. Available listings cannot prove an installation. */
export function parseProviderPlugins(provider: QueryProvider, json: string, profileId: string): QueryResult {
  if (Buffer.byteLength(json) > MAX_JSON) return empty("PROVIDER_RESPONSE_TOO_LARGE");
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    return empty("PROVIDER_RESPONSE_INVALID");
  }
  const installed = providerPluginList(provider, payload);
  if (!installed) return empty("PROVIDER_RESPONSE_INVALID");
  if (installed.length > MAX_ENTRIES) return empty("PROVIDER_RESPONSE_TOO_LARGE");

  const observations = new Map<string, Observation>();
  const seen = new Set<string>();
  const reasons = new Set<string>();
  for (const entry of installed) {
    const item = parseEntry(provider, entry, profileId);
    if (!item) {
      reasons.add("PROVIDER_RESPONSE_PARTIAL");
      continue;
    }
    if (seen.has(item.id)) {
      observations.delete(item.id);
      reasons.add("PROVIDER_DUPLICATE_ID");
      continue;
    }
    seen.add(item.id);
    observations.set(item.id, item);
  }
  return {
    reasons: [...reasons].sort(),
    observations: [...observations.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** Production lookup is gated pending qualification of a real offline isolated profile. */
export function queryStatus(provider: ProviderId): QueryResult {
  return empty(provider === "codex" || provider === "claude-code"
    ? "NO_QUALIFIED_OFFLINE_PROVIDER" : "PROVIDER_QUERY_UNSUPPORTED");
}

/** The supplied runner is a synthetic fixture, with no production process launcher. */
interface FixtureRunner {
  provider: QueryProvider;
  profile: { id: string; kind: "fixture" | "user"; version: string };
  supportedVersions: ReadonlySet<string>;
  fingerprint(): string | null;
  run(signal: AbortSignal): Promise<string>;
}

export interface FixtureQueryResult extends QueryResult {
  readonly baseline: string | null;
  readonly observed: string | null;
  readonly recordId: string | null;
}

function fingerprint(fixture: FixtureRunner): string | null {
  try {
    return fixture.fingerprint();
  } catch {
    return null;
  }
}

export async function queryFixture(request: QueryProvider, fixture: FixtureRunner, timeoutMs = 1000): Promise<FixtureQueryResult> {
  const unavailable = { baseline: null, observed: null, recordId: null };
  if (request !== fixture.provider || fixture.profile.kind !== "fixture"
    || !fixture.supportedVersions.has(fixture.profile.version)) {
    return { ...empty("PROVIDER_FIXTURE_UNSUPPORTED"), ...unavailable };
  }

  const baseline = fingerprint(fixture);
  if (baseline === null) return { ...empty("PROVIDER_BASELINE_UNKNOWN"), ...unavailable };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: QueryResult;
  try {
    const json = await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error("Provider fixture timed out"));
        }, timeoutMs);
      }),
      Promise.resolve().then(() => fixture.run(abort.signal)),
    ]);
    result = parseProviderPlugins(request, json, fixture.profile.id);
  } catch {
    result = empty(abort.signal.aborted ? "PROVIDER_QUERY_TIMEOUT" : "PROVIDER_QUERY_FAILED");
  } finally {
    clearTimeout(timer);
  }

  // A timed-out runner may still be unwinding, so its final state remains unknown.
  const observed = fingerprint(fixture);
  const changed = observed !== null && observed !== baseline;
  if (changed) result.reasons.push("PROVIDER_CHANGED_STATE");
  if (observed === null || abort.signal.aborted) result.reasons.push("PROVIDER_POST_STATE_UNKNOWN");
  const stable = !changed && observed !== null && !abort.signal.aborted;
  return {
    reasons: result.reasons,
    observations: stable ? result.observations : [],
    baseline,
    observed: abort.signal.aborted ? null : observed,
    recordId: changed ? identity("provider-query-state", request, fixture.profile.id, baseline, observed) : null,
  };
}
