import { closeSync, constants, fsyncSync, openSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, isManagedProvider, isPathRuntime, managedProviderIds } from "../domain/model";
import type { Inventory, ProviderId } from "../domain/model";
import { createJson, projectDir, readJson, readText, sha256, StorageError } from "../storage/files";
import type { StateOptions } from "../storage/files";
import { underProjectLock } from "./lock";

type Command = "init" | "apply" | "rollback" | "detach";
type Action = Exclude<Command, "init">;
type TransactionPhase = "prepared" | "published" | "verified";
interface LifecycleStateOptions extends StateOptions {
  onTransactionPhase?: (phase: TransactionPhase) => void;
}
interface Options {
  out?: string;
  plan?: string;
  receipt?: string;
  apply?: boolean;
  abortPending?: boolean;
  providers?: ProviderId[];
}
interface Profile { schemaVersion: 1; projectId: string; providers: ProviderId[] }
interface Plan {
  schemaVersion: 1;
  id: string;
  projectId: string;
  baseline: string | null;
  observed: string;
  desired: { providers: ProviderId[] };
}
interface Receipt {
  schemaVersion: 1;
  id: string;
  planId: string;
  projectId: string;
  before: string | null;
  after: string | null;
  status: "pending" | "applied" | "rolled_back";
  createdAt: string;
}
interface Transaction {
  receipt: Receipt;
  before: Profile | null;
  after: Profile | null;
  action: Action;
  request: string;
}

const journalName = /^lifecycle-(\d{6})\.json$/;
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const profileName = "profile.json";

function requireState(condition: unknown, reason: string, code: "INVALID" | "CONFLICT" = "INVALID"): asserts condition {
  if (!condition) throw new StorageError(code, reason);
}

function objectHas(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function providerList(value: unknown): value is ProviderId[] {
  return Array.isArray(value) && value.length <= managedProviderIds.length
    && value.every((item, index) => isManagedProvider(item) && (index === 0 || value[index - 1] < item));
}

function nullableDigest(value: unknown) {
  return value === null || (typeof value === "string" && sha256.test(value));
}

function fingerprint(value: Profile | null) {
  return value === null ? null : digest(JSON.stringify(value));
}

function available(inventory: Inventory): ProviderId[] {
  return managedProviderIds.filter((provider) => inventory.observations.some((row) =>
    row.provider === provider && isPathRuntime(row) && row.installed === true));
}

function scope(inventory: Inventory, providers: ProviderId[]) {
  const runtimes = inventory.observations.filter((row) => isPathRuntime(row) && providers.includes(row.provider));
  if (new Set(runtimes.map((row) => row.provider)).size === runtimes.length) {
    return digest(JSON.stringify(runtimes.toSorted((left, right) => left.id.localeCompare(right.id))));
  }
  // Discovery preserves PATH order within each provider when a choice exists.
  return digest(JSON.stringify(providers.map((provider) => runtimes.filter((row) => row.provider === provider))));
}

function planPath(dir: string, input?: string) {
  const label = input?.replace(/\.json$/, "") ?? "";
  requireState(labelPattern.test(label), "INVALID_PLAN_LABEL");
  return join(dir, "plan-" + label + ".json");
}

function readMaybe(path: string, state: StateOptions) {
  try { return readJson(path, state); }
  catch (error) {
    if (error instanceof StorageError && error.code === "NOT_FOUND") return undefined;
    throw error;
  }
}

function storedProfile(value: unknown, projectId: string): value is Profile {
  return objectHas(value, ["schemaVersion", "projectId", "providers"]) && value.schemaVersion === 1
    && value.projectId === projectId && providerList(value.providers);
}

function readProfile(dir: string, projectId: string, state: StateOptions): Profile | null {
  let raw: string;
  try { raw = readText(join(dir, profileName), state); }
  catch (error) {
    if (error instanceof StorageError && error.code === "NOT_FOUND") return null;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new StorageError("CONFLICT", "PROFILE_EDITED"); }
  requireState(storedProfile(value, projectId), "PROFILE_EDITED", "CONFLICT");
  const body: Profile = { schemaVersion: 1, projectId, providers: value.providers };
  requireState(raw === JSON.stringify(body), "PROFILE_EDITED", "CONFLICT");
  return body;
}

function readPlan(path: string, projectId: string, state: StateOptions): Plan {
  const value = readJson(path, state);
  requireState(objectHas(value, ["schemaVersion", "id", "projectId", "baseline", "observed", "desired"])
    && value.schemaVersion === 1 && value.projectId === projectId
    && nullableDigest(value.baseline) && typeof value.observed === "string" && sha256.test(value.observed)
    && objectHas(value.desired, ["providers"]) && providerList(value.desired.providers), "INVALID_PLAN");
  const { id, ...body } = value;
  requireState(id === digest(JSON.stringify(body)), "INVALID_PLAN_DIGEST");
  return value as unknown as Plan;
}

function makePlan(inventory: Inventory, profile: Profile | null, selected?: ProviderId[]): Plan {
  const observed = available(inventory);
  const providers = selected?.slice().sort() ?? observed;
  requireState(providerList(providers) && providers.every((item) => observed.includes(item)), "PROVIDER_UNAVAILABLE");
  const body = { schemaVersion: 1 as const, projectId: inventory.projectId, baseline: fingerprint(profile),
    observed: scope(inventory, providers), desired: { providers } };
  return { ...body, id: digest(JSON.stringify(body)) };
}

function journal(dir: string) {
  let entries: string[];
  try { entries = readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records = entries.flatMap((name) => journalName.test(name) ? [name] : []).sort();
  requireState(records.every((name, index) => name === nameFor(index + 1)), "JOURNAL_SEQUENCE_INVALID", "CONFLICT");
  return records;
}

function nameFor(index: number) {
  requireState(index <= 999999, "JOURNAL_LIMIT");
  return "lifecycle-" + String(index).padStart(6, "0") + ".json";
}

function validReceipt(value: unknown, projectId: string): value is Receipt {
  return objectHas(value, ["schemaVersion", "id", "planId", "projectId", "before", "after", "status", "createdAt"])
    && value.schemaVersion === 1 && value.projectId === projectId
    && typeof value.id === "string" && sha256.test(value.id)
    && typeof value.planId === "string" && sha256.test(value.planId)
    && nullableDigest(value.before) && nullableDigest(value.after)
    && ["pending", "applied", "rolled_back"].includes(String(value.status))
    && typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt));
}

function validateTransaction(value: unknown, projectId: string): value is Transaction {
  if (!objectHas(value, ["receipt", "before", "after", "action", "request"])
      || !validReceipt(value.receipt, projectId) || value.receipt.status !== "pending"
      || !["apply", "rollback", "detach"].includes(String(value.action))
      || typeof value.request !== "string" || !sha256.test(value.request)
      || (value.before !== null && !storedProfile(value.before, projectId))
      || (value.after !== null && !storedProfile(value.after, projectId))) return false;
  const { id, ...body } = value.receipt;
  return fingerprint(value.before) === body.before && fingerprint(value.after) === body.after
    && id === digest(JSON.stringify({ body, action: value.action, request: value.request }));
}

function completion(transaction: Transaction): Receipt {
  return { ...transaction.receipt, status: transaction.action === "rollback" ? "rolled_back" : "applied" };
}

function abortMarker(transaction: Transaction) {
  return { schemaVersion: 1, status: "aborted", transactionId: transaction.receipt.id,
    projectId: transaction.receipt.projectId, request: transaction.request, before: transaction.receipt.before };
}

interface JournalPosition {
  next: number;
  tx?: Transaction;
  marker?: string;
  pending?: boolean;
  aborted?: Transaction;
}

function lastTransaction(dir: string, projectId: string, state: StateOptions): JournalPosition {
  const records = journal(dir);
  const next = records.length + 1;
  let aborted: Transaction | undefined;
  for (const name of records.toReversed()) {
    const path = join(dir, name);
    const marker = path.replace(/\.json$/, "-complete.json");
    const tx = readJson(path, state);
    requireState(validateTransaction(tx, projectId), "JOURNAL_INVALID", "CONFLICT");
    const final = readMaybe(marker, state);
    if (tx.action === "apply" && tx.receipt.before !== tx.receipt.after
        && JSON.stringify(final) === JSON.stringify(abortMarker(tx))) {
      requireState(!aborted || aborted.receipt.before === tx.receipt.before, "JOURNAL_INVALID", "CONFLICT");
      aborted ??= tx;
      continue;
    }
    const pending = final === undefined;
    requireState(pending || JSON.stringify(final) === JSON.stringify(completion(tx)), "JOURNAL_INVALID", "CONFLICT");
    requireState(!aborted || (!pending && aborted.receipt.before === tx.receipt.after), "JOURNAL_INVALID", "CONFLICT");
    return { next, tx, marker, pending, aborted };
  }
  requireState(!aborted || aborted.receipt.before === null, "JOURNAL_INVALID", "CONFLICT");
  return { next, aborted };
}

function abortPending(dir: string, plan: Plan, request: string, last: JournalPosition, state: StateOptions) {
  const tx = last.pending ? last.tx : last.aborted;
  requireState(tx?.action === "apply" && tx.request === request && tx.receipt.planId === plan.id
    && tx.receipt.before === plan.baseline && tx.receipt.before !== tx.receipt.after,
    "NO_MATCHING_PENDING_APPLY", "CONFLICT");
  const current = fingerprint(readProfile(dir, plan.projectId, state));
  requireState(current === tx.receipt.before, "PROFILE_CHANGED_AFTER_PLAN", "CONFLICT");
  if (!last.pending) return { summary: "Pending apply already aborted.", data: { changed: false, aborted: false } };
  requireState(last.marker, "JOURNAL_INVALID", "CONFLICT");
  createJson(last.marker, abortMarker(tx), state);
  return { summary: "Pending apply aborted. Project profile preserved.", data: { changed: false, aborted: true } };
}

function syncDirectory(dir: string) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function publishProfile(dir: string, tx: Transaction, state: LifecycleStateOptions) {
  const path = join(dir, profileName);
  const current = fingerprint(readProfile(dir, tx.receipt.projectId, state));
  if (current === tx.receipt.after) {
    syncDirectory(dir);
    return;
  }
  requireState(current === tx.receipt.before, "PROFILE_CHANGED_AFTER_PLAN", "CONFLICT");
  if (tx.after === null) unlinkSync(path);
  else {
    const stage = join(dir, "profile-stage-" + randomUUID() + ".json");
    createJson(stage, tx.after, state);
    try {
      const fresh = fingerprint(readProfile(dir, tx.receipt.projectId, state));
      requireState(fresh === current, "PROFILE_CHANGED_AFTER_PLAN", "CONFLICT");
      renameSync(stage, path);
    } finally {
      try { unlinkSync(stage); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
  state.onTransactionPhase?.("published");
  syncDirectory(dir);
  requireState(fingerprint(readProfile(dir, tx.receipt.projectId, state)) === tx.receipt.after,
    "PROFILE_VERIFICATION_FAILED", "CONFLICT");
}

function finish(dir: string, marker: string, tx: Transaction, state: LifecycleStateOptions) {
  publishProfile(dir, tx, state);
  const receipt = completion(tx);
  state.onTransactionPhase?.("verified");
  createJson(marker, receipt, state);
  return { summary: "Project profile updated.", data: { changed: true, receipt } };
}

export function getManagedProfile(projectId: string, state: StateOptions = {}): { providers: ProviderId[] } | null {
  const dir = projectDir(projectId, false, state);
  const current = readProfile(dir, projectId, state);
  const last = lastTransaction(dir, projectId, state);
  requireState(!last.pending, "PENDING_PROJECT_TRANSACTION", "CONFLICT");
  const expected = last.tx?.receipt.after ?? null;
  requireState(fingerprint(current) === expected, "PROFILE_EDITED", "CONFLICT");
  return current ? { providers: current.providers } : null;
}

export function lifecycle(command: Command, inventory: Inventory, options: Options = {}, state: LifecycleStateOptions = {}) {
  requireState(!options.abortPending || command === "apply", "INVALID_ABORT_COMMAND");
  const { projectId } = inventory;
  const location = projectDir(projectId, false, state);
  if (command === "init") {
    const current = readProfile(location, projectId, state);
    const plan = makePlan(inventory, current, options.providers);
    if (options.out !== undefined) {
      planPath(location, options.out);
      const dir = projectDir(projectId, true, state);
      createJson(planPath(dir, options.out), plan, state);
    }
    return { summary: "Project profile plan.", data: plan };
  }
  const plan = command === "apply" ? readPlan(planPath(location, options.plan), projectId, state) : undefined;
  if (command === "rollback") requireState(typeof options.receipt === "string" && sha256.test(options.receipt), "INVALID_RECEIPT_ID");
  if (command === "detach" && !options.apply) {
    const profile = readProfile(location, projectId, state);
    const last = lastTransaction(location, projectId, state);
    const managed = !last.pending && !!last.tx && fingerprint(profile) === last.tx.receipt.after;
    return { summary: "Project detach preview.", data: { changed: false, wouldDetach: !!profile && managed, managed } };
  }
  const dir = projectDir(projectId, true, state);
  return underProjectLock(dir, () => {
    const last = lastTransaction(dir, projectId, state);
    const request = digest(JSON.stringify([command, plan?.id ?? options.receipt ?? projectId]));
    if (options.abortPending && plan) return abortPending(dir, plan, request, last, state);
    if (last.pending && last.tx && last.marker) {
      requireState(last.tx.request === request, "PENDING_PROJECT_TRANSACTION", "CONFLICT");
      if (plan && fingerprint(readProfile(dir, projectId, state)) !== last.tx.receipt.after) {
        requireState(scope(inventory, plan.desired.providers) === plan.observed, "OBSERVED_RUNTIMES_CHANGED", "CONFLICT");
      }
      return finish(dir, last.marker, last.tx, state);
    }
    const before = readProfile(dir, projectId, state);
    const baseline = fingerprint(before);
    requireState(last.tx ? baseline === last.tx.receipt.after : baseline === null, "PROFILE_EDITED", "CONFLICT");
    let after: Profile | null = null;
    if (plan) {
      after = { schemaVersion: 1, projectId, providers: plan.desired.providers };
      requireState(scope(inventory, plan.desired.providers) === plan.observed, "OBSERVED_RUNTIMES_CHANGED", "CONFLICT");
      if (baseline !== fingerprint(after)) requireState(baseline === plan.baseline, "PROFILE_CHANGED_AFTER_PLAN", "CONFLICT");
    } else if (command === "rollback") {
      if (last.tx?.action === "rollback" && last.tx.request === request) {
        return { summary: "Project profile already restored.", data: { changed: false } };
      }
      requireState(last.tx && last.tx.receipt.id === options.receipt, "RECEIPT_NOT_LATEST", "CONFLICT");
      after = last.tx.before;
    }
    if (baseline === fingerprint(after)) {
      return { summary: "Project profile unchanged.", data: { changed: false } };
    }
    const body = { schemaVersion: 1 as const, projectId, planId: plan?.id ?? last.tx?.receipt.planId ?? request,
      before: baseline, after: fingerprint(after), status: "pending" as const, createdAt: new Date().toISOString() };
    const tx: Transaction = { receipt: { ...body, id: digest(JSON.stringify({ body, action: command, request })) },
      before, after, action: command, request };
    const path = join(dir, nameFor(last.next));
    createJson(path, tx, state);
    state.onTransactionPhase?.("prepared");
    return finish(dir, path.replace(/\.json$/, "-complete.json"), tx, state);
  });
}
