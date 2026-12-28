import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Envelope, Inventory } from "../../src/domain/model";
import { discoverExtensions } from "../../src/providers/extensions";
import { readSnapshot, saveSnapshot } from "../../src/storage/snapshots";
import { cli } from "../cli";

const secret = "extension-private-canary";
const events = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest",
  "Notification", "SubagentStart", "SubagentStop", "Stop",
];

function fixture(run: (paths: {
  home: string;
  project: string;
  state: string;
  trust: (trusted: boolean) => string;
  put: (base: string, path: string, value: string | object) => string;
  cli: (args: string[], json?: boolean) => { output: string; exit: number | null };
}) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-extensions-")));
  const home = join(root, secret + "-home");
  const project = join(root, secret + "-project");
  const state = join(root, "state");
  mkdirSync(home);
  mkdirSync(project);
  try {
    run({
      home, project, state,
      trust: (trusted) => `[projects.${JSON.stringify(project)}]\ntrust_level = "${trusted ? "trusted" : "untrusted"}"\n`,
      put(base, path, value) {
        const full = join(base, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, typeof value === "string" ? value : JSON.stringify(value));
        return full;
      },
      cli(args, json = true) {
        const result = Bun.spawnSync([...cli, ...args, "--project", project, ...(json ? ["--json"] : [])], {
          cwd: project, env: { HOME: home, XDG_STATE_HOME: state, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
          stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
        });
        expect(result.stderr.toString()).toBe("");
        return { output: result.stdout.toString(), exit: result.exitCode };
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("P9 enumerates configured hook events and MCP names only, with scoped and nested skills", () => fixture(({ home, project, state, trust, put, cli }) => {
  const userConfig = trust(true) + `[mcp_servers.${secret}-one]\ncommand = "${secret}-command"\nargs = ["${secret}-arg"]\n[mcp_servers.two]\nurl = "https://${secret}.invalid"\n[mcp_servers.three]\n[mcp_servers.three.env]\nKEY = "${secret}-env"\n[hooks.state]\nschema = 1\n`;
  const config = put(home, ".codex/config.toml", userConfig);
  const group = { matcher: secret, hooks: [{ type: "command", command: secret }] };
  put(home, ".codex/hooks.json", { hooks: Object.fromEntries(events.map((event) => [event, [group, group]])) });
  put(home, ".claude/settings.json", { hooks: { Stop: [group], PreToolUse: [group] }, mcpServers: { ignored: { command: secret } } });
  put(home, ".claude.json", {
    oauthAccount: secret,
    mcpServers: { [`${secret}-user`]: { command: secret }, second: { url: secret } },
    projects: {
      [project]: { history: [secret], mcpServers: { local: { command: secret } } },
      [home]: { mcpServers: { elsewhere: { command: secret } } },
    },
  });
  put(project, ".claude/settings.local.json", { hooks: { Stop: [group] }, mcpServers: { local: { command: secret } } });
  put(project, ".claude/settings.json", { hooks: {}, mcpServers: { project: { command: secret } } });
  put(project, ".mcp.json", { mcpServers: { project: { command: secret } } });
  put(home, `.codex/skills/${secret}-skill/SKILL.md`, secret);
  put(project, `.codex/skills/${secret}-skill/SKILL.md`, secret);
  put(home, ".codex/skills/.system/nested/SKILL.md", secret);
  put(home, ".agents/skills/synced/vendor-a/nested/SKILL.md", secret);
  put(home, ".agents/skills/synced/vendor-b/nested/SKILL.md", secret);
  put(home, ".claude/skills/synced/vendor-a/nested/SKILL.md", secret);
  put(home, ".claude/skills/no-marker/README.md", secret);
  put(home, ".agents/skills/.trash/archived/SKILL.md", secret);

  const result = cli(["doctor"]);
  expect(result.exit).toBe(0);
  const report = JSON.parse(result.output) as Envelope & { data: Inventory };
  const { observations, extensionSources } = report.data;
  const withFields = (provider: string, kind: string, scope: string) =>
    observations.filter((row) => row.provider === provider && row.kind === kind && row.scope === scope);
  expect(withFields("codex", "hook", "user")).toHaveLength(9);
  expect(withFields("codex", "mcp", "user")).toHaveLength(3);
  expect(withFields("claude-code", "hook", "user")).toHaveLength(2);
  expect(withFields("claude-code", "hook", "local")).toHaveLength(1);
  expect(withFields("claude-code", "mcp", "project").map((row) => row.source)).toEqual(["claude-mcp"]);
  expect(withFields("claude-code", "mcp", "user").map((row) => row.source)).toEqual(["claude-user-config", "claude-user-config"]);
  expect(withFields("claude-code", "mcp", "local").map((row) => row.source)).toEqual(["claude-user-config"]);
  const skills = observations.filter((row) => row.kind === "skill");
  expect(skills).toHaveLength(6);
  expect(skills.filter((row) => row.source === "agents-skills").map((row) => row.provider)).toEqual(["codex", "codex"]);
  expect(new Set(observations.map((row) => row.id)).size).toBe(observations.length);
  expect(observations.every((row) => row.enabled === null && row.loaded === null && row.verified === null)).toBe(true);
  expect(extensionSources?.every((row) => row.coverage === "complete")).toBe(true);
  expect(result.output).not.toContain(secret);
  expect(cli(["doctor"], false).output).not.toContain(secret);
  expect(cli(["doctor", "--local-names"], false).output).toContain(secret + "-skill");
  expect(cli(["doctor", "--local-names"], false).output).not.toContain(secret + "-command");
  expect(existsSync(state)).toBe(false);
  expect(readFileSync(config, "utf8")).toBe(userConfig);
}));

test("P9 source coverage separates empty, malformed, unsafe, bounded, and untrusted observations", () => fixture(({ home, project, trust, put, cli }) => {
  put(home, ".codex/config.toml", trust(false));
  put(home, ".claude/settings.json", { hooks: { Stop: [{}], PreToolUse: secret } });
  put(project, ".mcp.json", " ".repeat(256 * 1024 + 1));
  put(project, ".codex/config.toml", "[invalid_toml");
  put(project, ".codex/hooks.json", { hooks: { Stop: [{}] } });
  mkdirSync(join(home, ".agents"), { recursive: true });
  symlinkSync(home, join(home, ".agents/skills"));
  put(home, ".claude/skills/fixture/deep/layer/four/SKILL.md", secret);
  const enabled = put(project, ".claude/settings.local.json", { hooks: { Stop: [{}] } });
  if (process.getuid?.() !== 0) chmodSync(enabled, 0o000);

  const { extensionSources, observations } = discoverExtensions(home, project);
  const row = (source: string, kind: string, scope: string) =>
    extensionSources.find((item) => item.source === source && item.kind === kind && item.scope === scope);
  expect(row("codex-config", "mcp", "user")).toMatchObject({ coverage: "complete" });
  expect(row("codex-config", "mcp", "project")).toMatchObject({ coverage: "unknown", reason: "EXTENSION_PROJECT_TRUST_UNCONFIRMED" });
  expect(row("codex-hooks", "hook", "project")).toMatchObject({ coverage: "unknown", reason: "EXTENSION_PROJECT_TRUST_UNCONFIRMED" });
  expect(row("codex-hooks", "hook", "user")).toMatchObject({ coverage: "complete" });
  expect(row("claude-settings", "hook", "user")).toMatchObject({ coverage: "partial", reason: "EXTENSION_SOURCE_INVALID" });
  expect(row("claude-settings", "mcp", "user")).toBeUndefined();
  expect(row("claude-user-config", "mcp", "user")).toMatchObject({ coverage: "complete" });
  expect(row("agents-skills", "skill", "user")).toMatchObject({ coverage: "unknown", reason: "EXTENSION_SOURCE_UNSAFE" });
  expect(row("claude-skills", "skill", "user")).toMatchObject({ coverage: "unknown", reason: "EXTENSION_SOURCE_LIMIT" });
  expect(row("claude-mcp", "mcp", "project")).toMatchObject({ coverage: "unknown", reason: "EXTENSION_SOURCE_LIMIT" });
  if (process.getuid?.() !== 0) {
    expect(row("claude-settings-local", "hook", "local")).toMatchObject({ coverage: "unknown", reason: "EXTENSION_SOURCE_UNAVAILABLE" });
  }
  expect(observations.filter((item) => item.provider === "codex")).toEqual([]);
  expect(cli(["doctor"]).exit).toBe(3);
  put(home, ".codex/config.toml", trust(true));
  const trusted = discoverExtensions(home, project).extensionSources;
  expect(trusted.find((item) => item.source === "codex-config" && item.scope === "project"))
    .toMatchObject({ coverage: "unknown", reason: "EXTENSION_SOURCE_INVALID" });
}));

test("P9 snapshot diff requires comparable enumeration independently for skills, hooks, and MCP", () => fixture(({ home, project, state, trust, put, cli }) => {
  put(home, ".codex/config.toml", trust(true));
  const skill = put(project, ".agents/skills/example/SKILL.md", secret);
  const hooks = put(project, ".codex/hooks.json", { hooks: { Stop: [{}] } });
  const mcp = put(project, ".mcp.json", { mcpServers: { demo: { command: secret } } });
  put(home, ".codex/plugins/cache/example/unrelated/local/.codex-plugin/plugin.json", { version: "1.0.0" });
  const saved = cli(["snapshot", "save", "configured"]);
  expect(saved.exit).toBe(0);
  const scope = (JSON.parse(saved.output) as Envelope).scope.projectId!;
  const snapshot = (label: string) => join(state, "agentenv-check", "projects", scope, `snapshot-${label}.json`);

  rmSync(skill);
  put(project, ".codex/hooks.json", { hooks: {} });
  put(project, ".mcp.json", { mcpServers: {} });
  expect(cli(["snapshot", "save", "empty"]).exit).toBe(0);
  const after = JSON.parse(readFileSync(snapshot("empty"), "utf8")).inventory as Inventory;
  expect(after.observations.some((item) => item.kind !== "plugin")).toBe(false);
  expect(after.extensionSources?.every((row) => row.coverage === "complete")).toBe(true);
  for (const [before, after] of [["configured", "empty"], ["empty", "configured"]]) {
    const diff = cli(["diff", before!, after!]);
    expect(diff.exit).toBe(1);
    const parsed = JSON.parse(diff.output);
    expect(parsed.data.changes.map((row: { kind: string }) => row.kind).sort()).toEqual(["hook", "mcp", "skill"]);
    expect(diff.output).not.toContain(secret);
  }
  put(home, ".codex/config.toml", trust(false));
  rmSync(hooks);
  symlinkSync(mcp, hooks);
  put(project, ".mcp.json", "{");
  const unobserved = cli(["snapshot", "save", "unobserved"]);
  expect(unobserved.exit).toBe(0);
  expect((JSON.parse(unobserved.output) as Envelope).unknown).toContain("EXTENSION_SOURCE_INVALID");
  const unclear = cli(["diff", "configured", "unobserved"]);
  const result = JSON.parse(unclear.output);
  expect(unclear.exit).toBe(3);
  expect(result.data.changes).toEqual([]);
  expect(result.unknown).toContain("EXTENSION_SOURCE_NOT_COMPARABLE");
}));

test("Claude user and local MCP servers come from the user configuration, past the settings size limit", () => fixture(({ home, project, put, cli }) => {
  const history = "x".repeat(512 * 1024);
  const config = (user: object, local: object, key = project) =>
    put(home, ".claude.json", { history, mcpServers: user, projects: { [key]: { mcpServers: local } } });
  config({}, {});
  expect(cli(["snapshot", "save", "none"]).exit).toBe(0);
  config({ shared: {} }, { mine: {} });
  expect(cli(["snapshot", "save", "both"]).exit).toBe(0);
  const diff = cli(["diff", "none", "both"]);
  expect(diff.exit).toBe(1);
  expect(JSON.parse(diff.output).data.changes.map((row: { after: { kind: string; scope: string } }) =>
    [row.after.kind, row.after.scope]).sort()).toEqual([["mcp", "local"], ["mcp", "user"]]);

  const alias = join(home, "alias");
  symlinkSync(project, alias);
  const local = () => {
    const { observations, extensionSources } = discoverExtensions(home, project);
    const source = extensionSources.find((row) => row.source === "claude-user-config" && row.scope === "local");
    return [observations.filter((row) => row.scope === "local").length, source?.coverage, source?.reason];
  };
  config({}, { mine: {} }, alias);
  expect(local()).toEqual([1, "complete", undefined]);
  config({}, { mine: {} }, home);
  expect(local()).toEqual([0, "complete", undefined]);
  put(home, ".claude.json", { projects: { [project]: { mcpServers: [] } } });
  expect(local()).toEqual([0, "unknown", "EXTENSION_SOURCE_INVALID"]);
  put(home, ".claude.json", { projects: [] });
  expect(local()).toEqual([0, "unknown", "EXTENSION_SOURCE_INVALID"]);
  put(home, ".claude.json", "{");
  expect(local()).toEqual([0, "unknown", "EXTENSION_SOURCE_INVALID"]);
  put(home, ".claude.json", " ".repeat(8 * 1024 * 1024 + 1));
  expect(local()).toEqual([0, "unknown", "EXTENSION_SOURCE_LIMIT"]);
}));

test("Claude local MCP servers follow the enclosing repository and the main checkout of a worktree", () => fixture(({ home, project, put }) => {
  const other = join(home, "other");
  const local = (selected: string) => {
    const { observations, extensionSources } = discoverExtensions(home, selected);
    const source = extensionSources.find((row) => row.source === "claude-user-config" && row.scope === "local");
    return [observations.filter((row) => row.kind === "mcp" && row.scope === "local").length, source?.coverage, source?.reason];
  };
  const child = join(project, "packages/app");
  mkdirSync(child, { recursive: true });
  mkdirSync(join(other, "nested"), { recursive: true });
  const server = { mcpServers: { demo: {} } };
  put(home, ".claude.json", { projects: { [project]: server, [other]: { mcpServers: { one: {}, two: {} } } } });

  // Outside Git a folder uses only its own entry.
  expect(local(child)).toEqual([0, "complete", undefined]);
  mkdirSync(join(project, ".git/worktrees/linked"), { recursive: true });
  mkdirSync(join(project, ".git/modules/module"), { recursive: true });
  put(project, ".git/worktrees/linked/commondir", "../..\n");
  expect(local(project)).toEqual([1, "complete", undefined]);
  expect(local(child)).toEqual([1, "complete", undefined]);

  const linked = join(project, ".git/worktrees/linked");
  put(other, ".git", `gitdir: ${linked}\n`);
  for (const recorded of [join(other, ".git"), relative(linked, join(other, ".git"))]) {
    put(linked, "gitdir", recorded + "\n");
    expect(local(other)).toEqual([1, "complete", undefined]);
    expect(local(join(other, "nested"))).toEqual([1, "complete", undefined]);
  }
  // A moved worktree, whose recorded path is gone, and a copied one both use their own folder.
  for (const recorded of [join(home, "gone/.git"), join(project, ".git")]) {
    put(linked, "gitdir", recorded + "\n");
    expect(local(other)).toEqual([2, "complete", undefined]);
  }
  put(other, ".git", `gitdir: ${join(project, ".git/modules/module")}\n`);
  expect(local(other)).toEqual([2, "complete", undefined]);
  put(other, ".git", "unrecognized");
  expect(local(other)).toEqual([0, "unknown", "EXTENSION_SOURCE_UNAVAILABLE"]);
  rmSync(join(other, ".git"));
  symlinkSync(join(project, ".git"), join(other, ".git"));
  expect(local(other)).toEqual([2, "complete", undefined]);
}));

test("Claude project MCP servers include every parent directory", () => fixture(({ home, project, state, put, cli }) => {
  const nested = join(project, "packages/app");
  mkdirSync(nested, { recursive: true });
  const above = dirname(project);
  const servers = (...names: string[]) => ({ mcpServers: Object.fromEntries(names.map((name) => [name, { command: secret }])) });
  const observed = () => {
    const names = new Map<string, string>();
    const { observations, extensionSources } = discoverExtensions(home, nested, names);
    const source = extensionSources.find((row) => row.source === "claude-mcp");
    return [observations.filter((row) => row.source === "claude-mcp").map((row) => names.get(row.id)), source?.coverage, source?.reason];
  };
  expect(observed()).toEqual([[], "complete", undefined]);
  put(nested, ".mcp.json", servers("near", "shared"));
  put(project, ".mcp.json", servers("root", "shared"));
  put(above, ".mcp.json", servers("above"));
  expect(observed()).toEqual([["above", "near", "root", "shared"], "complete", undefined]);
  put(project, ".mcp.json", "{");
  expect(observed()).toEqual([["above", "near", "shared"], "partial", "EXTENSION_SOURCE_INVALID"]);
  rmSync(join(project, ".mcp.json"));
  rmSync(join(nested, ".mcp.json"));

  expect(cli(["snapshot", "save", "one"]).exit).toBe(0);
  put(above, ".mcp.json", servers("above", "second"));
  expect(cli(["snapshot", "save", "two"]).exit).toBe(0);
  expect(cli(["diff", "one", "two"]).exit).toBe(1);

  // A record that covered only the selected directory cannot show that a parent server is new.
  const projects = join(state, "agentenv-check/projects");
  const options = { home, stateHome: state };
  const inventory = readSnapshot("two", readdirSync(projects)[0]!, options).inventory;
  const older: Inventory = {
    ...inventory, observations: inventory.observations.filter((row) => row.source !== "claude-mcp"),
    extensionSources: inventory.extensionSources!.map((row) => row.source === "claude-mcp" ? { ...row, method: "extensions-v1" } : row),
  };
  saveSnapshot("older", older, options);
  const diff = cli(["diff", "older", "two"]);
  expect(diff.exit).toBe(3);
  expect(JSON.parse(diff.output)).toMatchObject({ unknown: ["EXTENSION_SOURCE_NOT_COMPARABLE"], data: { changes: [] } });
}));

test("unread skill locations block only what they could hide", () => fixture(({ home, state, put, cli }) => {
  const target = join(home, "elsewhere");
  put(target, "SKILL.md", secret);
  put(home, ".claude/skills/kept/SKILL.md", secret);
  put(home, `.claude/skills/.${secret}/notes.md`, secret);
  symlinkSync(target, join(home, ".claude/skills/linked"));
  const save = (label: string) => {
    const result = cli(["snapshot", "save", label]);
    expect(result.exit).toBe(0);
    expect(result.output).not.toContain(secret);
  };
  const diff = (from: string, to: string) => {
    const result = cli(["diff", from, to]);
    const { data, unknown } = JSON.parse(result.output);
    return [result.exit, data.changes.map((row: { reasons: string[] }) => row.reasons[0]), unknown];
  };
  const limits = ["EXTENSION_CONTENT_NOT_OBSERVED", "EXTENSION_SOURCE_PARTIALLY_OBSERVED"];
  save("base");
  put(home, ".claude/skills/added/SKILL.md", secret);
  save("added");
  expect(diff("base", "added")).toEqual([1, ["OBSERVATION_ADDED"], limits]);
  expect(diff("added", "base")).toEqual([1, ["OBSERVATION_REMOVED"], limits]);
  expect(diff("base", "base")).toEqual([0, [], limits]);

  // A skill replaced by a link may still exist behind it.
  rmSync(join(home, ".claude/skills/added"), { recursive: true });
  symlinkSync(target, join(home, ".claude/skills/added"));
  save("replaced");
  expect(diff("added", "replaced")).toEqual([3, [], ["EXTENSION_SOURCE_NOT_COMPARABLE"]]);

  // A limit without a known location never allows a comparison.
  for (let index = 0; index < 256; index++) mkdirSync(join(home, `.claude/skills/empty-${index}`));
  const row = discoverExtensions(home, home).extensionSources.find((item) => item.source === "claude-skills");
  expect(row?.reason).toBeDefined();
  expect(row?.unresolved).toBeUndefined();

  const projects = join(state, "agentenv-check/projects");
  const options = { home, stateHome: state };
  const inventory = readSnapshot("base", readdirSync(projects)[0]!, options).inventory;
  const source = inventory.extensionSources!.find((item) => item.unresolved)!;
  expect(source.unresolved).toHaveLength(2);
  for (const change of [
    { unresolved: [] }, { unresolved: [secret] }, { unresolved: source.unresolved!.toReversed() },
    { coverage: "complete" as const, reason: undefined }, { method: "extensions-v1" as const },
  ]) {
    const extensionSources = inventory.extensionSources!.map((item) => item === source ? { ...item, ...change } : item);
    expect(() => saveSnapshot("invalid", { ...inventory, extensionSources }, options)).toThrow("INVALID_SNAPSHOT_INVENTORY");
  }
}));

test("a skill above other skills never makes them look added or removed", () => fixture(({ home, project, state, put, cli }) => {
  const target = join(home, "elsewhere");
  put(target, "SKILL.md", secret);
  put(home, ".claude/skills/group/x/SKILL.md", secret);
  put(home, ".claude/skills/group/_drafts/notes.md", secret);
  const changes = (from: string, to: string) => {
    const result = cli(["diff", from, to]);
    return [result.exit, JSON.parse(result.output).data.changes.map((row: { reasons: string[] }) => row.reasons[0])];
  };
  const parent = join(home, ".claude/skills/group/SKILL.md");
  const compare = (name: string) => {
    cli(["snapshot", "save", `${name}-without`]);
    put(home, ".claude/skills/group/SKILL.md", secret);
    cli(["snapshot", "save", `${name}-with`]);
    rmSync(parent);
    return [changes(`${name}-without`, `${name}-with`), changes(`${name}-with`, `${name}-without`)];
  };
  // The unsupported folder name is a gap only while no skill sits above it, so this pair stays unresolved.
  expect(compare("named")).toEqual([[3, []], [3, []]]);
  rmSync(join(home, ".claude/skills/group/_drafts"), { recursive: true });
  expect(compare("complete")).toEqual([[1, ["OBSERVATION_ADDED"]], [1, ["OBSERVATION_REMOVED"]]]);
  symlinkSync(target, join(home, ".claude/skills/linked"));
  expect(compare("linked")).toEqual([[1, ["OBSERVATION_ADDED"]], [1, ["OBSERVATION_REMOVED"]]]);
  rmSync(join(home, ".claude/skills/linked"));

  put(home, ".claude/skills/group/SKILL.md", secret);
  const observed = () => {
    const names = new Map<string, string>();
    const { observations, extensionSources } = discoverExtensions(home, project, names);
    const source = extensionSources.find((row) => row.source === "claude-skills" && row.scope === "user")!;
    return {
      names: observations.filter((row) => row.source === "claude-skills").map((row) => names.get(row.id)).sort(),
      coverage: source.coverage, reason: source.reason, unresolved: source.unresolved?.length,
    };
  };
  const complete = { names: ["group", "x"], coverage: "complete" as const, reason: undefined, unresolved: undefined };
  // Ordinary skill contents are not gaps, whatever their folder names and depth.
  put(home, ".claude/skills/group/__cache__/a/b/c/d/e/data.txt", secret);
  expect(observed()).toEqual(complete);
  put(home, ".claude/skills/group/a/b/c/d/deep/SKILL.md", secret);
  expect(observed()).toEqual({ ...complete, names: ["deep", "group", "x"] });
  put(home, ".claude/skills/group/__cache__/SKILL.md", secret);
  expect(observed()).toEqual({ names: ["deep", "group", "x"], coverage: "partial", reason: "EXTENSION_SOURCE_INVALID", unresolved: 1 });
  rmSync(join(home, ".claude/skills/group/__cache__"), { recursive: true });

  // Beyond the nested limit, only the parent is listed and its contents are one unread location.
  for (let index = 0; index < 64; index++) put(home, `.claude/skills/group/many/s${index}/SKILL.md`, secret);
  expect(observed()).toEqual({ names: ["group"], coverage: "partial", reason: "EXTENSION_SOURCE_LIMIT", unresolved: 1 });

  // Earlier records did not look below a skill.
  rmSync(join(home, ".claude/skills/group/many"), { recursive: true });
  cli(["snapshot", "save", "current"]);
  const options = { home, stateHome: state };
  const inventory = readSnapshot("current", readdirSync(join(state, "agentenv-check/projects"))[0]!, options).inventory;
  saveSnapshot("older", {
    ...inventory, observations: inventory.observations.filter((row) => row.source !== "claude-skills"),
    extensionSources: inventory.extensionSources!.map((row) => row.source === "claude-skills" ? { ...row, method: "extensions-v1" } : row),
  }, options);
  expect(changes("older", "current")).toEqual([3, []]);
}));
