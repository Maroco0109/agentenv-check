# Installation and recovery

AgentEnv Check has an npm installation path and a separate strict release installation path. Install only through the method you expect to maintain. If two copies appear on PATH, use `doctor --verify` to identify the conflict and invoke the intended copy by its full path.

## First-run verification

The standalone installer requires Python 3.11 or newer, Bun, and a separately trusted GitHub CLI. Obtain and review `scripts/strict_install.py` through a trusted copy of the source before running it. Use an explicitly attached release archive with its original filename. The repository, release tag and signer workflow must come from the release publisher's documented policy.

For example, substitute the confirmed repository and the trusted executable paths below once a release exists.

```sh
python3 scripts/strict_install.py install agentenv-check-0.1.0.tar.gz \
  --repo OWNER/REPO --tag v0.1.0 --workflow .github/workflows/release.yml \
  --gh /path/to/gh --bun /path/to/bun
```

The installer checks the asset against the release and then checks the build attestation for the same repository, tag ref and signer workflow. It checks the archive contents, manifest, SHA-256, executable mode and CLI version before activating a new version. The conservative archive limits are 4 MiB compressed and 8 MiB expanded. A failed check leaves the existing active version in place. The installation path is `~/.local/share/agentenv-check-strict/current/agentenv-check`.

The active link points to a single release selected after verification. If you choose to add the `current` directory to PATH, the executable uses Bun from that PATH at run time. `doctor --verify` can compare its local manifest and identify PATH resolution. The installer verifies provenance separately through GitHub, and `doctor` reports what it can establish from the installation itself.

## Rollback and removal

```sh
python3 scripts/strict_install.py rollback
python3 scripts/strict_install.py uninstall
```

Rollback checks the previous release against its local verification receipt before activation. It reports an error if that release is missing or edited. If installation was interrupted, rerun the same verified install. Unactivated staging directories and prior verified releases can remain in the private strict install directory. Uninstall removes the active link and retains verified assets and diagnostic history. A link outside the installer's own activation directories is preserved.

For npm-based installation, use the package manager's equivalent commands to reinstall a known exact earlier version or remove the global package. To remove a selected project's AgentEnv Check profile, use `agentenv-check detach --project PATH` to preview and repeat with `--apply` before removing the executable. This command preserves profiles edited after application. The project receipts and snapshots stay in local state, independent of the package.

Local packaging and recovery tests use temporary homes and a simulated GitHub verifier. Real release verification depends on a published, attested release.

## Interrupted project apply

Retry `agentenv-check apply --plan LABEL.json --project PATH` after an interruption. If the runtime inventory changed and the original plan can no longer run, use `agentenv-check apply --plan LABEL.json --project PATH --abort-pending`. This records the cancellation only when the same plan is pending and its original profile still matches. The command preserves the profile and prior receipts. If the new profile was already written, retry the original apply to finish its record. For other profile edits, keep the files and resolve the conflicting changes before retrying. After a successful cancellation, create and apply a fresh plan.
