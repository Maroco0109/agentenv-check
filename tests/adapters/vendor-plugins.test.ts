import { expect, test } from "bun:test";
import { parseVendorEvidence, vendorPluginClaims } from "../../src/providers/vendor-plugins";

test("P8 bounds vendor sections and rejects unsupported outer shapes", () => {
  const installed = Array.from({ length: 256 }, (_, i) => ({ pluginId: `sample-${i}@market` }));
  expect(parseVendorEvidence({ codex: { installed } })?.codex?.installed).toHaveLength(256);
  for (const payload of [{}, { codex: { available: installed } }, { "claude-code": {} },
    { codex: { installed: [...installed, installed[0]] } }, { codex: { installed }, omx: [] }]) {
    expect(parseVendorEvidence(payload)).toBeNull();
  }
});

test("P8 malformed vendor fields stay partial and arbitrary strings are excluded from evidence", () => {
  const supplied = vendorPluginClaims("claude-code", [
    { id: "sample@market", scope: "user", version: "https://vendor-private.invalid/", enabled: "true" },
    { id: "builtin@builtin", scope: "user", version: "unknown", enabled: true },
  ], "/synthetic/project");
  expect(supplied.reasons).toContain("VENDOR_PLUGIN_PARTIAL");
  expect(supplied.claims.map(row => row.evidence)).toEqual([
    { version: null, enabled: null, builtin: false, installed: true, scope: "user" },
    { version: null, enabled: true, builtin: true, installed: true, scope: "user" },
  ]);
});
