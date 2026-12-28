import { describe, expect, test } from "bun:test";
import snapshot from "../../schemas/snapshot-v1.json";
import report from "../../schemas/report-v1.json";

const schemas = [snapshot, report];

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
    expect(payload?.properties?.data.anyOf).toEqual([{ $ref: "#/$defs/inventory" }, { type: "null" }]);
    expect(report.$defs.inventory.properties.observations.items.$ref).toBe("#/$defs/observation");
  });

  test("file-set digests and rule versions are optional as a pair", () => {
    const content = report.$defs.observation.properties.content;
    expect(content.required).toEqual(["digest", "coverage"]);
    expect(content.dependentRequired).toEqual({ fileSetDigest: ["ruleVersion"], ruleVersion: ["fileSetDigest"] });
    expect(new RegExp(content.properties.fileSetDigest.pattern).test("a".repeat(64))).toBe(true);
    expect(content.then.properties.coverage.enum).toEqual(["complete", "partial"]);
  });
});
