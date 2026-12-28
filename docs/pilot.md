# Controlled comparison and pilot

**Status** · Source preview. Packaged distribution is on hold. The offline comparison passed all three synthetic cases. T16 is pending with zero participants and zero completed human task pairs. The offline run establishes what the two workflows can report on the controlled inputs. Human diagnosis accuracy and time savings remain unmeasured.

## Offline comparison

From a checkout with Bun installed, run:

```sh
bun scripts/pilot.ts
bun test tests/e2e/pilot.test.ts
```

Each case runs in a separate project with an absolute temporary `HOME`, state directory, and `PATH` containing only a synthetic `claude` stand-in. The stand-in's two commands read the fixture's runtime version and installed plugin IDs and versions. The baseline compares their before and after outputs. AgentEnv Check runs its actual CLI to save snapshots and produce a report. The execution-evidence case also runs the internal event self-test against each snapshot. The script audits the stand-in invocations and removes the temporary files on exit. The comparison requires no vendor tools, credentials, or network.

The baseline is limited to the two fields collected by the stand-in. Vendor versions and list formats may expose other evidence. The human baseline can use the full output of its assigned tools.

| Case | Controlled change | Version and plugin list | AgentEnv Check report |
| --- | --- | --- | --- |
| Same-version content drift | Edit one observed plugin file within the same installed user scope and file set. Keep plugin version `1.0.0`. | Equal; inconclusive | `CONTENT_CHANGED`, exit 1 |
| Plugin scope move | Move the installed and enabled plugin from user to project scope, keeping its version and payload. | Equal; inconclusive | `SCOPE_CHANGED`, exit 1 |
| Missing execution evidence | Keep inventory stable and record one successful internal event per snapshot. Omit any live provider session. | Equal; inconclusive | `NO_SESSION_EVIDENCE` and `SYNTHETIC_FIXTURE_ONLY`, exit 3. Both snapshots show `unverified`. |

Recorded with AgentEnv Check 0.1.0 on macOS arm64 and Bun 1.5.0. The diagnosis totals were 3 correct and 0 wrong for AgentEnv Check, and 3 inconclusive for the controlled baseline. The script reports its own platform, versions, case outcomes, and pending human gate as JSON.

## T16 human trial

After separate recruitment approval, enroll three people with prior experience using both Codex and Claude Code. Use disposable profiles and controlled projects. Pin and record the preview artifact version and the installed CLI and helper versions. Prepare two equivalent, independently seeded variants of each case above, with different synthetic plugin IDs or contents. Keep the ground truth with the facilitator.

Each participant diagnoses each of the three tasks once with the usual vendor CLI and helper workflow (such as drskill) and once with the preview. Give the two methods different variants of the task. Keep each task pair together, alternate the method order, and rotate task order. One assignment is:

| Participant | First pair | Second pair | Third pair | Method order in each pair |
| --- | --- | --- | --- | --- |
| A | Content | Scope | Execution | Baseline first, preview first, baseline first |
| B | Scope | Execution | Content | Preview first, baseline first, preview first |
| C | Execution | Content | Scope | Baseline first, preview first, baseline first |

Assign variant A to the first method and variant B to the second within each pair. For each method, use equivalent initial evidence. For the preview, provide access to the before and after fixture states so the participant can capture the appropriate snapshots. Give the baseline access to the same states through its normal workflow. Withhold the injected change and expected answer until the pair is complete.

Time each method's setup once per participant, including installation and any setup required to make that method ready. Independently time each diagnosis from the start of investigation to the submission of a classification and cited evidence. Charge each method's setup time to its first task only. Use the median of the nine elapsed totals for each method, and compute the percentage reduction from the baseline median. Track failed setup, incomplete tasks, and timeouts with a reason. An incomplete pair cannot count toward the nine required pairs.

Use these scoring rules:

- `CONTENT_CHANGED` requires identifying the observed content change under an unchanged displayed version and scope.
- `SCOPE_CHANGED` requires identifying the user-to-project move.
- `EXECUTION_UNVERIFIED` requires identifying that the available evidence cannot establish live execution. A passed internal test establishes only its synthetic event.
- Use `INCONCLUSIVE` for honest uncertainty that does not identify the expected cause. A mismatched classification, unsupported execution claim (`EXECUTION_CONFIRMED` or `EXECUTION_FAILED`), or other affirmative wrong diagnosis (`OTHER`) counts as wrong.

The numeric gate requires at least seven correct preview classifications, zero wrong classifications, and at least 25% lower median diagnosis time with setup included. This is an internal decision threshold for a small comparison. Record both methods' counts and medians, versions, trial environment, unrun attempts with reasons, and unresolved issues. Hold expansion if the trial remains incomplete or misses the gate. Meeting T16 satisfies the human evidence requirement for a separate release decision.

### Evaluate the results

```sh
bun scripts/pilot.ts --evaluate trials.json
```

Supply a local JSON array for three eligible participants with distinct anonymous IDs. Each entry includes `id`, `experiencedWithBothClis`, `baselineSetupSeconds`, `candidateSetupSeconds`, and three `trials` in actual attempt order. Each trial includes `task` (the script's case ID), `baseline` and `candidate` (scored classifications), and `baselineSeconds` and `candidateSeconds` (diagnosis time excluding setup). Use the classifications above and the task IDs `same-version-content-drift`, `plugin-scope-move`, and `missing-execution-evidence`. Report machine fixture results independently of this input.

The evaluator reports `met`, `below-threshold`, or `pending` based on complete eligible records. It exits 0 only when the T16 numeric gate is met. Keep the assessment notes and input local.
