import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const selected = process.env.AGENTENV_CHECK_TEST_NODE;
const source = fileURLToPath(new URL("../src", import.meta.url));
const built = fileURLToPath(new URL("../dist/agentenv-check.js", import.meta.url));

if (selected) {
  const newest = Math.max(...readdirSync(source, { recursive: true, encoding: "utf8" }).map((name) => statSync(join(source, name)).mtimeMs));
  if (statSync(built).mtimeMs < newest) throw new Error("dist is older than src. Run `bun run build` first.");
}

/** Starts the CLI from source, or the built file with the Node executable in AGENTENV_CHECK_TEST_NODE. */
export const cli: readonly string[] = selected ? [selected, built] : [process.execPath, join(source, "cli/main.ts")];

/** The Node executable itself, because a version manager may put a shell shim on PATH. */
export const node = Bun.spawnSync([selected ?? Bun.which("node")!, "-p", "process.execPath"]).stdout.toString().trim();
