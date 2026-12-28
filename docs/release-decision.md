# Release decision

**Decision** · AgentEnv Check 0.1.0 is available as an [Apache-2.0](../LICENSE) source preview. The npm package remains private. The preview covers static inventory, project-scoped comparison, managed profile state, and local package checks.

| Evidence | Decision |
| --- | --- |
| Synthetic adapter, state, and packaging coverage | Use for local evaluation of inventory, comparison, and recovery |
| Local payload verification and simulated strict installation | Treat package integrity and activation as locally tested. Public provenance remains unverified |
| Isolated offline query and hook execution on real providers | No qualified Codex or Claude Code combination. Keep these operations gated |
| Controlled comparison and human trials | The preview classified all three synthetic cases correctly. The controlled version-and-list baseline was inconclusive in all three. Human accuracy, elapsed time, and install friction remain unmeasured |

The [pilot protocol](pilot.md) describes the comparison and the criteria for reconsidering wider distribution. The [support matrix](support-matrix.md) lists qualified preview scope.

## Before publishing installable releases

1. Confirm package ownership, the registry name, the release workflow and the assets to publish. Include the license with each distribution. The strict installer currently expects only the executable and its manifest. Plan for license delivery before distributing that archive.
2. Finish the human pilot before expanding distribution. Qualify exact provider, OS, and version combinations before claiming live offline query or hook support.
3. Build both archives from one reviewed revision and verify their shared payload and file lists. For a GitHub release, publish an explicitly attached archive to an immutable release and generate a build attestation in the designated workflow. Independently verify the downloaded asset against the approved repository, tag, and signer workflow before installing it.
4. For npm, coordinate first registration and namespace ownership separately. Configure Trusted Publishing for the approved GitHub-hosted workflow. Verify the first published artifacts and their provenance before advertising a verified install path.

The existing preview workflow assembles CI artifacts. External distribution, release signing or attestation setup, registry publishing, and outreach require separate approval. If verification of a published asset fails, stop recommending installation and document the affected version.
