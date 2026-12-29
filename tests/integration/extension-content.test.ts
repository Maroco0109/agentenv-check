import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Envelope, Inventory, Observation } from "../../src/domain/model";
import { contentDigest } from "../../src/providers/extension-content";
import { readSnapshot, saveSnapshot } from "../../src/storage/snapshots";
import { cli } from "../cli";

const secret = "hunter2";
type Changes = { changes: { kind: string; reasons: string[]; before: Observation; after: Observation }[]; limits?: string[] };

function fixture(run: (context: {
  home: string; project: string; parent: string; stateHome: string;
  put: (root: string, path: string, value: unknown) => void;
  run: (args: string[], human?: boolean) => { exit: number | null; text: string; report: Envelope };
  records: () => string;
}) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-content-")));
  const home = join(root, "home");
  const parent = join(root, "work");
  const project = join(parent, "project");
  const stateHome = join(root, "state");
  mkdirSync(home);
  mkdirSync(project, { recursive: true });
  try {
    run({
      home, project, parent, stateHome,
      put(base, path, value) {
        const file = join(base, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
      },
      run(args, human = false) {
        const result = Bun.spawnSync([...cli, ...args, "--project", project, ...(human ? [] : ["--json"])], {
          cwd: project, env: { HOME: home, PATH: "", XDG_STATE_HOME: stateHome, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, timeout: 5_000,
        });
        expect(result.stderr.toString()).toBe("");
        const text = result.stdout.toString();
        return { exit: result.exitCode, text, report: (human ? null : JSON.parse(text)) as Envelope };
      },
      records: () => {
        const projects = join(stateHome, "agentenv-check/projects");
        return join(projects, readdirSync(projects)[0]!);
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const hook = (command: string) => ({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command }] }] } });
const server = (name: string, value: unknown) => ({ mcpServers: { [name]: value } });

test("an edited skill, hook, or server definition is reported by name without storing what it contains", () => fixture(({ home, project, parent, put, run, records }) => {
  const sources: [name: string, kind: string, write: (value: string) => void][] = [
    ["my-skill", "skill", value => put(home, ".claude/skills/my-skill/SKILL.md", value)],
    ["Stop", "hook", value => put(home, ".codex/hooks.json", hook(`run ${value}`))],
    ["Stop", "hook", value => put(project, ".claude/settings.local.json", hook(`run ${value}`))],
    ["toml-server", "mcp", value => put(home, ".codex/config.toml", `[mcp_servers.toml-server]\ncommand = "run"\nargs = ["${value}"]\n`)],
    ["env-server", "mcp", value => put(home, ".claude.json", server("env-server", { command: "run", env: { PASSWORD: value } }))],
    ["near-server", "mcp", value => put(project, ".mcp.json", server("near-server", { url: `https://example.invalid/${value}` }))],
    ["parent-server", "mcp", value => put(parent, ".mcp.json", server("parent-server", { command: value }))],
  ];
  for (const [, , write] of sources) write(secret);
  const outputs = [run(["snapshot", "save", "start"]).text];
  let previous = "start";
  for (const [index, [name, kind, write]] of sources.entries()) {
    write(`${secret}-edited`);
    const label = `edit-${index}`;
    outputs.push(run(["snapshot", "save", label]).text);
    const result = run(["diff", previous, label]);
    expect([name, result.exit, result.report.reasons]).toEqual([name, 1, ["CONTENT_CHANGED"]]);
    expect((result.report.data as Changes).changes.map(change => change.kind)).toEqual([kind]);
    const human = run(["diff", previous, label, "--local-names"], true).text;
    expect(human).toMatch(new RegExp(`${kind} ${name} \\[[a-f0-9]{10}\\]  ${kind === "skill" ? "SKILL.md" : "definition"} edited · CONTENT_CHANGED`));
    expect(human).not.toContain("changed files were not recorded");
    outputs.push(result.text, human);
    previous = label;
  }
  expect(run(["diff", previous, previous]).exit).toBe(0);
  outputs.push(run(["doctor"]).text);

  const directory = records();
  const { key } = JSON.parse(readFileSync(join(directory, "content-key.json"), "utf8")) as { key: string };
  expect(statSync(join(directory, "content-key.json")).mode & 0o777).toBe(0o600);
  const stored = readdirSync(directory).map(file => readFileSync(join(directory, file), "utf8"));
  const plain = [secret, `run ${secret}`, JSON.stringify({ command: "run", env: { PASSWORD: secret } })]
    .map(value => createHash("sha256").update(value).digest("hex"));
  for (const text of [...outputs, ...stored]) {
    for (const value of [secret, "PASSWORD", "example.invalid", ...plain]) expect(text).not.toContain(value);
  }
  for (const text of outputs) expect(text).not.toContain(key);
  const holders = readdirSync(directory).filter(file => readFileSync(join(directory, file), "utf8").includes(key));
  expect(holders).toEqual(["content-key.json"]);
}));

test("an edit to any definition of a server name counts", () => fixture(({ project, parent, put, run }) => {
  put(project, ".mcp.json", server("shared", { command: "near" }));
  put(parent, ".mcp.json", server("shared", { command: "far" }));
  run(["snapshot", "save", "start"]);
  put(project, ".mcp.json", server("shared", { command: "near-edited" }));
  run(["snapshot", "save", "near"]);
  put(parent, ".mcp.json", server("shared", { command: "far-edited" }));
  run(["snapshot", "save", "far"]);
  for (const [from, to] of [["start", "near"], ["near", "far"]]) {
    const result = run(["diff", from!, to!]);
    expect([result.exit, result.report.reasons, (result.report.data as Changes).changes.length]).toEqual([1, ["CONTENT_CHANGED"], 1]);
  }
}));

test("an item without a fingerprint is reported on save and never compared as unchanged", () => fixture(({ project, put, run }) => {
  const depth = 150;
  put(project, ".mcp.json", `{"mcpServers":{"deep":{"args":${"[".repeat(depth)}${"]".repeat(depth)}}}}`);
  for (const label of ["one", "two"]) {
    const saved = run(["snapshot", "save", label]);
    expect([saved.exit, saved.report.reasons]).toEqual([0, ["EXTENSION_CONTENT_UNAVAILABLE"]]);
  }
  const result = run(["diff", "one", "two"]);
  expect([result.exit, result.report.unknown]).toEqual([3, ["EXTENSION_CONTENT_NOT_COMPARABLE"]]);
}));

test("formatting and key order do not change a definition", () => fixture(({ home, project, put, run }) => {
  put(project, ".mcp.json", '{"mcpServers":{"demo":{"command":"run","env":{"A":"1","B":"2"}}}}');
  put(home, ".codex/config.toml", '[mcp_servers.demo]\ncommand = "run"\nstartup = 10\n');
  run(["snapshot", "save"]);
  put(project, ".mcp.json", '{\n  "mcpServers": { "demo": { "env": { "B": "2", "A": "1" }, "command": "run" } }\n}');
  put(home, ".codex/config.toml", "# note\n[mcp_servers.demo]\nstartup = 10\ncommand = 'run'\n");
  run(["snapshot", "save"]);
  const result = run(["diff"]);
  expect([result.exit, result.report.unknown]).toEqual([0, []]);
}));

test("content is compared only when both snapshots used the same key", () => fixture(({ home, stateHome, put, run, records }) => {
  put(home, ".claude/skills/demo/SKILL.md", "text");
  expect(run(["snapshot", "save", "../escape"]).exit).toBe(2);
  expect(existsSync(stateHome)).toBe(false);
  run(["snapshot", "save", "one"]);
  const key = join(records(), "content-key.json");
  const incomparable = (from: string, to: string) => {
    const result = run(["diff", from, to]);
    expect([result.exit, (result.report.data as Changes).changes]).toEqual([3, []]);
    expect(result.report.unknown).toContain("EXTENSION_CONTENT_NOT_COMPARABLE");
  };

  rmSync(key);
  run(["snapshot", "save", "new-key"]);
  incomparable("one", "new-key");

  const valid = readFileSync(key, "utf8");
  for (const [label, text, mode] of [["broken-1", "{}", 0o600], ["broken-2", "{", 0o600], ["broken-3", valid, 0o644]] as const) {
    writeFileSync(key, text);
    chmodSync(key, mode);
    const saved = run(["snapshot", "save", label]);
    expect([label, saved.exit, saved.report.reasons]).toEqual([label, 0, ["EXTENSION_CONTENT_KEY_UNAVAILABLE"]]);
    expect(readFileSync(key, "utf8")).toBe(text);
  }
  incomparable("new-key", "broken-1");
  incomparable("broken-1", "broken-2");

  // Snapshots from before this feature leave content out by design. Mixed with a new one, that is a gap.
  const options = { home, stateHome };
  const projectId = run(["snapshot", "list"]).report.scope.projectId!;
  const { extensionContent, ...inventory } = readSnapshot("one", projectId, options).inventory;
  expect(extensionContent?.method).toBe("extension-content-v1");
  const rows = (content: Observation["content"]) => inventory.observations.map(row => ({ ...row, content }));
  const older: Inventory = { ...inventory, observations: rows({ digest: null, coverage: "unknown" }) };
  for (const label of ["older-1", "older-2"]) saveSnapshot(label, older, options);
  const legacy = run(["diff", "older-1", "older-2"]);
  expect([legacy.exit, (legacy.report.data as Changes).limits]).toEqual([0, ["EXTENSION_CONTENT_NOT_OBSERVED"]]);
  incomparable("older-1", "one");

  // A fingerprint without its method, or with coverage that it does not have, is not a valid record.
  for (const invalid of [
    inventory,
    { ...inventory, extensionContent: { ...extensionContent!, keyId: "short" } },
    { ...inventory, extensionContent, observations: rows({ digest: "a".repeat(64), coverage: "complete" }) },
    { ...inventory, extensionContent, observations: rows({ digest: null, coverage: "partial" }) },
  ]) expect(() => saveSnapshot("invalid", invalid, options)).toThrow("INVALID_SNAPSHOT_INVENTORY");

  rmSync(key);
  symlinkSync(join(home, ".claude/skills/demo/SKILL.md"), key);
  expect(run(["snapshot", "save", "linked"]).exit).toBe(4);
}));

test("fingerprints separate types, items, and keys, and give up on unreadable depth", () => {
  const key = "a".repeat(64);
  const values = [1, "1", 1n + 2n ** 60n, true, null, [], {}, [1], [[1]], { a: 1 }, { a: "1" }, { b: 1 }, ["number", "1"], new Date(0), "1970-01-01T00:00:00.000Z", NaN];
  expect(new Set(values.map(value => contentDigest(key, "id", value))).size).toBe(values.length);
  expect(contentDigest(key, "id", { a: 1, b: 2 })).toBe(contentDigest(key, "id", { b: 2, a: 1 })!);
  expect(contentDigest(key, "id", 1)).not.toBe(contentDigest(key, "other", 1));
  expect(contentDigest(key, "id", 1)).not.toBe(contentDigest("b".repeat(64), "id", 1));
  const nested = (depth: number) => Array.from({ length: depth }).reduce<unknown>(value => [value], 1);
  expect(contentDigest(key, "id", nested(100))).not.toBeNull();
  expect(contentDigest(key, "id", nested(101))).toBeNull();
});
