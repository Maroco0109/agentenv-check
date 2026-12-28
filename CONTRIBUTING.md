# Contributing

## Reporting a problem

Open an [issue](https://github.com/Maroco0109/agentenv-check/issues) with the command, expected behavior, observed exit code and reason codes. Include the OS, architecture, Node.js version, and provider installation method. A small synthetic fixture is the most useful way to reproduce a missed observation.

Keep real snapshots, plugin inventories, machine paths, and `--local-names` output out of public issues and pull requests.

## Building and testing

Use macOS on Apple Silicon, Bun 1.5.0, and Node.js 22.12 or later for the preview checks. The strict installer tests also use Python 3.11 or newer. Use the source checkout to build and test.

```sh
bun install
bun run typecheck
bun run build
bun test
bun run verify:package
```

`bun install` downloads one development dependency, the TOML parser that the build puts into the CLI. Its license stays in the bundled file, and the build fails if it is missing. The build also fails if `package.json` lists a dependency that users would have to install. `bun run typecheck` installs the compiler and type definitions pinned in `tools/typecheck/bun.lock` into that folder.

The tests start the CLI from source with Bun. To run the same tests against the built CLI on Node.js, build first and give the Node.js executable:

```sh
AGENTENV_CHECK_TEST_NODE="$(which node)" bun test tests/adapters tests/integration tests/e2e
```

CI does this with Node.js 22.12.0, the oldest supported version. Code in `src` must not use Bun-only APIs.

The build writes the executable and its manifest to `dist/`. Package verification checks the exact archive entries, executable mode, size, and SHA-256 digest against that build. It creates an npm tarball and a strict release archive under `work/release/`. Both archives share the executable and manifest. Local verification establishes file integrity. Release provenance requires a published asset and independent verification. [Release decision](docs/release-decision.md)

Use synthetic homes, project folders, PATH entries, and plugin metadata when adding an adapter case. Test expected unknown results for unsupported metadata, ambiguous candidates, missing scope, and unqualified provider execution. Test the relevant command after a change to on-disk state or output, including exit codes and reason codes. Keep personal configuration, identifiers, logs, and credentials out of fixtures and artifacts.

See the [pilot protocol](docs/pilot.md) for the controlled comparison and the [support matrix](docs/support-matrix.md) for the evidence required to expand compatibility.

## Submitting a pull request

1. Work on a branch from the latest default branch. Keep the change focused on one behavior.
2. For fixes, include a regression test that fails before the change. For new sources, include a case where the evidence is unavailable.
3. Keep static discovery offline. Preserve the distinction between installation, configuration, and execution.
4. Describe the user-visible change and the checks you ran. Update the [CLI guide](docs/usage.md) and schemas when their contracts change.

Contributions are covered by the [Apache License 2.0](LICENSE).
