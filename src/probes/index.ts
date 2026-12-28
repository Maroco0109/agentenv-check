import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalProject, discover } from "../discovery/inventory";
import {
  desktopGapReasons, digest, extensionSourceKey, identity, interruptedIntegrityReasons, isPathRuntime, projectIdentity, semanticObservation,
} from "../domain/model";
import type { Inventory, Result } from "../domain/model";
import { createJson, projectDir, readJson, sha256, StorageError } from "../storage/files";
import type { StateOptions } from "../storage/files";
import type { Snapshot } from "../storage/snapshots";
import { version } from "../../package.json";

export type ProbeProvider = "codex" | "claude-code";
export type ProbeFixture = "hook" | "self-test";
type Status = "pass" | "fail" | "unknown";
type Reason = typeof reasons[number] | "PRIORITY_UNOBSERVED";

const reasons = [
  "SYNTHETIC_FIXTURE_ONLY", "PROVIDER_PROBE_UNSUPPORTED", "PROBE_TARGET_MISMATCH",
  "PROBE_TARGET_UNOBSERVED", "PROBE_EVENT_MISSING", "PROBE_EVENT_DUPLICATE",
  "PROBE_FAILED", "PROBE_TIMEOUT",
] as const;
const maxAttempts = 32;
const selfTestDefinition = "internal-event-v1";

interface Attempt {
  schemaVersion: 1;
  id: string;
  projectId: string;
  snapshotId: string;
  provider: ProbeProvider;
  fixture: ProbeFixture;
  method: string;
  target: string;
  before: string | null;
  after: string | null;
  status: Status;
  reason: Reason;
  eventCount: number | null;
  createdAt: string;
}

interface Verdict {
  result: Result;
  reasons: string[];
  data: unknown;
  summary: string;
}

interface Fixture {
  definition: string;
  run(emit: () => void): "finished" | "failed" | "timeout";
}
const selfTest: Fixture = {
  definition: selfTestDefinition,
  run(emit) {
    emit();
    return "finished";
  },
};

interface ProbeOptions extends StateOptions {
  observe?(project: string): Inventory;
  fixture?: Fixture;
}

function hasExternalEvidence(inventory: Inventory) {
  return Boolean(inventory.installations?.length || inventory.vendorProviders?.length || inventory.executables !== undefined);
}

function inventoryFingerprint(
  inventory: Inventory | null, { withoutPriority = false, allowInterrupted = false } = {},
) {
  if (!inventory || inventory.coverage !== "complete" || hasExternalEvidence(inventory)
    || inventory.extensionSources?.some(source => source.coverage !== "complete")
    || inventory.reasons.some(reason => desktopGapReasons.some(code => code === reason))
    || inventory.desktopApps?.some(app => app.reasons.length > 0)
    || (!allowInterrupted && interruptedIntegrityReasons(inventory).length > 0)) return null;
  const rows = inventory.observations.toSorted((a, b) => a.id.localeCompare(b.id)).map(semanticObservation);
  const base: unknown[] = [inventory.projectId, rows, inventory.reasons.toSorted()];
  if (inventory.extensionSources) {
    base.push(inventory.extensionSources.toSorted((a, b) => extensionSourceKey(a).localeCompare(extensionSourceKey(b))));
  }
  if (inventory.desktopApps?.length) {
    base.push(inventory.desktopApps.map(app => ({ ...app, candidateIds: app.candidateIds.toSorted() }))
      .toSorted((a, b) => a.provider.localeCompare(b.provider) || a.location.localeCompare(b.location)));
  }
  const runtimes = inventory.observations.filter(isPathRuntime);
  if (!withoutPriority && new Set(runtimes.map((row) => row.provider)).size < runtimes.length) {
    base.push(runtimes.map((row) => row.id));
  }
  return digest(JSON.stringify(base));
}

function observeFingerprint(project: string, projectId: string, observe: (path: string) => Inventory) {
  try {
    const inventory = observe(project);
    return inventory.projectId === projectId ? inventoryFingerprint(inventory) : null;
  } catch {
    return null;
  }
}

function checkFixture(fixture: Fixture) {
  let eventCount = 0;
  let outcome: ReturnType<Fixture["run"]>;
  try {
    outcome = fixture.run(() => { eventCount++; });
  } catch {
    outcome = "failed";
  }
  const reason: Reason = outcome === "failed" ? "PROBE_FAILED"
    : outcome === "timeout" ? "PROBE_TIMEOUT"
    : eventCount === 0 ? "PROBE_EVENT_MISSING"
    : eventCount > 1 ? "PROBE_EVENT_DUPLICATE" : "SYNTHETIC_FIXTURE_ONLY";
  const status: Status = reason === "SYNTHETIC_FIXTURE_ONLY" ? "pass"
    : reason === "PROBE_TIMEOUT" || reason === "PROBE_EVENT_MISSING" ? "unknown" : "fail";
  return { status, reason, eventCount };
}

function attemptPath(snapshot: Snapshot, slot: number, create: boolean, options: StateOptions) {
  if (!sha256.test(snapshot.id)) throw new StorageError("INVALID", "INVALID_SNAPSHOT_ID");
  return join(projectDir(snapshot.inventory.projectId, create, options), `probe-${snapshot.id}-${slot}.json`);
}

function saveAttempt(snapshot: Snapshot, attempt: Attempt, options: StateOptions) {
  for (let slot = 0; slot < maxAttempts; slot++) {
    const path = attemptPath(snapshot, slot, true, options);
    try {
      createJson(path, attempt, options);
      return;
    } catch (error) {
      if (!(error instanceof StorageError) || error.message !== "STATE_FILE_EXISTS") throw error;
    }
  }
  throw new StorageError("CONFLICT", "PROBE_ATTEMPT_LIMIT");
}

export function runProbe(snapshot: Snapshot, provider: ProbeProvider, fixture: ProbeFixture,
  project: string, options: ProbeOptions = {}): Verdict {
  if (provider !== "codex" && provider !== "claude-code") {
    return { result: "invalid", reasons: ["INVALID_ARGUMENTS"], data: null, summary: "Invalid probe provider." };
  }
  const observe = options.observe ?? ((path) => discover(path, { home: options.home }));
  const projectId = snapshot.inventory.projectId;
  const selectedProject = canonicalProject(project);
  if (projectIdentity(selectedProject) !== projectId) {
    return { result: "invalid", reasons: ["PROJECT_SCOPE_MISMATCH"], data: null, summary: "Different project scopes." };
  }
  const state = { ...options, project: selectedProject };
  projectDir(projectId, false, state);
  const expected = inventoryFingerprint(snapshot.inventory);
  const externalEvidence = hasExternalEvidence(snapshot.inventory);
  const before = externalEvidence ? null : observeFingerprint(selectedProject, projectId, observe);
  const selected = options.fixture ?? selfTest;
  const method = identity("probe-method-v1", process.platform, process.arch, version,
    snapshot.toolVersion, snapshot.adapterVersions[provider] ?? "", provider, fixture,
    fixture === "self-test" ? selected.definition : "unsupported");
  let detail: { status: Status; reason: Reason; eventCount: number | null } = {
    status: "unknown", reason: "PROVIDER_PROBE_UNSUPPORTED", eventCount: null,
  };
  let after: string | null = null;
  if (externalEvidence) {
    detail.reason = "PROBE_TARGET_UNOBSERVED";
  } else if (fixture === "self-test") {
    if (expected === null || before === null) {
      detail.reason = "PROBE_TARGET_UNOBSERVED";
    } else if (expected !== before) {
      detail.reason = "PROBE_TARGET_MISMATCH";
    } else {
      detail = checkFixture(selected);
      after = observeFingerprint(selectedProject, projectId, observe);
      if (after !== expected) {
        detail = { status: "unknown", reason: after === null
          ? "PROBE_TARGET_UNOBSERVED" : "PROBE_TARGET_MISMATCH", eventCount: null };
      }
    }
  }

  const attempt: Attempt = {
    schemaVersion: 1, id: randomUUID(), projectId, snapshotId: snapshot.id, provider, fixture,
    method, target: expected ?? digest("unknown"), before, after, ...detail, createdAt: new Date().toISOString(),
  };
  saveAttempt(snapshot, attempt, state);
  const result: Result = detail.status === "pass" ? "success" : detail.status === "fail" ? "changed" : "unknown";
  const summary = externalEvidence ? "Snapshot evidence requires the original input."
    : fixture === "hook" ? "Provider hook probing is unsupported for this preview."
    : `Internal event self-test: ${detail.status}. Live provider and plugin execution remain unverified.`;
  return { result, reasons: [detail.reason], data: attempt, summary };
}

function readAttempt(snapshot: Snapshot, slot: number, options: StateOptions): Attempt | null {
  try {
    const value = readJson(attemptPath(snapshot, slot, false, options), options) as Partial<Attempt> | null;
    const expected = inventoryFingerprint(snapshot.inventory) ?? digest("unknown");
    const interrupted = interruptedIntegrityReasons(snapshot.inventory).length > 0;
    const previous = inventoryFingerprint(snapshot.inventory, { withoutPriority: true, allowInterrupted: interrupted });
    const legacyPriority = previous !== null && previous !== expected && value?.target === previous;
    const interruptedTarget = interrupted ? inventoryFingerprint(snapshot.inventory, { allowInterrupted: true }) : null;
    const legacyInterrupted = interrupted && (legacyPriority || interruptedTarget !== null && value?.target === interruptedTarget);
    const targetHash = legacyPriority ? previous : legacyInterrupted ? interruptedTarget : expected;
    const nullableHash = (hash: unknown) => hash === null || typeof hash === "string" && sha256.test(hash);
    if (!value || value.schemaVersion !== 1 || value.snapshotId !== snapshot.id
      || value.projectId !== snapshot.inventory.projectId || value.target !== targetHash
      || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/.test(value.id)
      || (value.provider !== "codex" && value.provider !== "claude-code")
      || (value.fixture !== "hook" && value.fixture !== "self-test")
      || typeof value.method !== "string" || !sha256.test(value.method)
      || !nullableHash(value.before) || !nullableHash(value.after)
      || (value.status !== "pass" && value.status !== "fail" && value.status !== "unknown")
      || value.reason === undefined || !reasons.some((reason) => reason === value.reason)
      || (value.eventCount !== null && (!Number.isSafeInteger(value.eventCount) || value.eventCount! < 0))
      || typeof value.createdAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.createdAt)) {
      throw new StorageError("INVALID", "PROBE_RECORD_INVALID");
    }
    if (value.status !== "unknown" && (value.fixture !== "self-test" || value.before !== targetHash
      || value.after !== targetHash || (value.status === "pass" && (value.eventCount !== 1
        || value.reason !== "SYNTHETIC_FIXTURE_ONLY"))
      || (value.status === "fail" && value.reason !== "PROBE_FAILED" && value.reason !== "PROBE_EVENT_DUPLICATE"))) {
      throw new StorageError("INVALID", "PROBE_RECORD_INVALID");
    }
    const { schemaVersion, id, projectId, snapshotId, provider, fixture, method, target,
      before, after, status, reason, eventCount, createdAt } = value as Attempt;
    const historicalGap = legacyInterrupted ? "PROBE_TARGET_UNOBSERVED" : legacyPriority ? "PRIORITY_UNOBSERVED" : undefined;
    return { schemaVersion, id, projectId, snapshotId, provider, fixture, method, target,
      before, after, status: historicalGap ? "unknown" : status, reason: historicalGap ?? reason,
      eventCount, createdAt };
  } catch (error) {
    if (error instanceof StorageError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

function attempts(snapshot: Snapshot, options: StateOptions) {
  const items: Attempt[] = [];
  for (let slot = 0; slot < maxAttempts; slot++) {
    const record = readAttempt(snapshot, slot, options);
    if (record) items.push(record);
  }
  return items;
}

function verdict(items: Attempt[]) {
  return items.length > 0 && items.every(item => item.status === items[0].status && item.method === items[0].method)
    ? items[0].status : "unknown";
}

export function compareProbes(before: Snapshot, after: Snapshot, options: StateOptions = {}): Verdict {
  if (before.inventory.projectId !== after.inventory.projectId) {
    return { result: "invalid", reasons: ["PROJECT_SCOPE_MISMATCH"], data: null, summary: "Different project scopes." };
  }
  const left = attempts(before, options);
  const right = attempts(after, options);
  const key = (item: Attempt) => `${item.provider}/${item.fixture}`;
  const keys = [...new Set([...left, ...right].map(key))].sort();
  const groups = keys.map((name) => {
    const a = left.filter(item => key(item) === name);
    const b = right.filter(item => key(item) === name);
    const from = verdict(a);
    const to = verdict(b);
    const status = from === "unknown" || to === "unknown" || a[0]?.method !== b[0]?.method
      ? "unknown" : from === to ? "same" : "changed";
    return { name, status, before: a, after: b };
  });
  const missing = groups.length === 0 || groups.some(item => item.status === "unknown");
  const changed = groups.some(item => item.status === "changed");
  const result = changed ? "changed" : missing ? "unknown" : "success";
  const outcomeReasons = [
    ...(missing ? ["PROBE_EVIDENCE_NOT_COMPARABLE"] : []),
    ...(changed ? ["PROBE_OUTCOME_CHANGED"] : []),
    ...([...left, ...right].some((item) => item.reason === "PRIORITY_UNOBSERVED") ? ["PRIORITY_UNOBSERVED"] : []),
    ...(groups.some(item => item.name.endsWith("/self-test")) ? ["SYNTHETIC_FIXTURE_ONLY"] : []),
    "NO_SESSION_EVIDENCE",
  ];
  return { result, reasons: outcomeReasons, data: { before: before.id, after: after.id, groups },
    summary: "Probe comparison covers recorded internal tests. Live provider and plugin execution remain unverified." };
}
