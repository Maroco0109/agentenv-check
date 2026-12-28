# Support matrix

AgentEnv Check 0.1.0 is a source preview. Static adapter evidence comes from synthetic fixtures. The table describes recognizable layouts and fields. Minimum provider versions remain unqualified.

| Environment | Static preview | Verification scope |
| --- | --- | --- |
| macOS on Apple Silicon, Bun 1.5.0 | Inventory, snapshots, comparison, profile lifecycle, and local package verification | Local build and synthetic tests |
| Linux, Windows, Intel Macs, other Bun versions | Compatibility unqualified | Profile writes require macOS. Preview packaging assumes macOS tooling |

| Target | Observable evidence | Limits |
| --- | --- | --- |
| Codex CLI and plugins | `codex` candidates, matching npm package metadata, supported user and project plugin settings, eligible cache manifests and files, and optional supplied installed-list evidence | Project enablement requires the matching trust entry. Multiple cache versions leave the selected payload unknown. Cache and settings leave installation unconfirmed. The supplied list leaves session execution unverified |
| Claude Code CLI and plugins | `claude` candidates, matching npm metadata or recognized native version paths, plugin installation index v2, scope-specific settings, eligible cache files, and optional supplied installed-list evidence including built-ins | User, project, local, and managed installation records retain their scopes. Project and local records must match the selected project. Settings and installation records are local evidence |
| OMX and OMC | `omx` and `omc` candidates and matching npm package metadata. The recognized OMC marketplace plugin is a separate Claude Code plugin observation | Registered hooks, effective behavior, and runtime integration remain unverified |
| Static skill, hook, and MCP settings | Bounded skill presence and configured hook-event and MCP server names in supported user, project, and local sources, including Claude Code user and local servers in `~/.claude.json` and project servers in `.mcp.json` of the selected and parent directories | Codex project trust gates the relevant project sources. Project skills in parent directories and linked skill folders are not read. Real hook execution, skill loading, and MCP connectivity remain unverified |
| Optional installation evidence | Supplied executable versions, receipts, and interruption status. Opt-in bounded local OMX receipt and interruption reads | Supplied values reflect the user observation. Unobserved records leave installation completion unverified |
| ChatGPT and Claude Desktop | Recognized macOS bundle versions and the fixed ChatGPT bundled Codex executable path | Binary property lists and other bundles are unsupported. App metadata leaves CLI versions and Desktop sessions unverified |
| Plugin fingerprint reuse | Optional same-project snapshot index and scan counts for selected plugin files | Reuse depends on matching metadata. Safety checks and manifest declaration reads still run. A bounded partial fingerprint covers only the selected files |
| Account and remote services | Outside the preview | Account-managed plugins and remote MCP versions require separate evidence |
| Gemini CLI | `gemini` candidates and matching `@google/gemini-cli` package metadata | Diagnostic inventory and comparison |
| Hermes Agent | `hermes` candidates, the supported project layout, and uniquely matching detached HEAD and loose source tag when available | Project metadata and source tags leave executable versions unobserved. Diagnostic inventory and comparison |
| Other agent CLIs | Outside the preview | No adapter |

The preview does not start a provider CLI. `doctor --query-provider codex` and `doctor --query-provider claude-code` return `NO_QUALIFIED_OFFLINE_PROVIDER`. The supported provider labels for `probe` are `codex` and `claude-code`. The `hook` fixture is unsupported for both. The `self-test` fixture is an internal synthetic check. [How to interpret evidence](compatibility.md)
