import { expect, test } from "bun:test";
import { compareSnapshots } from "../../src/domain/compare";
import type { ExtensionSource, Inventory, Observation } from "../../src/domain/model";
import type { Snapshot } from "../../src/storage/snapshots";

function plugin(overrides: Partial<Observation> = {}): Observation {
  return {
    id: "p",
    provider: "codex",
    kind: "plugin",
    scope: "project",
    version: "1.4.0",
    source: "marketplace",
    revision: null,
    content: { coverage: "partial", digest: "x", fileSetDigest: "set", ruleVersion: "plugin-v2" },
    installed: true,
    enabled: true,
    loaded: null,
    verified: null,
    reasons: [],
    ...overrides,
  };
}

function snapshot(observations: Observation[], coverage: Inventory["coverage"] = "complete"): Snapshot {
  return {
    schemaVersion: 1,
    id: "snapshot",
    label: "test",
    createdAt: "2026-12-28T00:00:00.000Z",
    toolVersion: "0.1.0",
    adapterVersions: { codex: "1" },
    inventory: { projectId: "project", coverage, observations, reasons: [] },
  };
}

test("T06 changed bytes at the same version and scope invalidate stale evidence", () => {
  const before = plugin({ verified: true });
  const after = plugin({
    enabled: false,
    content: { ...before.content, digest: "y" },
  });
  const comparison = compareSnapshots(snapshot([before]), snapshot([after]));
  expect(comparison.result).toBe("changed");
  expect(comparison.changes[0]?.reasons).toEqual([
    "ACTIVATION_CHANGED", "CONTENT_CHANGED", "PREVIOUS_VERIFICATION_STALE",
  ]);
  expect(comparison.unknown).toEqual(["VERIFIED_NOT_COMPARABLE"]);
});

test("T06 identical partial fingerprints never imply full content equality", () => {
  const comparison = compareSnapshots(snapshot([plugin()]), snapshot([plugin()]));
  expect(comparison.changes).toEqual([]);
  expect(comparison.unknown).toEqual(["CONTENT_PARTIALLY_OBSERVED"]);
  expect(comparison).toMatchObject({ result: "success", limits: ["CONTENT_PARTIALLY_OBSERVED"] });
});

test("only gaps that are the same by design leave an unchanged comparison successful", () => {
  const content = (reasons: string[]) => ({ digest: null, coverage: "unknown" as const,
    integrity: { inspected: 1, manifestReads: 0, hashed: 0, reused: 0, excluded: 0, reasons } });
  const outcome = (item: Observation, reasons: string[] = []) => {
    const side = snapshot([item], "partial");
    side.inventory.reasons = reasons;
    const { result, unknown, limits } = compareSnapshots(side, side);
    return [result, unknown.filter(code => !limits.includes(code))];
  };
  const runtime = { kind: "runtime" as const, scope: "unknown" as const, content: content([]) };
  expect(outcome(plugin(), ["MULTIPLE_RUNTIME_CANDIDATES", "EXTENSION_SOURCE_INVALID"])).toEqual(["success", []]);
  expect(outcome(plugin(), ["CODEX_CACHE_UNAVAILABLE"])).toEqual(["unknown", ["INVENTORY_INCOMPLETE"]]);
  expect(outcome(plugin({ content: content(["INTEGRITY_NO_ELIGIBLE_FILES"]) }))).toEqual(["success", []]);
  for (const version of [null, "local", "dev"]) {
    expect(outcome(plugin({ version, content: content(["INTEGRITY_NO_ELIGIBLE_FILES"]) }))).toEqual(["unknown", ["CONTENT_NOT_COMPARABLE"]]);
  }
  expect(outcome(plugin({ content: content(["INTEGRITY_READ_FAILED"]) }))).toEqual(["unknown", ["CONTENT_NOT_COMPARABLE"]]);
  expect(outcome(plugin(runtime))).toEqual(["success", []]);
  expect(outcome(plugin({ ...runtime, version: null }))).toEqual(["unknown", ["CONTENT_NOT_COMPARABLE"]]);
  expect(outcome(plugin({ ...runtime, version: null, embeddedOnly: true }))).toEqual(["success", []]);
  // An unknown scope is ambiguous unless both sides read the plugin's only cached copy.
  expect(outcome(plugin({ scope: "unknown" }))).toEqual(["unknown", ["CONTENT_NOT_COMPARABLE"]]);
  expect(outcome(plugin({ scope: "unknown", reasons: ["CACHE_CONTENT_ONLY"] }))).toEqual(["success", []]);
});

test("T06 changed coverage or missing fingerprints never imply content change", () => {
  const prior = snapshot([plugin()]);
  for (const content of [
    { coverage: "complete", digest: "y" },
    { coverage: "unknown", digest: null },
  ] as const) {
    const comparison = compareSnapshots(prior, snapshot([plugin({ content })]));
    expect(comparison.result).toBe("unknown");
    expect(comparison.changes).toEqual([]);
    expect(comparison.unknown).toEqual(["CONTENT_NOT_COMPARABLE"]);
  }
});

test("T06 incomplete inventories do not infer additions/removals but retain matched changes", () => {
  const prior = snapshot([plugin(), plugin({ id: "a" })], "partial");
  const next = snapshot([plugin({ enabled: false }), plugin({ id: "b" })], "partial");
  prior.inventory.reasons = next.inventory.reasons = ["CODEX_CACHE_UNAVAILABLE"];
  const comparison = compareSnapshots(prior, next);
  expect(comparison.changes.map(change => change.reasons)).toEqual([["ACTIVATION_CHANGED"]]);
  expect(comparison.unknown).toEqual(expect.arrayContaining(["INVENTORY_INCOMPLETE", "OBSERVATION_PRESENCE_NOT_COMPARABLE"]));
  expect(comparison.unconfirmedPresence).toEqual([
    { provider: "codex", kind: "plugin", id: "a", observedIn: "before" },
    { provider: "codex", kind: "plugin", id: "b", observedIn: "after" },
  ]);
});

test("additions and removals depend only on the scan that could hide them", () => {
  const unrelated = plugin({ id: "codex-row", installed: null });
  for (const [item, ownGap, foreignGap] of [
    [plugin({ id: "x", provider: "claude-code" }), "CLAUDE_PLUGIN_INDEX_UNAVAILABLE", "CODEX_CACHE_UNAVAILABLE"],
    [plugin({ id: "x" }), "CODEX_PLUGIN_SETTINGS_LIMIT", "CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE"],
    [plugin({ id: "x", kind: "runtime", provider: "gemini" }), "PATH_CANDIDATE_UNREADABLE", "RUNTIME_METADATA_UNREADABLE"],
    [plugin({ id: "x", kind: "runtime", provider: "gemini" }), "PATH_ENTRY_UNOBSERVED", "CODEX_CACHE_UNAVAILABLE"],
  ] as const) {
    const without = snapshot([unrelated], "partial");
    const present = snapshot([unrelated, item], "partial");
    for (const row of [without, present]) row.adapterVersions = { codex: "2", "claude-code": "2", gemini: "1" };
    without.inventory.reasons = [foreignGap, "CODEX_PLUGIN_CONFIG_UNKNOWN", "CLAUDE_UNSUPPORTED_PLUGIN_ID"];
    // A gap where the row was seen cannot hide it.
    present.inventory.reasons = [ownGap];
    expect(compareSnapshots(without, present).changes.map(change => change.reasons)).toEqual([["OBSERVATION_ADDED"]]);
    expect(compareSnapshots(present, without).changes.map(change => change.reasons)).toEqual([["OBSERVATION_REMOVED"]]);

    without.inventory.reasons = [ownGap];
    for (const [from, to, observedIn] of [[without, present, "after"], [present, without, "before"]] as const) {
      expect(compareSnapshots(from, to)).toMatchObject({
        result: "unknown", changes: [], unknown: expect.arrayContaining(["OBSERVATION_PRESENCE_NOT_COMPARABLE"]),
        unconfirmedPresence: [{ id: "x", observedIn }],
      });
    }
  }
});

test("a cached plugin that gains a configured scope is neither added nor removed", () => {
  const cached = plugin({ id: "cached", logicalId: "shared", scope: "unknown", installed: null });
  const user = plugin({ id: "user", logicalId: "shared", scope: "user", installed: null });
  const project = plugin({ id: "project", logicalId: "shared", scope: "project", installed: null });
  for (const configured of [[user], [user, project]]) {
    const comparison = compareSnapshots(snapshot([cached], "partial"), snapshot(configured, "partial"));
    expect(comparison.changes).toEqual([]);
    expect(comparison.unknown).toContain("SCOPE_NOT_COMPARABLE");
    expect(comparison.unconfirmedPresence).toHaveLength(configured.length + 1);
  }
});

test("T06 project and adapter mismatch stop incompatible comparisons", () => {
  const before = snapshot([plugin()]);
  const after = snapshot([plugin({ enabled: false })]);
  expect(compareSnapshots(before, { ...after, adapterVersions: { codex: "2" } })).toMatchObject({
    result: "unknown", changes: [], unknown: ["OBSERVATION_METHOD_CHANGED"],
  });
  after.inventory.projectId = "other-project";
  expect(compareSnapshots(before, after)).toMatchObject({
    result: "invalid", changes: [], reasons: ["PROJECT_SCOPE_MISMATCH"],
  });
});

test("T06 replaces a unique runtime candidate and leaves multiple candidates distinct", () => {
  const a = plugin({ kind: "runtime", id: "a" });
  const b = plugin({ kind: "runtime", id: "b" });
  const c = plugin({ kind: "runtime", id: "c" });
  expect(compareSnapshots(snapshot([a]), snapshot([b])).changes.map(change => change.reasons))
    .toEqual([["RUNTIME_CANDIDATE_REPLACED", "RUNTIME_PRIORITY_CHANGED"]]);
  expect(compareSnapshots(snapshot([c, a]), snapshot([b, c])).changes.map(change => change.reasons))
    .toEqual([["OBSERVATION_REMOVED"], ["RUNTIME_PRIORITY_CHANGED"], ["OBSERVATION_ADDED"]]);
});

test("T06 pairs scoped IDs through a unique logical plugin identifier", () => {
  const previous = plugin({ id: "user", logicalId: "shared", scope: "user" });
  const current = plugin({ id: "project", logicalId: "shared", scope: "project" });
  const comparison = compareSnapshots(snapshot([previous]), snapshot([current], "partial"));
  expect(comparison.changes.map(change => change.reasons)).toEqual([["SCOPE_CHANGED"]]);
  const additional = plugin({ id: "local", logicalId: "shared", scope: "local" });
  const ambiguous = compareSnapshots(snapshot([previous, additional]), snapshot([current], "partial"));
  expect(ambiguous.changes.map(change => [change.id, change.reasons])).toEqual([
    ["local", ["OBSERVATION_REMOVED"]], ["project", ["OBSERVATION_ADDED"]], ["user", ["OBSERVATION_REMOVED"]],
  ]);
});

test("T06 replaces a changed runtime target reached from the same entry in a partial inventory", () => {
  const a = plugin({ kind: "runtime", id: "a", logicalId: "entry" });
  const b = plugin({ kind: "runtime", id: "b", logicalId: "entry" });
  expect(compareSnapshots(snapshot([a]), snapshot([b], "partial")).changes.map(change => change.reasons))
    .toEqual([["RUNTIME_CANDIDATE_REPLACED", "RUNTIME_PRIORITY_CHANGED"]]);
});

test("T06 both unobserved payloads keep the comparison unknown", () => {
  const runtime = plugin({ kind: "runtime", scope: "unknown", version: null,
    content: { coverage: "unknown", digest: null } });
  const comparison = compareSnapshots(snapshot([runtime]), snapshot([runtime]));
  expect(comparison).toMatchObject({ result: "unknown", changes: [], unknown: ["CONTENT_NOT_COMPARABLE"] });
});

test("T06 footprint gain is distinct from same-file byte changes", () => {
  const before = plugin();
  const after = plugin({ content: { ...before.content, digest: "y", fileSetDigest: "new" } });
  const comparison = compareSnapshots(snapshot([before]), snapshot([after]));
  expect(comparison.changes.map(change => change.reasons)).toEqual([["CONTENT_FILE_SET_CHANGED"]]);
  expect(comparison.unknown).toEqual(["CONTENT_NOT_COMPARABLE"]);
});

test("T06 scope, rule version and unrecorded legacy footprint block byte comparison", () => {
  const before = plugin();
  const next = { ...before.content, digest: "y" };
  for (const after of [
    plugin({ scope: "user", content: next }),
    plugin({ content: { ...next, ruleVersion: "plugin-v3" } }),
    plugin({ content: { digest: "y", coverage: "partial" } }),
  ]) {
    const comparison = compareSnapshots(snapshot([before]), snapshot([after]));
    expect(comparison.changes.flatMap(change => change.reasons)).not.toContain("CONTENT_CHANGED");
    expect(comparison.unknown).toContain("CONTENT_NOT_COMPARABLE");
  }
});

test("T06 scope inference distinguishes known installs from missing provider settings", () => {
  const user = plugin({ provider: "claude-code", installed: null, id: "user", scope: "user", logicalId: "shared" });
  const project = plugin({ ...user, id: "project", scope: "project" });
  const from = snapshot([user], "partial");
  const to = snapshot([project], "partial");
  from.inventory.reasons = ["CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE"];
  to.inventory.reasons = ["CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE"];
  expect(compareSnapshots(from, to)).toMatchObject({
    result: "unknown", changes: [], unknown: ["INVENTORY_INCOMPLETE", "SCOPE_NOT_COMPARABLE"],
  });
  from.inventory.observations[0].installed = true;
  to.inventory.observations[0].installed = true;
  expect(compareSnapshots(from, to).changes.map(change => change.reasons)).toEqual([["SCOPE_CHANGED"]]);
  to.inventory.reasons = ["CLAUDE_PLUGIN_INDEX_LIMIT"];
  expect(compareSnapshots(from, to).changes).toEqual([]);
});

test("T06 relevant Codex config and ambiguous records block scope inference", () => {
  const user = plugin({ installed: null, id: "user", scope: "user", logicalId: "shared" });
  const project = plugin({ ...user, id: "project", scope: "project" });
  const a = snapshot([user], "partial");
  const b = snapshot([project], "partial");
  a.inventory.reasons = ["CLAUDE_PLUGIN_SETTINGS_LIMIT"];
  expect(compareSnapshots(a, b).changes.map(change => change.reasons)).toEqual([["SCOPE_CHANGED"]]);
  b.inventory.reasons = ["CODEX_PROJECT_CONFIG_UNAVAILABLE"];
  expect(compareSnapshots(a, b).changes).toEqual([]);
  b.inventory.reasons = [];
  project.reasons = ["MULTIPLE_CACHED_VERSIONS"];
  expect(compareSnapshots(a, b).changes).toEqual([]);
  const sameScope = snapshot([{ ...user, enabled: false }], "partial");
  sameScope.inventory.reasons = ["CODEX_CONFIG_UNAVAILABLE"];
  expect(compareSnapshots(a, sameScope).changes.map(change => change.reasons)).toEqual([["ACTIVATION_CHANGED"]]);
});

test("T06 preserved PATH candidate IDs report reordered priority despite unrelated partials", () => {
  const a = plugin({ id: "a", kind: "runtime", verified: true });
  const b = plugin({ id: "b", kind: "runtime" });
  const before = snapshot([a, b], "partial");
  const after = snapshot([b, a], "partial");
  after.inventory.reasons = ["CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE"];
  expect(compareSnapshots(before, after).changes).toMatchObject([{
    kind: "runtime", reasons: ["RUNTIME_PRIORITY_CHANGED", "PREVIOUS_VERIFICATION_STALE"],
    candidateOrder: { before: ["a", "b"], after: ["b", "a"] },
  }]);
  after.inventory.reasons.push("PATH_CANDIDATE_UNREADABLE");
  expect(compareSnapshots(before, after).changes).toEqual([]);
});

test("T06 candidate membership changes preserve the changed first observed runtime", () => {
  const a = plugin({ id: "a", kind: "runtime", verified: true });
  const b = plugin({ id: "b", kind: "runtime" });
  const c = plugin({ id: "c", kind: "runtime" });
  for (const [from, to] of [
    [[a, b], [b, c]], [[a], [b, c]], [[a, b], [b]], [[a], [b]],
  ]) {
    const before = snapshot(from, "partial");
    const after = snapshot(to, "partial");
    after.inventory.reasons = ["CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE"];
    const diff = compareSnapshots(before, after);
    expect(diff.result).toBe("changed");
    const priority = diff.changes.find(change => change.reasons.includes("RUNTIME_PRIORITY_CHANGED"));
    expect(priority).toMatchObject({
      before: { id: "a" }, after: { id: "b" },
      candidateOrder: { before: from.map(row => row.id), after: to.map(row => row.id) },
    });
    expect(priority?.reasons).toContain("PREVIOUS_VERIFICATION_STALE");
    expect(priority?.reasons.includes("RUNTIME_CANDIDATE_REPLACED")).toBe(from.length === 1 && to.length === 1);
  }
  expect(compareSnapshots(snapshot([a, b], "partial"), snapshot([a, c], "partial")).reasons)
    .not.toContain("RUNTIME_PRIORITY_CHANGED");
});

test("T06 scope inference never pairs installation records with settings-only rows", () => {
  const installation = plugin({ provider: "claude-code", installed: true, id: "user", scope: "user", logicalId: "shared" });
  const setting = plugin({ ...installation, installed: null, id: "project", scope: "project" });
  const before = snapshot([installation], "partial");
  const after = snapshot([setting], "partial");
  before.inventory.reasons = ["CLAUDE_PLUGIN_SETTINGS_UNAVAILABLE"];
  for (const [from, to] of [[before, after], [after, before]]) {
    expect(compareSnapshots(from, to)).toMatchObject({
      result: "unknown", changes: [], unknown: ["INVENTORY_INCOMPLETE", "SCOPE_NOT_COMPARABLE"],
    });
  }
});

test("P8 new declaration method does not compare against old folder promotions or invalidate runtime comparisons", () => {
  const previous = snapshot([
    plugin({ version: "1.0.0", reasons: ["PLUGIN_VERSION_FROM_CACHE_FOLDER"] }),
    plugin({ kind: "runtime", id: "runtime", version: "1.0.0" }),
  ]);
  const current = snapshot([
    plugin({ version: null, pluginEvidence: { folder: "1.0.0" } }),
    plugin({ kind: "runtime", id: "runtime", version: "1.1.0" }),
  ]);
  current.adapterVersions.codex = "2";
  const comparison = compareSnapshots(previous, current);
  expect(comparison.unknown).toContain("OBSERVATION_METHOD_CHANGED");
  expect(comparison.changes.map(({ id, reasons }) => [id, reasons])).toEqual([["runtime", ["VERSION_CHANGED"]]]);
});

test("P8 version comparisons require the same declaration source", () => {
  const previous = snapshot([plugin({ version: "1.0.0", pluginEvidence: { codex: "1.0.0" } })]);
  const current = snapshot([plugin({ version: "2.0.0", pluginEvidence: { root: "2.0.0" } })]);
  previous.adapterVersions.codex = current.adapterVersions.codex = "2";
  expect(compareSnapshots(previous, current)).toMatchObject({
    changes: [], unknown: expect.arrayContaining(["VERSION_NOT_COMPARABLE"]),
  });
  current.inventory.observations[0].pluginEvidence = { codex: "2.0.0" };
  expect(compareSnapshots(previous, current).changes[0]?.reasons).toEqual(["VERSION_CHANGED"]);
});

test("P8 compares local and vendor flags independently at their observed scopes", () => {
  const vendor = { version: "1.4.0", installed: true, enabled: false, builtin: false };
  const previous = snapshot([plugin({
    installed: true, enabled: false,
    pluginEvidence: { codex: "1.4.0", local: { installed: null, enabled: null }, vendor },
  })]);
  const current = snapshot([plugin({
    pluginEvidence: { codex: "1.4.0", local: { installed: null, enabled: null }, vendor: { ...vendor, enabled: true } },
  })]);
  for (const item of [previous, current]) {
    item.adapterVersions.codex = "2";
    item.inventory.vendorProviders = ["codex"];
  }
  const vendorChange = compareSnapshots(previous, current);
  expect(vendorChange.changes[0]?.reasons).toEqual(["VENDOR_PLUGIN_ACTIVATION_CHANGED"]);

  current.inventory.observations[0].pluginEvidence!.vendor!.scope = "project";
  expect(compareSnapshots(previous, current)).toMatchObject({
    changes: [], unknown: expect.arrayContaining(["VENDOR_PLUGIN_EVIDENCE_NOT_COMPARABLE"]),
  });

  const from = previous.inventory.observations[0];
  from.pluginEvidence!.local!.enabled = false;
  const to = current.inventory.observations[0];
  to.pluginEvidence = { codex: "1.4.0" };
  delete current.inventory.vendorProviders;
  expect(compareSnapshots(previous, current).changes[0]?.reasons).toEqual(["ACTIVATION_CHANGED"]);
});

const extensionSources = [
  { provider: "codex", kind: "skill", scope: "user", source: "agents-skills" },
  { provider: "codex", kind: "hook", scope: "user", source: "codex-hooks" },
  { provider: "claude-code", kind: "mcp", scope: "user", source: "claude-user-config" },
] as const;

function extensionSnapshot(source: ExtensionSource, present: boolean) {
  const projectSource: ExtensionSource = { ...source, scope: "project", coverage: "complete" };
  delete projectSource.reason;
  const item = (record: ExtensionSource) => plugin({
    id: `example-${record.scope}`, provider: record.provider, kind: record.kind, scope: record.scope, source: record.source,
    version: null, content: { digest: null, coverage: "unknown" },
    installed: record.kind === "skill" ? true : null, enabled: null,
  });
  const value = snapshot([item(projectSource), ...(present ? [item(source)] : [])], "partial");
  value.inventory.extensionSources = [source, projectSource];
  value.inventory.reasons = ["CODEX_CACHE_UNAVAILABLE"];
  return value;
}

test("P9 compares known membership including complete empty sources despite partial cache coverage", () => {
  for (const definition of extensionSources) {
    const source: ExtensionSource = { ...definition, coverage: "complete", method: "extensions-v1" };
    const populated = extensionSnapshot(source, true);
    const empty = extensionSnapshot(source, false);
    for (const [before, after, reason] of [
      [populated, empty, "OBSERVATION_REMOVED"],
      [empty, populated, "OBSERVATION_ADDED"],
    ] as const) {
      expect(compareSnapshots(before, after)).toMatchObject({
        result: "changed",
        changes: [{ id: "example-user", kind: source.kind, reasons: [reason] }],
      });
    }
    expect(compareSnapshots(populated, populated).unknown).toEqual(["EXTENSION_CONTENT_NOT_OBSERVED", "INVENTORY_INCOMPLETE"]);
  }
});

test("P9 does not infer missing membership after a source gap or from a legacy record", () => {
  for (const definition of extensionSources) {
    const source: ExtensionSource = { ...definition, coverage: "complete", method: "extensions-v1" };
    const populated = extensionSnapshot(source, true);
    const legacy = extensionSnapshot(source, false);
    delete legacy.inventory.extensionSources;
    for (const missing of [
      legacy,
      ...(["EXTENSION_SOURCE_INVALID", "EXTENSION_SOURCE_LIMIT", "EXTENSION_PROJECT_TRUST_UNCONFIRMED"] as const)
        .map(reason => extensionSnapshot({ ...source, coverage: "partial", reason }, false)),
    ]) {
      for (const [before, after] of [[populated, missing], [missing, populated]]) {
        expect(compareSnapshots(before, after)).toMatchObject({
          result: "unknown", changes: [], unknown: expect.arrayContaining(["EXTENSION_SOURCE_NOT_COMPARABLE"]),
        });
      }
    }
  }
});
