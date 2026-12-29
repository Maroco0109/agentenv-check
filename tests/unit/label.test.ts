import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWithTimeLabel, timeLabel } from "../../src/cli/history";
import type { Inventory } from "../../src/domain/model";

test("a default label is the local date and time", () => {
  expect(timeLabel(new Date(2026, 0, 5, 7, 8, 9))).toBe("2026-01-05_07-08-09");
  // A machine that runs in UTC cannot tell local time from UTC, so two zones are set explicitly.
  const history = new URL("../../src/cli/history.ts", import.meta.url).href;
  const script = `import { timeLabel } from ${JSON.stringify(history)}; console.log(timeLabel(new Date("2026-12-31T20:00:00Z")));`;
  for (const [zone, label] of [["Asia/Seoul", "2027-01-01_05-00-00"], ["America/St_Johns", "2026-12-31_16-30-00"]]) {
    const result = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, TZ: zone } });
    expect(result.stdout.toString().trim()).toBe(label!);
  }
});

test("saves within the same second get a suffix, up to nine", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agentenv-label-")));
  try {
    const inventory: Inventory = { projectId: "a".repeat(64), coverage: "complete", observations: [], reasons: [] };
    const now = new Date(2026, 0, 5, 7, 8, 9);
    const save = () => saveWithTimeLabel(inventory, { home, stateHome: join(home, "state") }, now).label;
    const label = "2026-01-05_07-08-09";
    expect(Array.from({ length: 9 }, save)).toEqual([label, ...Array.from({ length: 8 }, (_, index) => `${label}-${index + 2}`)]);
    expect(save).toThrow("STATE_FILE_EXISTS");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
