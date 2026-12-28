import { expect, test } from "bun:test";
import { digest, exitCodes, identity, projectIdentity } from "../../src/domain/model";

test("T04 project and item identities are stable and domain separated", () => {
  expect(projectIdentity("/synthetic/alpha")).toBe(projectIdentity("/synthetic/alpha"));
  expect(projectIdentity("/synthetic/alpha")).not.toBe(projectIdentity("/synthetic/beta"));
  expect(projectIdentity("/synthetic/alpha")).not.toBe(digest("/synthetic/alpha"));
  expect(identity("a", "b/c")).not.toBe(identity("a/b", "c"));
  expect(exitCodes).toEqual({ success: 0, changed: 1, invalid: 2, unknown: 3, conflict: 4 });
});
