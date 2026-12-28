export const evidenceFlags = ["--evidence-stdin", "--harnessctl-readonly"] as const;

type Spec = {
  flags?: readonly string[];
  values?: readonly string[];
  positionals?: boolean;
};

export function parseArgs(args: readonly string[], spec: Spec) {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (spec.flags?.includes(arg) && !flags.has(arg)) {
      flags.add(arg);
    } else if (spec.values?.includes(arg) && !values.has(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) return null;
      values.set(arg, value);
    } else if (spec.positionals && !arg.startsWith("-")) {
      positionals.push(arg);
    } else {
      return null;
    }
  }
  return { flags, values, positionals };
}
