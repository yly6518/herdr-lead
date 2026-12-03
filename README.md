# herdr-lead

English | [简体中文](README.zh-CN.md)

Give the Lead a local development task in a Herdr Desktop project Space, then step away from the terminal. In v0.2.0-alpha.1, the Lead assigns work, waits for results, collects review findings, and sends fixes and retests back to the original Worker. The goal is to run this sequence continuously within the authorized project scope and contact you only when there is a result ready to review, a real design decision to resolve, or a blocker it cannot recover from.

High-impact operations follow the authorization already granted. If a push, merge into the main branch, deployment, external message, persistent data deletion, or write of task artifacts outside the project requires authorization, the Lead explains the impact and asks for approval in a single request before proceeding. The whole workflow runs on one computer without an intranet server. The launcher uses Node.js and has no third-party runtime dependencies.

## Why a separate workspace

A chat instruction such as “you are the Lead” gets summarized by `/compact` and is absent from new sessions. Putting that instruction in the project's `AGENTS.md` would give dispatch instructions to every Worker launched from the repository. herdr-lead puts the role in the rules file of a separate workspace. CLIs that support project rules can reload it in new sessions and recover it from the original file after compaction. Claude Code imports the same rules through a one-line `@AGENTS.md` reference.

Antigravity loads workspace rules through the default `agy` session and requires no custom `--agent` role. Taking default usage as **1×**, project experience has seen custom Agents consume about **4×** the quota. Actual usage depends on the model, account, and server-side policy. Codex and Claude Code likewise use their standard CLI sessions and are metered under their respective plans.

```mermaid
flowchart LR
    U["Herdr Desktop + / hc run"] --> L
    subgraph Lead["Lead Workspace"]
        L["Default CLI session"]
        R["AGENTS.md · Dispatch handbook · notes/"] --> L
    end
    subgraph Project["Target Project + Workers"]
        P["Project code and rules"]
        W["Worker · Target repository or worktree"]
        W -->|"Edit and test"| P
    end
    L -->|"Read context"| P
    L -->|"Assign work or request fixes via MCP"| W
    L -->|"wait for status · read the current round's output"| W
```

The launcher saves the invocation directory or `--target` in `HERDR_TARGET_DIR`, then switches to `~/.config/herdr-lead/workspace` and sets `HERDR_ROLE=lead`, `HERDR_LEAD_WORKSPACE`, and `HERDR_LEAD_AGENT`. Workers start directly in the project directory and usually load only that project's rules. File permissions, user-level skills, and control through hc remain shared under the same OS account.

In a Herdr terminal that provides `HC_TERMINAL_ID`, the launcher sets `herdr.role=lead`, `herdr.lead_agent`, `herdr.lead_cli`, `herdr.lead_target`, and a unique `herdr.lead_session` before starting the Lead. The last effective explicit model comes from the Agent configuration or CLI arguments and is written to both `HERDR_LEAD_MODEL` and `herdr.lead_model`. On exit or launch failure, the launcher checks the session label before restoring the outer Lead's labels or clearing the current session's labels. If ownership still cannot be read after retries, it leaves the labels as they are.

Codex Lead starts in the Lead workspace with `--no-daemon -s workspace-write` by default. The launcher uses only the Lead workspace as a writable project root, with handoff notes stored in its `notes/` directory. `$HERDR_TARGET_DIR` supplies the target path. The project remains read-only when it lies outside the sandbox's writable roots. Use Codex's `--add-dir` to explicitly add a writable root. The default agy and Claude Code configurations use `--add-dir` to include the project directory, with access governed by each CLI.

Use `herdr-lead codex -- -s read-only` for a read-only Lead session. When resuming with `herdr-lead codex -- resume`, Codex handles sandbox permissions and the launcher still supplies the Lead MCP configuration. For the bundled `codex` entry, if the local `~/.config/herdr-lead/agents.json` still uses the old factory arguments `["--no-daemon", "--add-dir", "{target_dir}"]`, the launcher maps them to `["--no-daemon"]` at runtime.

## Quick Start

You need Node.js `>= 20.0.0`, Herdr Desktop (herdr-app), a working herdr-core / `hc` setup, and at least one signed-in Agent CLI. There are no third-party runtime dependencies, so `npm install` is unnecessary.

Make sure `~/.local/bin` is on your `PATH`, or use `--bin-dir <dir>` during installation to select a different directory already on your `PATH`. Copy this repository's clone URL and paste it when the terminal prompts for it.

```sh
printf 'Repository clone URL: '
read -r kit_url
git clone "$kit_url" herdr-lead
cd herdr-lead
./bin/herdr-lead.mjs list
./bin/herdr-lead.mjs install --dry-run
./bin/herdr-lead.mjs install
```

The model names in the default `workers.json` must match your CLI and subscription channel. Before assigning your first task, run `herdr-lead workers` in a regular terminal to check the tiers and models, then adjust `~/.config/herdr-lead/workers.json` as needed. To specify a Lead model, you can also edit `agents.json` in the same directory. Run `herdr-lead spawn --dry-run` in the Lead terminal in Herdr to preview the launch arguments. For the same preview from a regular terminal, pass `--space <space-id> --tab <tab-id>` explicitly.

By default, `herdr-lead install` syncs the bundled `mods/` into `~/.config/herdr-app/mods/`. It skips `RECIPE.md`, `preview.png`, `.DS_Store`, and the private top-level `assets/` directory in each Mod. `~/.config/herdr-lead/installed-mods.json` records SHA-256 hashes by resolved deployment path. With `HERDR_APP_HOME` set to a different location, each deployment is updated and uninstalled independently. The legacy flat manifest applies only to the default deployment. Upgrades update or remove managed files whose contents are unchanged. The same cleanup applies if the entire bundled `mods/` directory is removed. Use `--force` to overwrite files with the same names and `--dry-run` to preview changes.

### Opening Team Board

In the Herdr Desktop command palette, run **Open Team State Overlay** to open the board as an overlay.

For a persistent right sidebar, copy a layout whose top-level `type` is `"row"`. For example, copy the built-in `main.json` to `~/.config/herdr-app/layouts/team.json`. Append the block below to the copy's top-level `children` array. Switch to that layout, then use **Toggle Team State Sidebar** in the command palette to show or hide the sidebar.

```json
{
  "id": "team-sidebar",
  "type": "block",
  "size": { "px": 300 },
  "min": 220,
  "max": 460,
  "background": "chrome",
  "content": { "mod": "team-board" }
}
```

### Launching a Lead

In Herdr Desktop, open the Space for the **target project**, click **+**, and select a registered Lead entry. The installer updates `~/.config/herdr-app/programs.json`. To launch from a terminal, preview the same target first, then launch from the actual project path.

```sh
herdr-lead agy --target /path/to/project --dry-run
hc run --cwd /path/to/project -- herdr-lead agy
```

Once the session opens, ask the Lead to report its role, current directory, and target directory. The current directory should be the Lead workspace and the target directory should be the selected project. With another CLI, also confirm that it can read the workspace rules and the target directory.

## Local MCP

Local MCP is restricted to Lead sessions by default. `herdr-lead mcp` connects to its client over local standard input and output and exposes orchestration tools only when `HERDR_ROLE=lead`. Ordinary sessions and Workers can connect, but receive an empty tool list and cannot call the tools directly. Use `--allow-non-lead` only for explicit debugging.

| Lead CLI | Integration |
| --- | --- |
| Antigravity | When `agy` is selected for installation, `herdr-lead install` merges a `herdr-lead` entry into `~/.gemini/config/mcp_config.json` by default and preserves other MCP servers. All seven tools use `eager: true`, and long waits use `timeoutSeconds: 600`. The integration uses the default agy session without registering a custom Agent. |
| Claude Code | Reads `.mcp.json` from the root of the Lead workspace automatically. |
| Codex | `herdr-lead codex` passes MCP configuration into the current Lead session with `-c`, forwards the Lead environment variables, and sets `tool_timeout_sec=600`. No manual `codex mcp add` is needed. The launcher leaves the global `~/.codex/config.toml` intact, and Codex Workers do not inherit this session configuration. |

Interactive Antigravity loads global MCP servers at startup, so new and resumed Lead sessions can use orchestration tools on the first turn. `herdr-lead uninstall` removes the global entry added by the installer.

To enable MCP only in the Lead workspace, run `herdr-lead install --no-agy-global-mcp` to use the workspace's `.agents/mcp_config.json`. In interactive mode, this connection usually becomes ready after the first message is sent. On upgrade, `herdr-lead install` automatically removes the old `.agents/plugins/herdr-lead/` plugin directory if its contents are unchanged.

**Resuming a session.** Run `herdr-lead agy --target /path/to/project -- --resume <id>`, replacing `<id>` with the actual session ID. With the default installation, the Lead can call `herdr_get_lead_context` on the first turn to verify the target project and assign work. If you installed with `--no-agy-global-mcp`, use the first turn to verify the workspace and target directory, then assign work once the tools are available.

The seven tools operate only in the current Space. The Lead uses `herdr_get_lead_context` to check the environment, `herdr_list_workers` to find candidates, and `herdr_spawn_worker` to start a Worker. It uses `herdr_wait_workers` to wait for events, `herdr_read_worker` to collect the current round's output, `herdr_send_worker` to request fixes, and `herdr_interrupt_worker` to interrupt work. The default pane placement retains the parent and uses `--outlive-parent --no-notify`. It keeps the Space and Tab labels and opens the Worker in a visible split in the current Tab.

A Worker can end its turn after writing a summary in the terminal. Coding summaries list changes, test commands, and exit codes. Independent reviews report “pass”, “changes required”, or “decision needed”, with file and line references. After receiving done, the Lead still reads the output, checks the actual diff, and reviews the new version after fixes.

## Same-tab split layout

In the default `pane` mode, after `herdr-lead spawn` or `herdr_spawn_worker` starts a Worker, herdr-core uses the herdr-app layout document to rearrange the current Tab while preserving keyboard focus. The pane counts include the Lead.

| Panes | Layout |
| --- | --- |
| 2 | Lead on the left and Worker on the right, each taking half. |
| 3 | Lead takes the left half, with two Workers stacked on the right. |
| 4 | Equal 2×2 grid, with the Lead in the upper-left quarter. |
| 5 or more | The Lead stays in the upper left and the remaining panes are arranged in rows. Five panes use two above and three below, six use two rows of three, and nine use three rows of three. |

Run `herdr-lead rebalance` to rearrange panes manually. If the Desktop layout document is unavailable or automatic rearrangement fails, Herdr keeps its default layout without reporting an error.

## Commands

| Command | Purpose |
| --- | --- |
| `herdr-lead list` | List configured Agent keys. |
| `herdr-lead install [--agents a,b] [--all] [--no-agy-global-mcp] [--force] [--dry-run]` | Install the workspace and launcher and register Desktop menu entries. Use `--agents agy,codex` to select a subset or `--all` to select all configured entries. Preview what will be overwritten before using `--force`. |
| `herdr-lead <agent-key> [--target <dir>] [--dry-run] [-- <extra-args...>]` | Launch a Lead from the current or specified project and pass arguments after `--` to its CLI. |
| `herdr-lead workers [--json]` | Show Worker tiers and configuration. Use `--json` for scripts. |
| `herdr-lead skills [--json]` | Validate and list locally registered skills. |
| `herdr-lead team [init] [--cwd <dir>] [--force] [--json]` | Show the effective team roster or initialize the project template in the specified directory. |
| `herdr-lead spawn [--duty <name>] [--tier <tier>] [--model <m>] [--effort <e>] [--place <place>] [--cwd <dir>] [--space <id>] [--tab <id>] [--task <text>] [--skill <id>] [--dry-run] [-- <extra-args...>]` | Start a Worker in the target project. The tier defaults to `default` and placement defaults to `pane`, with `tab` and `peek` also supported. Omit `--task` to start an idle Worker. |
| `herdr-lead rebalance [--lead <id>] [--space <id>] [--tab <id>] [--json]` | Manually rearrange the current Tab's panes into a balanced grid. |
| `herdr-lead wait` | Wait for a Worker status change or a new user message. Read the corresponding round after receiving an event. |
| `herdr-lead read` | Read terminal output from the specified Worker. |
| `herdr-lead send <terminal> <text> [--skill <id>] [--cwd <dir>] [--require-write]` | Send a task or request fixes from the Lead to a specified Worker. |
| `herdr-lead interrupt` | Interrupt the specified Worker during its current task. |
| `herdr-lead mcp [--allow-non-lead]` | Start the local MCP server for Lead clients. |
| `herdr-lead uninstall [--dry-run]` | Preview or perform uninstallation. |

## Customizing rules and Agents

Edit the installed `~/.config/herdr-lead/workspace/AGENTS.md` to change how the Lead works. Reinstalling normally preserves existing rules. Put shared development conventions in the project's rules files and keep private Lead handoff notes in the Lead workspace's `notes/` directory.

To integrate Hermes, OpenCode, Cursor, Qoder, or another CLI, open the repository's `agents.json` and copy the closest entry. Keep the structure and set a unique key, the actual executable, and arguments supported by that CLI. Check its `--help` for extra-directory options and rules-file support. After editing, run `./bin/herdr-lead.mjs list`, then preview with `./bin/herdr-lead.mjs install --agents <key> --dry-run` and install. Finally, use the new key to preview its launch arguments. If the CLI requires a different rules entry point, reference the existing `AGENTS.md` from the Lead workspace using that CLI's convention.

## Customizing Lead models and Worker tiers

**Lead models.** The bundled `agents.json` omits the optional `model` and `effort` fields by default, so each CLI uses its own defaults. Set personal preferences in `~/.config/herdr-lead/agents.json`. For example, merge the following configuration into your existing settings to choose an agy model. Existing launch arguments still apply.

```json
{
  "agents": {
    "agy": {
      "model": "gemini-4-neon-xhigh"
    }
  }
}
```

Some agy model IDs include an effort suffix such as `-xhigh`. For CLIs that accept a separate `effort` setting, add that field as needed. Use `herdr-lead agy --dry-run` to check the actual arguments. Model selection still uses the default agy session without `--agent`.

**Worker tiers.** Edit `~/.config/herdr-lead/workers.json` to change a tier's `role`, CLI, model, and effort. The role determines write access. The model and reasoning effort determine how the task is run.

| Tier | role | Default CLI / model | effort | Use case |
| --- | --- | --- | --- | --- |
| `fast` | `write` | codex / `gpt-6.2-sol` | low | Copy, logs, small fixes, and single-file tests. |
| `default` | `write` | codex / `gpt-6.2-sol` | max | Routine development, iterations, and integration. |
| `deep` | `write` | codex / `gpt-6.2-astra` | high | Complex fixes, concurrency, changes to security boundaries, and architectural work. |
| `review` | `review` | codex / `gpt-6.2-astra` | high | Independent review, cross-module read-only investigation, and root-cause analysis with findings and evidence. |

Codex write roles automatically receive `--no-daemon -s workspace-write -a never` and can edit and run tests in the workspace sandbox. Review roles receive `--no-daemon -s read-only -a never`, so the sandbox blocks repository writes. Both disable runtime elevation prompts. Operations outside the sandbox fail, and the Lead collects the errors. A read-only review can use `git diff --no-ext-diff` and `git --no-optional-locks status` to inspect changes and untracked files.

The Lead prefers idle Workers in the current Space, target project, or worktree whose roles and settings match. It starts a new Worker as needed when a seat is available. Users can specify a model or tier. Launching a Worker clears the four Lead-specific environment variables, and a model override leaves a read-only role read-only.

To adjust resource usage for routine development, set `model` to `gpt-6.2-astra` and `effort` to `medium` in the `default` entry of `workers.json`, keeping the other fields. To switch CLIs, select the CLI and a model it supports in the relevant tier. For example, use `claude-opus-5-5` or `claude-sonnet-5-5` for Claude Code, or select `agy` for Antigravity. The adapter supplies the role mode, and extra arguments should match the selected role. Model availability depends on the local CLI and account.

To increase reasoning effort for one task, preview the overridden launch command in the Lead terminal. The example asks the Worker to check which fields the pagination endpoint returns. Remove `--dry-run` to run it. Your saved tier configuration stays as it is.

```sh
herdr-lead workers --json
herdr-lead spawn --tier default --model gpt-6.2-astra --effort medium --task 'Check which fields the pagination endpoint returns' --dry-run
```

### Sandbox and approval settings

The bundled Codex tiers enable filesystem sandboxing by default and use `-a never` to disable interactive approvals. To change the arguments, set the desired tier's `tiers.<tier>.args` in `~/.config/herdr-lead/workers.json` for Workers and the desired Agent's `agents.<name>.args` in `~/.config/herdr-lead/agents.json` for the Lead.

- Codex accepts `["-s", "danger-full-access"]` or `["--yolo"]` for full access. `--yolo` also skips approvals. A Worker configured with only `-s` still gets `-a never` by default.
- Antigravity (`agy`) and Claude Code can use `["--dangerously-skip-permissions"]` to bypass tool permission prompts. Each CLI's sandbox settings govern filesystem sandboxing.

Keep the `review` tier read-only where possible. Codex's full-access arguments disable filesystem sandbox restrictions.

### Project team roster

Run `herdr-lead team init` in the project root to generate `.herdr/team.json`. Use `herdr-lead team --json` to see the source, duties, and quotas. Overwriting an existing file requires explicit `--force`. Use the optional `.herdr/team.md` for collaboration guidelines, or set `guide` to point to a document within the project. For a local-only roster, add `/.herdr/team.json` and `/.herdr/team.md` to the repository's `.git/info/exclude`.

The bundled roster has two `coder` seats, one `pm` seat, and one `reviewer` seat. These four seats start on demand, with a separate Lead window. Projects can set `slots`, `maxWorkers`, `when`, and `fallback` and refer to local tiers through `tier` and `allowedTiers`. Local `workers.json` controls the CLI, model, sandbox, and approval arguments. The bundled roster applies when the project has none. Malformed configuration or unknown fields cause an error.

For example, `herdr-lead spawn --duty coder --tier deep --dry-run` previews a coding Worker. When the duty is omitted, a tier that matches exactly one duty is assigned to it automatically. A shared tier such as `review` only counts toward the total. The Space-wide seat count includes other teams and older sessions, while per-duty counts include only members of this team.

When all seats are taken, reuse a Worker with the same duty first, then use `fallback` order to assign coverage. A candidate must be working in the current task's directory. Write tasks also require launch arguments that confirm write access. A read-only or indeterminate permission override excludes a candidate even on a `write` tier. By default, `pm` and `reviewer` can cover for each other. An independent review must use a different session from the one that wrote the changes.

### Local trusted skills

Register skills you trust in `~/.config/herdr-lead/skills.json` and store their content at `~/.config/herdr-lead/skills/<id>/SKILL.md`. IDs are 1 to 32 lowercase letters, digits, underscores, or hyphens and start with a letter or digit. The manifest and each skill body are limited to 65,536 bytes each. Each skill directory may contain only its one nonempty UTF-8 skill file, with no NUL bytes. The program checks managed directories and files for symlinks and assumes write access to the local `~/.config/herdr-lead` directory and its parents is controlled. Use a 64-character lowercase hexadecimal `sha256` to verify the original bytes and `when` to describe when the skill applies. The example is for reviewing test coverage and permission boundaries.

```json
{
  "version": 1,
  "skills": {
    "review-checklist": {
      "requiresWrite": false,
      "audience": "worker",
      "clis": ["codex", "claude"],
      "when": "Review test coverage and permission boundaries"
    }
  }
}
```

`herdr-lead skills --json` validates the single-file layout and optional digest and lists only metadata. `herdr_list_workers` returns `skills` when the manifest is valid. If the manifest is malformed or unreadable, it returns `skills_error` alongside the ordinary Worker inventory. Use `--skill <id>` in the CLI or `skill` in MCP. Both ways of assigning work require a nonempty task. Lead MCP is restricted to Lead sessions by default and operates only within the current Space. Dispatch validates the skill's audience, the target CLI, and effective write access. `requiresWrite: true` is allowed only for the `worker` audience and a `write` session with verified write access.

Sending a task with a skill requires a managed Worker labeled `herdr.worker_tier`. Specify the target directory with MCP's `cwd` or the CLI's `--cwd`. If omitted, the Lead's `HERDR_TARGET_DIR` is used. Sending fails if no target directory is available. The Worker's actual directory must resolve to exactly the same path as the target directory.

Skill content is sent only with the current task, which instructs the Worker to run as a single Agent. When reusing a Worker or assigning coverage, choose the skill for that round. Omitting `skill` sends the task as written. `spawn --dry-run`, MCP spawn results with a skill, and send results with a skill return `subagent_lockout`. `disabled` means the corresponding launch arguments were detected, and `unverified` means the arguments did not establish that sub-agents are disabled. The actual CLI enforces the restriction at runtime. Configure the tier's `args` in the local `~/.config/herdr-lead/workers.json` if needed.

- Codex uses `-c features.multi_agent=false -c features.multi_agent_v2=false`.
- Claude Code uses `--disable-slash-commands --disallowedTools Agent,Task,Workflow`.
- Antigravity's interactive sub-agent restriction arguments are unverified. Use the default `agy` session and its standard 1× quota path with `--agent` disabled.

## CLI support tiers

| Tier | Worker CLI | Supported use |
| --- | --- | --- |
| Tier 1 · Preferred for end-to-end work | Codex | Preferred for unattended local development and read-only review. Write and review roles use the respective sandboxes described above, and tests must access only authorized resources. |
| Tier 2 · Conditional support | Antigravity, Claude Code | For write and review roles, agy receives `--mode accept-edits` / `--mode plan`, and claude receives `--permission-mode acceptEdits` / `--permission-mode plan`. agy uses its default Agent with `--agent` disabled. Actual access and approvals for edit and plan modes depend on the client version and host policy. Prompts can still appear. |
| Tier 3 · Manual setup | OpenCode, Cursor, Hermes, Qoder | Launch entries are configurable. Verify rule loading, write access, completion status, and output collection before deciding which tasks to assign. |

## Optional stronger isolation

| Level | When to use it |
| --- | --- |
| Level 1 · Local sandbox (default) | Trusted local projects can use the role-based sandbox directly. Use separate worktrees for parallel changes. Worktrees still share Git metadata. |
| Level 2 · Local container or separate OS account | To isolate user directories, credentials, or dependencies, place Workers in Docker or a dedicated account and grant only the task directory and required test resources. |
| Level 3 · Remote execution | Register an SSH-reachable worker host with `hc machine add`. Configure the remote repository, Worker CLI, and permissions separately, and verify task ownership on the remote host before use. |

## Upgrade and Uninstall

To upgrade, run the following in the original clone. Reuse the options from your first installation, such as `--bin-dir`, `--agents` or `--all`, and `--no-agy-global-mcp`. Installation preserves personal configuration and workspace rules and automatically updates managed Mod files whose contents are unchanged.

```sh
git pull
./bin/herdr-lead.mjs install
```

If you installed with `--bin-dir`, pass the same `--bin-dir` when previewing and performing uninstallation.

```sh
herdr-lead uninstall --dry-run
herdr-lead uninstall
```

Uninstallation removes Mod files in the current deployment that still match the installation record and any Mod subdirectories made empty by that cleanup. It preserves files you added or modified. Installation and uninstallation share a lock for each configuration directory. If another installation or uninstallation is running, wait for it to finish and try again.

Before installation or when the command is unavailable on PATH, run `./bin/herdr-lead.mjs` from the clone with the same arguments.

## License

This project is licensed under the [MIT License](LICENSE).
