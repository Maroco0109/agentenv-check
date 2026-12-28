import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { version as agentenvCheckVersion } from "../package.json";
import type { Change } from "../src/domain/compare";
import type { Envelope } from "../src/domain/model";

const expected = {
  "same-version-content-drift": "CONTENT_CHANGED",
  "plugin-scope-move": "SCOPE_CHANGED",
  "missing-execution-evidence": "EXECUTION_UNVERIFIED",
} as const;

type Task = keyof typeof expected;
type Diagnosis = typeof expected[Task] | "EXECUTION_CONFIRMED" | "EXECUTION_FAILED" | "INCONCLUSIVE" | "OTHER";
const tasks = Object.keys(expected) as Task[];
const diagnoses: readonly Diagnosis[] = [...Object.values(expected), "EXECUTION_CONFIRMED", "EXECUTION_FAILED", "INCONCLUSIVE", "OTHER"];

interface Trial {
  task: Task;
  baseline: Diagnosis;
  candidate: Diagnosis;
  baselineSeconds: number;
  candidateSeconds: number;
}

interface Participant {
  id: string;
  experiencedWithBothClis: boolean;
  baselineSetupSeconds: number;
  candidateSetupSeconds: number;
  trials: Trial[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function seconds(value: unknown, minimum: number) {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum;
}

function validTrial(value: unknown): value is Trial {
  return record(value) && tasks.includes(value.task as Task)
    && diagnoses.includes(value.baseline as Diagnosis) && diagnoses.includes(value.candidate as Diagnosis)
    && seconds(value.baselineSeconds, Number.MIN_VALUE) && seconds(value.candidateSeconds, Number.MIN_VALUE);
}

function validParticipant(value: unknown): value is Participant {
  return record(value) && typeof value.id === "string" && value.id.trim() !== ""
    && value.experiencedWithBothClis === true
    && seconds(value.baselineSetupSeconds, 0) && seconds(value.candidateSetupSeconds, 0)
    && Array.isArray(value.trials) && value.trials.length === tasks.length
    && value.trials.every(validTrial) && new Set(value.trials.map(trial => trial.task)).size === tasks.length;
}

export function evaluateHumanPilot(records: unknown) {
  if (!Array.isArray(records) || records.length !== 3 || !records.every(validParticipant)
    || new Set(records.map(person => person.id.trim())).size !== 3) {
    return { t16: "pending", reason: "REQUIRES_THREE_ELIGIBLE_PARTICIPANTS_WITH_THREE_COMPLETE_PAIRED_TASKS_EACH" } as const;
  }
  const participants: Participant[] = records;

  function summarize(method: "baseline" | "candidate") {
    const counts = { correct: 0, wrong: 0, inconclusive: 0 };
    const elapsed = participants.flatMap(person => person.trials.map((trial, index) => {
      const diagnosis = trial[method];
      if (diagnosis === expected[trial.task]) counts.correct++;
      else if (diagnosis === "INCONCLUSIVE") counts.inconclusive++;
      else counts.wrong++;
      return trial[`${method}Seconds`] + (index === 0 ? person[`${method}SetupSeconds`] : 0);
    }));
    return { ...counts, medianSeconds: elapsed.sort((a, b) => a - b)[4] };
  }

  const baseline = summarize("baseline");
  const candidate = summarize("candidate");
  const medianTimeSavedPercent = (1 - candidate.medianSeconds / baseline.medianSeconds) * 100;
  const meetsThreshold = candidate.correct >= 7 && candidate.wrong === 0 && medianTimeSavedPercent >= 25;
  return { t16: meetsThreshold ? "met" : "below-threshold", baseline, candidate, medianTimeSavedPercent } as const;
}

const entry = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const runtimeVersion = "2.1.0";
const plugin = "pilot-plugin@pilot-market";
const pluginVersion = "1.0.0";

function put(path: string, data: string | object, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data), { mode });
}

// The stand-in reads fixture metadata for version and list. All invocations are audited.
const versionListCommand = `import { appendFileSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
const command = process.argv.slice(2).join(" ");
appendFileSync(process.env.PILOT_CALL_LOG, command + "\\n");
if (command === "--version") console.log(basename(process.argv[1]));
else if (command === "plugin list") {
  const { plugins } = JSON.parse(readFileSync(join(process.env.HOME, ".claude/plugins/installed_plugins.json"), "utf8"));
  console.log(JSON.stringify(Object.entries(plugins).flatMap(([id, rows]) => rows.map(({ version }) => ({ id, version })))));
} else process.exitCode = 2;
`;

interface ReportData {
  before: { label: string };
  after: { label: string };
  changes: Change[];
  session: { before: string; after: string };
}

function runScenario(root: string, task: Task) {
  const project = join(root, "project");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const executable = join(home, ".local/share/claude/versions", runtimeVersion);
  const callLog = join(root, "calls");
  const installPath = join(home, ".claude/plugins/cache/pilot-market/pilot-plugin", pluginVersion);
  const installedPlugins = join(home, ".claude/plugins/installed_plugins.json");
  const userSettings = join(home, ".claude/settings.json");
  const projectSettings = join(project, ".claude/settings.json");
  const skill = join(installPath, "skills/example/SKILL.md");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin);
  put(executable, `#!${process.execPath}\n${versionListCommand}`, 0o700);
  symlinkSync(executable, join(bin, "claude"));

  const env = { HOME: home, PATH: bin, TMPDIR: root, XDG_STATE_HOME: join(root, "state"),
    PILOT_CALL_LOG: callLog, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  function run(file: string, args: string[], allowedCodes: number[]) {
    const result = Bun.spawnSync([process.execPath, file, ...args], { env, cwd: project, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode === null || !allowedCodes.includes(result.exitCode) || result.stderr.length > 0) {
      throw new Error(`${task}: ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.toString().trim()}`);
    }
    return { exit: result.exitCode, output: result.stdout.toString().trim() };
  }

  function versionList() {
    return {
      runtimeVersion: run(executable, ["--version"], [0]).output,
      plugins: JSON.parse(run(executable, ["plugin", "list"], [0]).output) as { id: string; version: string }[],
    };
  }
  function cli(args: string[], allowedCodes: number[]) {
    const { exit, output } = run(entry, [...args, "--project", project, "--json"], allowedCodes);
    return { exit, report: JSON.parse(output) as Envelope };
  }

  const settings = { enabledPlugins: { [plugin]: true } };
  function writeIndex(scope: "user" | "project") {
    const row = { version: pluginVersion, installPath, scope, ...(scope === "project" ? { projectPath: project } : {}) };
    put(installedPlugins, { version: 2, plugins: { [plugin]: [row] } });
  }
  writeIndex("user");
  put(userSettings, settings);
  put(join(installPath, ".claude-plugin/plugin.json"), { version: pluginVersion });
  put(skill, "Synthetic skill revision A\n");

  function capture(label: string) {
    const baseline = versionList();
    const snapshot = cli(["snapshot", "save", label], [0]);
    if (!record(snapshot.report.data) || snapshot.report.data.label !== label) throw new Error(`${task}: missing snapshot`);
    if (task === "missing-execution-evidence") {
      const { report } = cli(["probe", "--provider", "claude-code", "--fixture", "self-test", "--snapshot", label], [0]);
      if (!report.reasons.includes("SYNTHETIC_FIXTURE_ONLY") || !record(report.data) || report.data.eventCount !== 1) {
        throw new Error(`${task}: expected one synthetic event for ${label}`);
      }
    }
    return baseline;
  }

  const before = capture("before");
  if (task === "same-version-content-drift") put(skill, "Synthetic skill revision B\n");
  if (task === "plugin-scope-move") {
    writeIndex("project");
    rmSync(userSettings);
    put(projectSettings, settings);
  }
  const after = capture("after");
  const { exit, report } = cli(["report", "--from", "before", "--to", "after"], [0, 1, 3]);
  const { before: from, after: to, changes, session } = report.data as ReportData;
  if (from.label !== "before" || to.label !== "after") throw new Error(`${task}: unexpected comparison snapshots`);
  const pluginChanges = changes.filter(change => change.provider === "claude-code" && change.kind === "plugin");
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  const reason = pluginChanges[0]?.reasons[0];
  let diagnosis: Diagnosis = "INCONCLUSIVE";
  if (session.before !== "unverified" || session.after !== "unverified") diagnosis = "OTHER";
  else if (changes.length === 1 && pluginChanges.length === 1 && pluginChanges[0].reasons.length === 1
    && (reason === "CONTENT_CHANGED" || reason === "SCOPE_CHANGED")) diagnosis = reason;
  else if (changes.length === 0 && report.unknown.includes("NO_SESSION_EVIDENCE")) diagnosis = "EXECUTION_UNVERIFIED";

  if (readFileSync(callLog, "utf8") !== "--version\nplugin list\n--version\nplugin list\n") {
    throw new Error(`${task}: unexpected synthetic runtime invocation`);
  }

  return {
    task, expected: expected[task],
    baseline: { before, after, changed, diagnosis: changed ? "OTHER" : "INCONCLUSIVE" },
    candidate: {
      diagnosis, reportExit: exit, reportResult: report.result, session,
      reasons: [...new Set([...report.reasons, ...report.unknown, ...changes.flatMap(change => change.reasons)])].sort(),
      pluginChanges: pluginChanges.map(change => ({
        reasons: change.reasons,
        before: change.before && { version: change.before.version, scope: change.before.scope },
        after: change.after && { version: change.after.version, scope: change.after.scope },
      })),
    },
  };
}

function runSyntheticPilot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-check-pilot-")));
  try {
    const scenarios = tasks.map(task => runScenario(join(root, task), task));
    const ok = scenarios.every(item => !item.baseline.changed && item.candidate.diagnosis === item.expected);
    return {
      kind: "synthetic-offline", agentenvCheckVersion, bunVersion: Bun.version,
      platform: process.platform, architecture: process.arch, ok, scenarios,
      humanPilot: { participants: 0, pairedTasks: 0, t16: "pending" },
      distributionExpansion: "blocked-pending-human-trials",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (process.argv.length === 4 && process.argv[2] === "--evaluate") {
    const decision = evaluateHumanPilot(JSON.parse(readFileSync(process.argv[3], "utf8")));
    console.log(JSON.stringify(decision, null, 2));
    process.exitCode = decision.t16 === "met" ? 0 : 1;
  } else if (process.argv.length === 2) {
    const baseline = runSyntheticPilot();
    console.log(JSON.stringify(baseline, null, 2));
    process.exitCode = baseline.ok ? 0 : 1;
  } else {
    console.error("Usage: bun scripts/pilot.ts [--evaluate trials.json]");
    process.exitCode = 2;
  }
}
