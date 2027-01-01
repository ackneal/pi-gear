# pi-gear

**pi-gear is a [Pi coding-agent](https://github.com/earendil-works/pi-coding-agent) extension that adds macOS-sandboxed Bash, filesystem and network policy, task planning, researcher, worker, and reviewer subagents, and Language Server Protocol (LSP) tools.**

## What pi-gear adds to Pi

- **Sandboxed Bash** through [Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime) on macOS. Initialization failures block Bash instead of falling back to the host.
- **Filesystem policy** for Pi's `read`, `edit`, and `write` tools, including path normalization and symlink-aware checks.
- **Network policy and observation** (`observe` and `strict` modes) for sandboxed Bash.
- **Task state and Plan UI** through the `task_state` tool.
- **Session team** with read-only researchers and reviewers, implementation workers, and configurable model defaults.
- **LSP tools** for diagnostics, definitions, and references.
- **Loop guard** advisory check-ins during long agent runs.

## Install

Install pi-gear through Pi's package manager:

```sh
pi install git:github.com/ackneal/pi-gear
```

Requirements: Node.js 22.19 or newer, Bun 1.3.13, Pi coding-agent and pi-tui >=1.11.0 <2.0.0, and macOS when sandboxing is enabled. Both `node` and `bun` must be on `PATH` when Pi starts (including when Pi is launched from an editor or GUI).

Pi's git install flow runs `npm install` in its managed checkout, so pi-gear's package dependencies—including `@ff-labs/fff-bun` and its platform-specific native package—are installed automatically. It does not install the Bun runtime itself. You do not need to run `bun install` in pi-gear's checkout.

If startup reports that Bun or the file finder is unavailable, check the environment seen by Pi:

```sh
node --version   # v22.19.0 or newer
bun --version    # 1.3.13
```

Update installed Pi packages with:

```sh
pi update --extensions
```


## Configuration location and JSON Schema

pi-gear loads policy from:

```text
~/.pi/agent/gear/config.json
```

More precisely, it uses `<PI_CODING_AGENT_DIR>/gear/config.json`. If that file does not exist, the repository's [`config.json`](packages/pi-gear/config.json) is used as the default and copyable example. An invalid user config fails closed; pi-gear does not silently fall back to defaults.

Copy the **complete** [bundled config](packages/pi-gear/config.json) to the user config path before editing it. From the repository root, run the following to create a new file without replacing an existing one.

```sh
gear_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/gear"
mkdir -p "$gear_dir" && cp -n packages/pi-gear/config.json "$gear_dir/config.json"
```

The user file replaces the bundled policy. Empty rule arrays remove the bundled sensitive-file and network rules. The examples below are fragments. Edit the corresponding fields in your copy and keep existing rules and risk domains. Compare your file with the bundled version after updates.

`$schema` is optional metadata and does not affect runtime behavior. Unknown fields and invalid values are rejected. The complete contract is in [`config.schema.json`](packages/pi-gear/config.schema.json).

## Researcher web search

The researcher uses Exa by default. To use Firecrawl first, add the `firecrawl` entry to the Gear configuration above (`~/.pi/agent/gear/config.json` by default). If you used a separate `gear.json` during testing, move only its `firecrawl` entry. For an environment variable:

```json
{ "firecrawl": { "apiKey": { "source": "env", "name": "FIRECRAWL_API_KEY" } } }
```

On macOS, you can name the service of a generic password in Keychain instead:

```json
{ "firecrawl": { "apiKey": { "source": "keychain", "service": "firecrawl" } } }
```

Gear reads only the selected source. Do not put the key itself in `config.json`. If the credential cannot be read, Gear warns and uses Exa. Invalid settings are rejected by the shared configuration parser. If no key source is configured, Gear uses Exa without a warning. With a key, the researcher can call Firecrawl search and scrape; it falls back to Exa when Firecrawl is unavailable or does not provide enough evidence.

## Sandbox configuration

Sandboxing defaults to enabled, including when `sandbox` or `sandbox.enabled` is omitted:

```json
{
  "sandbox": {
    "enabled": true
  }
}
```

When enabled, pi-gear replaces Pi's Bash tool and `user_bash` operations with Sandbox Runtime implementations. If initialization or dependency checks fail, Bash remains unavailable; there is no automatic host fallback.

To intentionally use Pi's normal host Bash:

```json
{
  "sandbox": {
    "enabled": false
  }
}
```

With sandboxing disabled, pi-gear does not initialize Sandbox Runtime or replace Pi's Bash behavior. **Bash commands execute directly on the host.** Each new interactive session shows one warning; headless sessions do not prompt. Filesystem guards for Pi's `read`, `edit`, and `write` tools remain active. Read-only teammates lose Bash access. Ask the coordinator to run checks that require a shell.

## Filesystem and network policy

Filesystem selectors may be workspace-relative, absolute, or begin with `~/`. Access is `deny`, `read-only`, or `read-write`; more restrictive matching rules take precedence. A rule with `"follow": true` also authorizes the symlink-resolved target, while explicit target deny rules still win.

The bundled file policy permits read-only access to global skills under `~/.agents/skills`. To enable this in an existing policy, append `{ "path": "~/.agents/skills", "access": "read-only" }` to `filesystem.rules`. This does not grant access to symlink targets outside the directory. Add a separate read-only rule for a trusted target if needed. Skill discovery alone does not grant file access.

Unapproved outside-workspace file-tool access requires confirmation in interactive sessions and is denied in headless sessions. Sensitive credential paths are denied by the bundled policy. Review policy changes before use.

Network rules live under `sandbox.network` and use a DNS host, optional wildcard subdomain, and optional port:

```json
{
  "sandbox": {
    "network": {
      "strictAllowlist": false,
      "rules": [
        { "host": "github.com", "access": "allow" },
        { "host": "*.githubusercontent.com", "access": "allow" },
        { "host": "example.com:443", "access": "deny" }
      ]
    }
  }
}
```

Rules apply only to sandboxed Bash. `sandbox.network.mode` defaults to `"observe"` (`strictAllowlist: false`), which automatically allows and logs proxied destinations while enforcing explicit deny rules and alerting on configured `riskDomains`. Set `mode: "strict"` (or `strictAllowlist: true`) to deny unknown hosts. Direct localhost traffic bypasses the proxy. When sandboxing is disabled, host Bash networking is not governed by this policy.

## LSP configuration

LSP support is enabled only when `lsp` is present. Servers start lazily and are never installed automatically.

```json
{
  "lsp": {
    "idleTimeoutMinutes": 15,
    "servers": [
      {
        "extensions": [".ts", ".tsx", ".js", ".jsx"],
        "languageIds": {
          ".ts": "typescript",
          ".tsx": "typescriptreact",
          ".js": "javascript",
          ".jsx": "javascriptreact"
        },
        "command": ["tsc", "--lsp", "--stdio"]
      }
    ]
  }
}
```

Each extension may belong to only one server. `languageIds` must map every configured extension and no others. Commands run with `shell: false` from the workspace root. `idleTimeoutMinutes` defaults to 15; use `0` to disable idle shutdown. An empty `servers` array disables all servers.

## Approvals and macOS notifications

Configure optional approval wait limits and macOS desktop notifications in `~/.pi/agent/gear/config.json`:

```json
{
  "approvals": {
    "timeoutSeconds": 0
  },
  "notifications": {
    "enabled": true,
    "onAgentSettled": true,
    "sound": "default"
  }
}
```

- `approvals.timeoutSeconds` defaults to `0` (wait indefinitely until you reply, press `Esc`, or end the session). Set a positive number to enforce a deadline across `request_command` and outside-workspace file approvals. Both dialogs report OSC 7501 `blockedKind: "permission"` on supporting terminals.
- On macOS interactive `tui` sessions outside SSH, Gear uses optional system `terminal-notifier` (`brew install terminal-notifier`) with per-session `-group` IDs to notify on pending approvals and on `agent_settled` when the host window is not frontmost (checked via `lsappinfo`). Clicking a banner activates the originating terminal or opens the VS Code / Cursor / Zed workspace; Gear does not use `osascript` / `Script Editor.app` fallback or expose direct Approve buttons on banners.
- Persistent banners require setting System Settings → Notifications → `terminal-notifier` to **Alerts**. Clicking focuses the app/project window rather than an individual terminal tab. If the host app bundle ID cannot be detected, focus detection and click-to-focus are unavailable (shown in `/gear:doctor`).

## Commands and tools

- **`/gear:sandbox`** — opens an interactive selection UI to toggle sandbox, network (`observe`/`strict`), and external read/write (`ask`/`deny`) modes (applied on restart) or authorize an external path.
- **`/gear:doctor`** — reports sandbox state (enabled and available, enabled but unavailable, or disabled by configuration), SRT version, filesystem/network modes and observation coverage, subagent settings, LSP availability, and `terminal-notifier` notification status.
- **`/gear:plan`** — shows the current task plan without starting a model turn.
- **`/gear:agent-model`** — sets persistent model and thinking defaults by canonical agent definition ID in `~/.pi/agent/gear/runtime.json` (schema v2; legacy v1 `researcher`/`worker`/`reviewer` keys migrate in memory to `gear:*`).
- **`/gear:agents`** — select the active agent.
- **`/gear:team`** — shows the current team, workflow, tracked work items, and recent board posts without starting a model turn.
- **`task_state`** — manages a goal, outcome steps, constraints, and decision-relevant findings.
- **`diagnostics`** — returns LSP diagnostics for changed files or the workspace.
- **`navigation`** — resolves definitions or references with 1-based positions.
- **`team`** — shows team status, manages optional workflows, retires members, and resets or switches named teams (`reset(goal?, team?)`).
- **`team_board_post`** — posts an update, assigns work to named teammates, optionally creates a tracked Work Item (`track: true`), or reports an outcome (`workItemId` + `report: "active" | "blocked" | "completed"`). `detail` accepts up to 16,000 Unicode characters. For longer reports, summarize the findings in `detail` and put shared artifact paths in `refs` when available.
- **`team_board_list`** — lists recent summaries and detail references. Use `cursor` to page through older posts.
- **`team_board_read`** — opens the full text for a post using its `detailRef`.

Successful Pi `edit` and `write` calls synchronize matching LSP files and report new or changed diagnostics automatically.

## Session team

Pi acts as the coordinator. By default it can assign work to `researcher` (`gear:researcher`) for read-only research, `worker` (`gear:worker`) for implementation, or `reviewer` (`gear:reviewer`) for read-only code inspection and verification. Use an ID such as `worker-auth` or `reviewer-tests` to give separate assignments to multiple teammates of the same alias. There is no team startup step. For example, the coordinator can call:

```js
team_board_post({
  summary: "Cover the missing login case",
  detail: "Add a regression test for an expired session. Stop when the focused test passes.",
  assign: ["worker-auth"],
  targetFiles: ["src/auth/login.test.ts"],
  track: true,
})
```

For parallel edits, use one post per managed member and declare non-overlapping paths in `targetFiles`. Gear rejects overlapping declared scopes between different members while their assignments are queued or running, and rejects multi-writer assignments in one post. Omitted scopes are not checked, and `targetFiles` does not grant or restrict file access; filesystem and sandbox policy still apply.

With `track: true`, `team_board_post` atomically creates a single-owner Work Item and returns its `workItemId`. Only the owner or `coordinator` may report its outcome with `report: "active" | "blocked" | "completed"`; `completed` requires a non-blank `detail` and binds `resultRef` to that post's `detailRef`. Retiring an owner or failing before reporting marks unresolved owned work as `blocked` without overwriting already submitted outcomes; a turn that settles cleanly without a handoff or report leaves owned work `active` (unresolved) and notifies `coordinator`. Reassigning a `blocked` item to its owner transitions it back to `active` when the retry turn starts (unless a newer `report: "blocked"` was committed).

You can also define custom named rosters in `~/.pi/agent/gear/config.json` under `teams` (mapping member aliases to discovered Agent Definition IDs and optional non-`coordinator` workflow roles), then switch with `team({ action: "reset", team: "<team-id>" })`. The initial active team (including an overridden `teams.default`) is validated at startup; other named teams are validated before resetting the active run so project-scoped agents in other teams do not block startup, and `/gear:doctor` lists all known agents along with active/inactive/disabled and missing-agent status.

Teammates start on demand and retain their own in-memory child sessions. They receive only the new assignments, not the coordinator's conversation. Different members can work in parallel within the team and agent limits; an already busy member queues new assignments. Turn duration limits apply to active turns, not idle sessions. Teammates inherit user skills. Model resolution follows: `/gear:agent-model` override > explicit `/gear:agent-model` inherit-main > `AgentDefinition.model.preferred` > main model. Settings changes apply to newly opened sessions, not already retained sessions. Child sessions have their own tools and extensions, but run in the same OS process.

A teammate hands off by assigning the next member or `coordinator` in a board post. A post without `assign` is a passive update and does not wake anyone. Gear notifies the coordinator when assigned to a post or when a teammate turn fails, stalls, or ends without a handoff. These notifications queue while the coordinator is busy. The coordinator can end its turn without stopping teammates. Use `team_board_read` for full post details when a notification includes a `detailRef`.

Use `team` with `action: "start_workflow"`, a `goal`, and a workflow ID (`implement-review`, `fix-verify`, or `research-synthesis`) to apply stage-specific handoff rules (validated against the active team's roles). Use `advance` to move stages and `clear_workflow` to remove those rules without clearing the board. Use `retire` with member IDs to close selected teammates, or `reset` (with optional `goal` and `team`) to close all teammates and start a fresh board with no workflow. The board and retained teammate sessions do not carry over to a new or resumed Pi session.

## Fix and verify with a team

For a failing session-expiry test:

1. Use `task_state` to create a step whose `doneWhen` says that expired sessions are rejected and the targeted test passes. Start the optional `fix-verify` workflow with `team`.
2. Assign a worker with `team_board_post`. Pass the reference from `task_state` as `planStep` and declare the files the worker expects to edit in `targetFiles`. Ask the worker to set `replyTo` to the assignment's post number when reporting or handing off the fix.
3. Advance the workflow to verification. Before running the test or assigning a reviewer, call `plan_check` with `action: "begin"`, the `step` reference, workspace-relative `files` covering the source and test inputs, and a `check` name such as the test command. After the check, record `action: "record"`, `captureId`, `result`, and `summary`. Reuse the check name on a rerun. Gear compares the selected file contents and records the outcome supplied by the coordinator.
4. Open `/gear:plan` to see what was delivered and what needs attention. Expand it for results and acceptance criteria. Use `/gear:team` for live teammates, queues, and recent posts. Both commands show the same plan follow-ups. Once the acceptance criterion is met, complete the step with `task_state`.

On resume, linked handoffs still show as delivered. A passive progress update stays visible without counting as a handoff. An unfinished assignment without a linked delivery needs reassignment when its team is gone. Use the reassignment reference from `task_state show` as `team_board_post.reassign` and assign one teammate. The replacement inherits the step and clears the old reminder. Changed or unreadable check inputs need re-verification, even for a completed step. Gear never restarts those turns automatically. A completed plan with linked activity stays visible until you replace or clear it.

## Developer API

```ts
import { init } from "pi-rostrix";

const runtime = init(pi);
```

`init(pi, options?)` returns the shared `Runtime`. Options `autoLoadDefinitions`, `autoRegisterTaskTools`, and `autoRegisterAgentControls` default to enabled. Later calls can enable disabled features without duplicate registration or replacement of runtime state.

An agent definition describes a role and its policies. Resolving it applies definition inheritance and supplied parent limits without creating a session or starting a task. Activating it applies tools, MCP registrations, and prompt settings to the existing session without changing conversation history, model, or thinking level.

Rostrix also supports standalone delegation. When enabled, its `delegate` tool returns a `taskId` for `subagent_observe` or `subagent_cancel`, and background notifications follow each task's `wakeOn` settings. Rostrix retains up to 100 settled task records in memory by default; SDK callers can set `TaskControllerOptions.maxRetainedTasks` to a positive integer. Gear's board tools use post sequences and `detailRef` values instead of task IDs.

Shutdown cancels active tasks and disposes the runtime; reload creates a new runtime.

## Native Pi Code Mode and harness efficiency

pi-gear uses Pi 1.11.0's native primitives rather than replacing Pi's agent loop, tools, or compaction:

- **Cache-aware prompt composition:** Gear writes its static Plan/Team policy into Pi's native `systemPromptOptions.sections.pi_gear_context` (removing it when inactive) instead of forcing a full system prompt replacement, preserving prompt-cache prefixes and explicit external `forceSystemPrompt` overrides across reload, branch, compaction, and resume.
- **Session metrics and benchmark runner:** The live monitor (`ui/monitor/state.ts`, `footer.ts`, `index.ts`) tracks weighted session cache hit rate (returning `undefined` on non-caching providers or when cache fields are unavailable) and separates outer model-visible tool calls from nested executions (`nestedCalls`) without adding extra hook overhead to ordinary TUI sessions. `SessionMetricsObserver`, `SessionMetricsCollector`, and `aggregateSessionMetrics` (`ui/monitor/metrics.ts`) provide opt-in, bounded-memory, non-sensitive measurement across Main and retained `SessionSwarm` child sessions (tagged with `#40` `runId`, `memberId`, and `workId` carrying the active `workItemId`, tracking wall time vs cumulative multi-session wall time, request-to-first-delta latency, outer vs nested duration, parallel critical path, result bytes, compaction counts, and retries — captured automatically for `SessionSwarm` children, and for Main when SDK hosts forward `AgentSessionEvent`s to `observeRetryEvent`) when callers pass `{ metrics }` to `setupExtension`. `packages/pi-gear/benchmarks/fixtures.ts` and `runner.ts` run repeatable offline Phase 1–4 comparisons (`node --experimental-strip-types packages/pi-gear/benchmarks/runner.ts`) as well as opt-in live provider runs (`--live --provider <provider> --model <model>`, with optional `--extension <path>` for custom provider extensions such as `pi-agy-bridge`).
- **Opt-in Code Mode:** Native Code Mode remains opt-in in Main sessions (for example `defaultTools: ["+codemode"]`, `codemode.mode: "on"`, `codemode.inlineBudget: 0` in Pi settings), preserving direct tools rather than defaulting to `"only"`. Child sessions decouple Code Mode eligibility from MCP presence, default to `models: false`, enforce resolver-authorized default-hidden MCP exposure (including dynamic MCP `list_changed` updates), mark mutating control-plane tools (`team`, `team_board_post`, `task_state`, `request_command`, `delegate`, `task_cancel`, `task_wait`) as `model-only`, and fail closed on nested outside-workspace Ask prompts (`read`, `edit`, `write`, `find`, `grep`). Subagent Code Mode remains opt-in and disabled by default pending live multi-provider evidence and per-role rollout criteria.
- **Tool output efficiency (narrow TAP 13/14 projection):** `execution/output-projection.ts` deterministically folds benign passing cases in large top-level `bash` outputs validated as TAP 13/14 test reports while preserving every failure, diagnostic YAML block, warning, skip/todo directive, bail-out, summary, exit code, readable `fullOutputPath` reference, and Pi's `structuredContent` for programmatic/Code Mode consumers. Small outputs, unknown formats, >1MB truncated streams, images, non-`bash` tools, nested Code Mode calls, and explicit full-result requests (`PI_GEAR_RAW_OUTPUT=1` in the command or `PI_GEAR_DISABLE_OUTPUT_PROJECTION=1` in the environment) pass through untouched; Gear intentionally does not include a generic output compressor or LLM summarizer.

## Security behavior and limitations

- Sandbox failures fail closed only when sandboxing is enabled. Explicitly disabling sandboxing opts into direct host command execution.
- File paths are checked for traversal, symlink escape, and dangling-symlink writes, but authorization remains a preflight check and cannot eliminate all filesystem races.
- Workspace `grep` filters content exposure through filesystem policy. Workspace `find` intentionally provides path discovery without per-file content-read filtering. Pi's builtin recursive `ls` remains outside filesystem-policy guarding.
- Network policy defaults to `observe` (allows non-denied proxied hosts and logs destinations as best-effort telemetry, flagging configured `riskDomains`). Switch to `strict` via `/gear:sandbox` to deny unlisted hosts; SRT's macOS violation monitor provides best-effort denial telemetry.
- Researcher queries may be sent to the remote Exa and grep.app MCP services. These MCP connections are separate from sandboxed Bash network policy and approval. Understand this external trust and privacy boundary before using researcher.
- Sandboxed Bash launches via `/bin/sh -c` with a sanitized runtime environment (stripping secret-like variables and shell startup hooks); an active `SSH_AUTH_SOCK` Unix socket is forwarded automatically so `git` / `ssh` can authenticate through `ssh-agent` without exposing SSH private key files (`~/.ssh/id_*`, `~/.ssh/*_key`, `**/*.pem`, `**/*.key`). Avoid passing sensitive credentials through environment overrides.
- `sandbox.network.allowLocalBinding: true` enables wildcard local bind/inbound on macOS Seatbelt; `allowLocalPorts` permits outbound localhost connections on the listed ports; `allowUnixSockets` permits explicit literal socket paths. `enableWeakerNetworkIsolation` is enabled so Go-based CLIs (such as `gh`) can reach macOS `com.apple.trustd.agent` for TLS verification while network traffic remains routed through the SRT proxy.
- `filesystem.externalRead` and `filesystem.externalWrite` (`"ask"` or `"deny"`) and `sandbox.enabled` / `sandbox.network.mode` are frozen at session startup so `/gear:sandbox` changes take effect only after restart. Approval-derived rules are tagged `source: "approval"` and cannot override explicit `deny` or configured `read-only` restrictions.
- Pi's native Bash/MCP/Code Mode spill files are written by the host process to `os.tmpdir()` with `0o600` permissions. Gear's filesystem guard tracks regular non-symlink Pi spill files created by that session's own tool results, allows read-only file-tool access (`read`) to those session-owned spills (still never overriding explicit `deny`, and keeping writes and cross-session file-tool reads blocked under `externalRead: "deny"`), and removes tracked files best-effort on session shutdown. Because Pi 1.11.0 still allocates spill paths in the shared `os.tmpdir()`, same-process agents and macOS Seatbelt sandboxed `bash` (which does not deny-read `os.tmpdir()`) are not OS-isolated from `os.tmpdir()`. Gear isolates sandboxed Bash writes to the workspace and a per-session scratch directory (`TMPDIR` / `XDG_CACHE_HOME`), while enforcing explicit `deny` rules on sensitive paths (`~/.ssh/id_*`, `~/.ssh/*_key`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.npmrc`, `~/.pypirc`, `~/.netrc`, `~/.git-credentials`, `~/.docker/config.json`, `~/.config/gcloud`, `~/.pi/agent/{auth.json,settings.json,gear/config.json,extensions}`, `**/.env`, `**/.env.*`, `**/*.pem`, `**/*.key`). Native file tools (`read`/`edit`/`write`/`find`/`grep`) remain application-guarded for outside-workspace access, and `request_command` remains available in the main interactive session for one-shot, explicitly approved host commands (never in child sessions).
- Sandbox Runtime currently supports macOS. LSP uses one session working directory as its workspace root and does not discover monorepo roots.

## Development

For local hacking, clone the repository and install with Bun:

```sh
git clone https://github.com/ackneal/pi-gear.git ~/Developer/pi-gear
cd ~/Developer/pi-gear
bun install
```

Load the checkout by adding it to `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "extensions": [
    "~/Developer/pi-gear"
  ]
}
```

Then run:

```sh
bun run typecheck
bun run test
```

Sandbox integration tests require macOS, `/usr/bin/sandbox-exec`, and permission to create Runtime sockets under `/tmp/claude`; restricted environments may report `EPERM`.

`packages/pi-gear/` contains the coding-agent extension. `packages/pi-rostrix/` provides agent definitions, activation, and task execution.

Released under the [MIT License](LICENSE).
