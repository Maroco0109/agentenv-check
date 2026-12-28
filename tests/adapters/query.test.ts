import { expect, test } from "bun:test";
import { parseProviderPlugins, queryFixture, queryStatus } from "../../src/providers/query";
import { parseVendorEvidence, vendorPluginClaims } from "../../src/providers/vendor-plugins";

test("T05 production query is unavailable for every unqualified runtime", () => {
  for (const provider of ["codex", "claude-code", "omx", "omc"] as const) {
    expect(queryStatus(provider)).toEqual({
      reasons: [provider === "codex" || provider === "claude-code"
        ? "NO_QUALIFIED_OFFLINE_PROVIDER" : "PROVIDER_QUERY_UNSUPPORTED"],
      observations: [],
    });
  }
});

test("T05 Codex list keeps installed metadata and redacts untrusted output", () => {
  const result = parseProviderPlugins("codex", JSON.stringify({
    installed: [
      { pluginId: "secret@market", marketplaceName: "market", installed: true, enabled: true,
        source: { path: "/private/home/secret" }, version: "1.2.3" },
      { enabled: true },
    ],
    available: [{ pluginId: "uninstalled" }],
  }), "temporary-profile");
  expect(result.reasons).toEqual(["PROVIDER_RESPONSE_PARTIAL"]);
  expect(result.observations).toHaveLength(1);
  expect(result.observations[0]).toMatchObject({
    provider: "codex", version: "1.2.3", installed: true, enabled: true, loaded: null, verified: null,
  });
  expect(JSON.stringify(result)).not.toContain("secret");
});

test("T05 Claude scopes stay distinct while all duplicate claims are removed", () => {
  const plugin = { id: "format@demo", version: "1.0", enabled: true };
  const result = parseProviderPlugins("claude-code", JSON.stringify([
    { ...plugin, scope: "project", projectPath: "/synthetic/a", folderVersion: "2.0" },
    { ...plugin, scope: "project", projectPath: "/synthetic/b" },
    { ...plugin, scope: "session", version: "unknown" },
    ...Array.from({ length: 3 }, () => ({ ...plugin, scope: "user" })),
  ]), "temporary-profile");
  expect(result.reasons).toEqual(["PROVIDER_DUPLICATE_ID"]);
  expect(result.observations).toHaveLength(3);
  expect(result.observations.some(item => item.reasons.includes("FOLDER_VERSION_DIFFERS"))).toBe(true);
  expect(result.observations.find(item => item.scope === "unknown")?.installed).toBeNull();
  expect(result.observations.every(item => item.loaded === null && item.verified === null)).toBe(true);
});

test("T05 malformed and oversized responses remain incomplete", () => {
  expect(parseProviderPlugins("codex", "{", "test").reasons).toEqual(["PROVIDER_RESPONSE_INVALID"]);
  expect(parseProviderPlugins("claude-code", "{}", "test").reasons).toEqual(["PROVIDER_RESPONSE_INVALID"]);
  expect(parseProviderPlugins("claude-code", "x".repeat(512 * 1024 + 1), "test").reasons)
    .toEqual(["PROVIDER_RESPONSE_TOO_LARGE"]);
});

test("P8 bounds vendor sections and rejects unsupported outer shapes", () => {
  const installed = Array.from({ length: 256 }, (_, i) => ({ pluginId: `sample-${i}@market` }));
  expect(parseVendorEvidence({ codex: { installed } })?.codex?.installed).toHaveLength(256);
  for (const payload of [{}, { codex: { available: installed } }, { "claude-code": {} },
    { codex: { installed: [...installed, installed[0]] } }, { codex: { installed }, omx: [] }]) {
    expect(parseVendorEvidence(payload)).toBeNull();
  }
});

test("P8 malformed vendor fields stay partial and arbitrary strings are excluded from evidence", () => {
  const query = vendorPluginClaims("claude-code", [
    { id: "sample@market", scope: "user", version: "https://vendor-private.invalid/", enabled: "true" },
    { id: "builtin@builtin", scope: "user", version: "unknown", enabled: true },
  ], "/synthetic/project");
  expect(query.reasons).toContain("VENDOR_PLUGIN_PARTIAL");
  expect(query.claims.map(row => row.evidence)).toEqual([
    { version: null, enabled: null, builtin: false, installed: true, scope: "user" },
    { version: null, enabled: true, builtin: true, installed: true, scope: "user" },
  ]);
});

function fixture() {
  return {
    provider: "claude-code" as const,
    profile: { id: "temporary-test", kind: "fixture" as const, version: "fixture-v1" },
    supportedVersions: new Set(["fixture-v1"]),
    fingerprint: () => "baseline",
    run: async (_signal: AbortSignal) => JSON.stringify([{ id: "one", scope: "user", enabled: true }]),
  };
}

test("T05 runner gates profile, version, and selected provider before executing", async () => {
  let calls = 0;
  const base = { ...fixture(), run: async () => { calls++; return "[]"; } };
  expect((await queryFixture("codex", base)).reasons).toEqual(["PROVIDER_FIXTURE_UNSUPPORTED"]);
  expect((await queryFixture("claude-code", { ...base, profile: { ...base.profile, kind: "user" } })).observations)
    .toEqual([]);
  expect((await queryFixture("claude-code", { ...base, supportedVersions: new Set() })).observations).toEqual([]);
  expect(calls).toBe(0);
  expect((await queryFixture("claude-code", fixture())).observations).toHaveLength(1);
});

test("T05 mutated provider state has a separate record and preserves the previous baseline", async () => {
  let state = "baseline";
  const query = {
    ...fixture(),
    fingerprint: () => state,
    run: async () => { state = "new-state"; return "[]"; },
  };
  const result = await queryFixture("claude-code", query);
  expect(result.reasons).toContain("PROVIDER_CHANGED_STATE");
  expect(result).toMatchObject({ baseline: "baseline", observed: "new-state", observations: [] });
  expect(result.recordId).toMatch(/^[a-f0-9]{64}$/);
});

test("T05 errors still recheck state and timeouts abort the fixture", async () => {
  let state = "baseline";
  const changed = await queryFixture("claude-code", {
    ...fixture(),
    fingerprint: () => state,
    run: async () => { state = "new-state"; throw new Error("private reason"); },
  });
  expect(changed.reasons).toEqual(["PROVIDER_QUERY_FAILED", "PROVIDER_CHANGED_STATE"]);
  let aborted = false;
  const timedOut = await queryFixture("claude-code", {
    ...fixture(),
    run: signal => new Promise(resolve => signal.addEventListener("abort", () => {
      aborted = true;
      resolve("[]");
    }, { once: true })),
  }, 1);
  expect(aborted).toBe(true);
  expect(timedOut.reasons).toEqual(["PROVIDER_QUERY_TIMEOUT", "PROVIDER_POST_STATE_UNKNOWN"]);
  expect(timedOut.observed).toBeNull();
});
