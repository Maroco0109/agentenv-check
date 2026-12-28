# Contributing

## Reporting a problem

Open an [issue](https://github.com/Maroco0109/agentenv-check/issues) with the command, expected behavior, observed exit code and reason codes. Include the OS, architecture, Bun version, and provider installation method. A small synthetic fixture is the most useful way to reproduce a missed observation.

Keep real snapshots, plugin inventories, machine paths, and `--local-names` output out of public issues and pull requests.

## Building and testing

Use macOS on Apple Silicon and Bun 1.5.0 for the preview checks. The strict installer tests also use Python 3.11 or newer. Use the source checkout to build and test.

```sh
bun run typecheck
bun run build
bun test
bun run verify:package
```

Bun 1.5.0 removes the lockfile for a dependency-free package. The build checks that dependency groups in `package.json` are empty. Build and test directly from a checkout without installing dependencies. `bun run typecheck` is the exception. It installs the compiler and type definitions pinned in `tools/typecheck/bun.lock` into that folder and leaves the root package dependency-free.

The build writes the Bun executable and its manifest to `dist/`. Package verification checks the exact archive entries, executable mode, size, and SHA-256 digest against that build. It creates an npm tarball and a strict release archive under `work/release/`. Both archives share the executable and manifest. Local verification establishes file integrity. Release provenance requires a published asset and independent verification. [Release decision](docs/release-decision.md)

Use synthetic homes, project folders, PATH entries, and plugin metadata when adding an adapter case. Test expected unknown results for unsupported metadata, ambiguous candidates, missing scope, and unqualified provider execution. Test the relevant command after a change to on-disk state or output, including exit codes and reason codes. Keep personal configuration, identifiers, logs, and credentials out of fixtures and artifacts.

See the [pilot protocol](docs/pilot.md) for the controlled comparison and the [support matrix](docs/support-matrix.md) for the evidence required to expand compatibility.

## Submitting a pull request

1. Work on a branch from the latest default branch. Keep the change focused on one behavior.
2. For fixes, include a regression test that fails before the change. For new sources, include a case where the evidence is unavailable.
3. Keep static discovery offline. Preserve the distinction between installation, configuration, and execution.
4. Describe the user-visible change and the checks you ran. Update the [CLI guide](docs/usage.md) and schemas when their contracts change.

Contributions are covered by the [Apache License 2.0](LICENSE).
