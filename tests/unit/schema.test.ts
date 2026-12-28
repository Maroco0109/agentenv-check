import { describe, expect, test } from "bun:test";
import snapshot from "../../schemas/snapshot-v1.json";
import plan from "../../schemas/plan-v1.json";
import receipt from "../../schemas/receipt-v1.json";
import report from "../../schemas/report-v1.json";

const schemas = [snapshot, plan, receipt, report];

describe("published schema contracts", () => {
  test("versioned objects require their declared fields and reject extra fields", () => {
    for (const schema of schemas) {
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(schema.$id).toEndWith("-v1.json");
      expect(schema.type).toBe("object");
      expect(schema.additionalProperties).toBe(false);
      expect(schema.properties.schemaVersion.const).toBe(1);
      expect(new Set(schema.required)).toEqual(new Set(Object.keys(schema.properties)));
    }
  });

  test("snapshot and doctor use the same inventory definition", () => {
    expect(snapshot.properties.inventory.$ref).toBe("report-v1.json#/$defs/inventory");
    expect(new URL(snapshot.properties.inventory.$ref, snapshot.$id).href).toBe(
      report.$id + "#/$defs/inventory",
    );
    const [envelope, payload] = report.$defs.doctor.allOf;
    expect(envelope).toEqual({ $ref: "#" });
    expect(payload?.properties?.data.anyOf).toContainEqual({ $ref: "#/$defs/inventory" });
    expect(payload?.properties?.data.anyOf).toContainEqual({ type: "null" });
    expect(payload?.properties?.data.anyOf).toContainEqual(expect.objectContaining({
      required: ["inventory", "providerQuery"],
      properties: expect.objectContaining({ inventory: { $ref: "#/$defs/inventory" } }),
    }));
    expect(report.$defs.inventory.properties.observations.items.$ref).toBe("#/$defs/observation");
  });

  test("file-set digests and rule versions are optional as a pair", () => {
    const content = report.$defs.observation.properties.content;
    expect(content.required).toEqual(["digest", "coverage"]);
    expect(content.dependentRequired).toEqual({ fileSetDigest: ["ruleVersion"], ruleVersion: ["fileSetDigest"] });
    expect(new RegExp(content.properties.fileSetDigest.pattern).test("a".repeat(64))).toBe(true);
    expect(content.then.properties.coverage.enum).toEqual(["complete", "partial"]);
  });

  test("plans carry fixed profile fields, fingerprints and providers", () => {
    expect(plan.properties.desired.additionalProperties).toBe(false);
    expect(plan.properties.desired.required).toEqual(["providers"]);
    expect(plan.properties.desired.properties.providers.items.enum).toEqual(
      ["codex", "claude-code", "omx", "omc"],
    );
    for (const field of [plan.properties.baseline, receipt.properties.before, receipt.properties.after]) {
      const pattern = new RegExp(field.pattern);
      expect(pattern.test("a".repeat(64))).toBe(true);
      expect(pattern.test("g".repeat(64))).toBe(false);
      expect(pattern.test("a".repeat(65))).toBe(false);
    }
  });
});
