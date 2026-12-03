# herdr-lead

English | [简体中文](README.zh-CN.md)

`herdr-lead` is a local multi-agent orchestrator built on Herdr (Herdr Desktop + `hc`). It organizes coding CLIs such as Antigravity, Codex, and Claude Code into a local engineering team with a **Lead**, **role-isolated Workers**, and a live **Team Board** sidebar—with zero third-party npm runtime dependencies.

---

## Features

- **Isolated Lead workspace**: the Lead runs inside `~/.config/herdr-lead/workspace` to plan, dispatch, and verify work, while Workers run directly inside your target repository—keeping rules separate and preserving the Lead's role across `/compact` and restarts.
- **Role separation and permission checks**: built-in `coder` (write), `reviewer` (read-only), and `pm` (read-only) duties. Read-only roles launch in read-only mode (filesystem read-only sandbox for Codex; `plan` mode for Antigravity and Claude), and write-flagged tasks or write skills verify launch arguments before dispatch.
- **Mix and match CLIs**: combine Antigravity (`agy`), Codex (`codex`), Claude Code (`claude`), and other CLIs freely across Lead and Workers (for example, running one CLI across all roles, or mixing `agy`, `claude`, and `codex` across Lead, coding, and review). Every Worker runs in a persistent Herdr terminal that you can inspect or take over anytime.
- **Quota and single-agent controls**: configure per-duty team slots and Space-wide live Worker limits (`maxWorkers`) in `.herdr/team.json`; when full, `spawn` rejects new launches and suggests idle reuse candidates. Skill-backed turns prepend single-agent instructions, and runtime subagent-lockout flags can be configured in `workers.json`.
- **Bundled Team Board sidebar**: synced automatically by `herdr-lead install` into Herdr Desktop, showing the Lead, duty rosters, model avatars, and live `WORKING` / `BLOCKED` / `✓ DONE` / `IDLE` states with click-to-focus navigation.
- **Local trusted Skills**: register custom skills in `~/.config/herdr-lead/skills.json` backed by `skills/<id>/SKILL.md`, injected per turn with write-permission gating and optional SHA-256 verification.
- **Approval boundaries**: local development, testing, review, and rework run continuously, pausing for user input on real design decisions, unrecoverable blockers, or unauthorized high-impact actions (`git push`, merging to main, deployments, deleting persistent data).

```mermaid
flowchart LR
    U["Herdr Desktop + / hc run"] --> L
    subgraph Lead["Isolated Lead Workspace (~/.config/herdr-lead/workspace)"]
        L["Lead CLI session"]
        R["AGENTS.md · Dispatch handbook · notes/"] --> L
    end
    subgraph Project["Target Project + Role-Isolated Workers"]
        P["Project code and rules"]
        C["coder Worker (write)"]
        RV["reviewer / pm Worker (read-only mode)"]
        C -->|"Edit, test, rework"| P
        RV -->|"Read-only research & review"| P
    end
    L -->|"Read-only scoping & checks"| P
    L -->|"Dispatch / rework via MCP"| C
    L -->|"Independent review via MCP"| RV
    L -->|"wait for status · read output"| Project
```

---

## Installation & Quick Start

### Step 0: Prerequisites

- **Node.js `>= 20.0.0`** (zero third-party runtime dependencies—**no `npm install` needed**)
- **Herdr Desktop (`herdr-app`)** and a working **herdr-core (`hc`)** setup
- At least one signed-in coding CLI (for example, `agy`, `claude`, or `codex`; Lead and Workers can use the same CLI or mix and match, such as `claude` + `codex` or `agy` + `claude`)
- Make sure `~/.local/bin` is on your `PATH` (or pass `--bin-dir <dir>` during install to target another directory on your `PATH`)

### Step 1: Clone and Install

```sh
git clone <repository-clone-url> herdr-lead
cd herdr-lead

./bin/herdr-lead.mjs list                # List configured CLI entries
./bin/herdr-lead.mjs install --dry-run   # Optional: preview what will be installed
./bin/herdr-lead.mjs install             # Install everything
```

One `install` command sets up four things (without overwriting personal edits you make later):
1. Symlinks `~/.local/bin/herdr-lead`;
2. Initializes the isolated Lead workspace (`~/.config/herdr-lead/workspace`) and default configs (`agents.json`, `workers.json`);
3. Detects installed CLIs on your `PATH`, adds Lead entries to Herdr Desktop's `+` menu, and wires up the local MCP server;
4. Syncs the bundled **Team Board** Mod into `~/.config/herdr-app/mods/team-board/`.

> Use `--agents agy,codex` to register a subset, or `--all` to register every entry in `agents.json`.

### Step 2: Check Your Model Names (Important!)

The bundled `~/.config/herdr-lead/workers.json` contains placeholder model names—**available model IDs depend on your CLI and account plan**. Before your first dispatch, inspect the configured tiers:

```sh
herdr-lead workers
```

Edit `~/.config/herdr-lead/workers.json` to match the CLIs and models you use (the example below mixes three CLIs, or you can point every tier to the same CLI):

```json
{
  "defaultTier": "default",
  "defaultPlacement": "pane",
  "tiers": {
    "fast": {
      "when": "Copy edits, log checks, small fixes, single-file tests",
      "cmd": "codex",
      "model": "<your-codex-model>",
      "effort": "low",
      "args": [],
      "role": "write"
    },
    "default": {
      "when": "Routine feature work, daily iteration, API integration",
      "cmd": "claude",
      "model": "<your-claude-model>",
      "effort": "medium",
      "args": [],
      "role": "write"
    },
    "review": {
      "when": "Independent read-only code and design review",
      "cmd": "agy",
      "model": "<your-agy-model>",
      "args": [],
      "role": "review"
    }
  }
}
```

To pin a specific model for your Lead as well, add `"model"` (and optionally `"effort"`) to `~/.config/herdr-lead/agents.json`:

```json
{
  "agents": {
    "agy": {
      "model": "gemini-4-neon-xhigh"
    }
  }
}
```

### Step 3: Open the Team Board Sidebar

The `team-board` Mod is installed automatically. Open it in either of two ways:

- **Option A (Instant Overlay)**: Open the Herdr Desktop command palette and run **`Open Team State Overlay`**.
- **Option B (Recommended: Persistent Right Sidebar)**: Copy a layout whose top-level `type` is `"row"` (for example, copy built-in `main.json` to `~/.config/herdr-app/layouts/team.json`), append the block below to its top-level `children` array, and switch to that layout:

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

Once active, toggle the sidebar anytime with **`Toggle Team State Sidebar`** from the command palette (or bind a shortcut to it).

The board highlights four clear states:
- **`WORKING`**: actively running (animated spinner + cyan avatar border);
- **`BLOCKED`**: waiting on a prompt or error (red card frame);
- **`✓ DONE`**: just finished and ready for review (green card frame and filled badge; native unread background tabs stay `DONE` until viewed, while visible split panes or inferred completions stay green for 3 minutes before settling to `IDLE`, or clear immediately when you click the card);
- **`IDLE`**: standing by for the next task (low-contrast neutral frame).

### Step 4: Launch Your First Lead

1. Open your **target project Space** in Herdr Desktop, click **`+`**, and pick a Lead entry (such as **Lead · Antigravity**, **Lead · Codex**, or **Lead · Claude**).
   Or launch from a terminal:
   ```sh
   herdr-lead agy --target /path/to/project --dry-run      # Preview launch args
   hc run --cwd /path/to/project -- herdr-lead agy         # Launch in Herdr
   ```
2. Ask the Lead: **"Report your role, current directory, and target project."**
   - Current directory should be `~/.config/herdr-lead/workspace`; target project should be your repository.
3. (Optional) Run `herdr-lead spawn --dry-run` inside the Lead terminal to preview Worker launch args (from a regular terminal outside Herdr, pass `--space <space-id> --tab <tab-id>`).
4. Hand over a real task—for example, *"Add input validation and unit tests for endpoint X, run an independent review, and report back."* The Lead will split out Workers, collect test exit codes, run read-only review, and loop through fixes before reporting back.

---

## Configuration

### 1. Local Compute & Permission Tiers (`~/.config/herdr-lead/workers.json`)

`workers.json` controls which CLI, model, reasoning effort, and permission level each tier uses. Four default tiers are included out of the box—**all of them can be edited, and you can add your own custom tiers**:

| Tier | Role | Typical Use |
| --- | --- | --- |
| `fast` | `write` | Copy edits, logs, small fixes, single-file tests |
| `default` | `write` | Routine feature implementation and iteration |
| `deep` | `write` | Hard debugging, concurrency/security boundaries, architecture |
| `review` | `review` (read-only) | Independent code review, cross-module investigation, root-cause analysis |

- **Edit or add custom tiers**: `~/.config/herdr-lead/workers.json` merges on top of the bundled defaults—you can **add any custom tier name** under `tiers` (`cmd` and `when` required; `role` defaults to `"write"`, and permissions depend on `role`, not the tier name), override any default tier's `cmd`, `model`, `effort`, `args`, `env`, `when`, or `role` (set `"model": null` or `"effort": null` to clear an inherited default), and update `defaultTier` or `defaultPlacement`. Note that the four built-in tier names remain inherited as defaults (they can be overridden, but removing them from your user file does not delete them). To use a custom tier with a team duty, include its name in that duty's `tier` or `allowedTiers` in `.herdr/team.json`.
- **Swap CLIs and models**: change `cmd` and `model` in any tier (for example, `claude`, `agy`, `codex`, or another CLI).
- **Override a single task**: pass `--tier`, `--model`, or `--effort` without editing config:
  ```sh
  herdr-lead spawn --tier default --model <your-model-id> --effort medium --task "Check pagination fields" --dry-run
  ```
- **Sandboxes & approvals**: Codex write tiers automatically add `--no-daemon -s workspace-write -a never`, while review tiers add `--no-daemon -s read-only -a never`. For trusted local repos that need unrestricted filesystem access, add `["-s", "danger-full-access"]` or `["--yolo"]` to a write tier's `args`; for `agy` / `claude`, `["--dangerously-skip-permissions"]` skips approval prompts (filesystem sandboxing remains governed by each CLI). **Keep `review` read-only.**

### 2. Project Team Roster (`.herdr/team.json`)

Initialize a per-project roster in any repository root to control headcount and fallback rules:

```sh
herdr-lead team init          # Creates .herdr/team.json
herdr-lead team --json        # Inspect active roster and quotas
```

The built-in default allows up to 4 Workers (`2 coder + 1 pm + 1 reviewer`). To keep token usage tight, cap every duty at `1` slot (`maxWorkers: 3`):

```json
{
  "version": 1,
  "maxWorkers": 3,
  "duties": {
    "coder": {
      "slots": 1,
      "tier": "default",
      "allowedTiers": ["fast", "default", "deep"],
      "fallback": [],
      "when": "Feature work, code edits, tests, and rework"
    },
    "pm": {
      "slots": 1,
      "tier": "review",
      "fallback": ["reviewer"],
      "when": "Scoping, planning, and read-only research"
    },
    "reviewer": {
      "slots": 1,
      "tier": "review",
      "fallback": ["pm"],
      "when": "Independent read-only code and design review"
    }
  }
}
```

- When a duty is at capacity, the Lead reuses an idle Worker in that duty first, then falls back in `fallback` order (write tasks never go to read-only panes; independent reviews never go back to the author pane).
- Add an optional `.herdr/team.md` for project-specific collaboration notes. To keep your roster local without committing it, add `/.herdr/team.json` and `/.herdr/team.md` to `.git/info/exclude`.

---

### 3. Local Trusted Skills (`~/.config/herdr-lead/skills.json`)

This repository **does not bundle** third-party community skills. It ships only the Lead's orchestration handbook ([herdr-orchestrate](workspace/skills/herdr-orchestrate/SKILL.md)) and the local trusted-skill loader. You can register your own `SKILL.md` files locally; on dispatch, the skill body is inlined at the top of that turn's task (scoped to that turn only, replacing any previous turn's skill).

#### Step 1: Create the Skill File

Give each skill its own folder containing a single `SKILL.md`:

```sh
mkdir -p ~/.config/herdr-lead/skills/code-review
```

Write `~/.config/herdr-lead/skills/code-review/SKILL.md` (example read-only review skill):

```markdown
# Independent Read-Only Code Review

Stay strictly read-only. Never edit files or spawn subagents.

1. Run `git --no-optional-locks status`, `git diff --no-ext-diff`, and `git diff --no-ext-diff --cached`.
2. Focus on real logic bugs, permission/security boundaries, races, and regressions; skip pure style nits.
3. Return one verdict: **PASS / NEEDS REWORK / NEEDS DECISION**, with exact `file:line`, trigger, and evidence for each finding.
```

#### Step 2: Register It in `~/.config/herdr-lead/skills.json`

Create or edit `~/.config/herdr-lead/skills.json` to register `code-review` (to add more skills later—such as a write-enabled `tdd-flow`—create its `SKILL.md` first, then add an entry with `"requiresWrite": true`):

```json
{
  "version": 1,
  "skills": {
    "code-review": {
      "requiresWrite": false,
      "audience": "worker",
      "clis": ["codex", "claude", "agy"],
      "when": "Independent read-only diff review focused on bugs and regressions"
    }
  }
}
```

Manifest fields:

| Field | Required | Purpose |
| --- | --- | --- |
| `requiresWrite` | Yes | When `true`, dispatch hard-blocks read-only panes and requires `audience: "worker"` (use for TDD or code-editing skills). |
| `audience` | Yes | `"worker"`, `"lead"`, or `"both"`. |
| `clis` | Yes | Non-empty list of distinct supported CLIs (subset of `["codex", "claude", "agy"]`). |
| `when` | Recommended | **Most important field**—the Lead reads this description to pick the right skill for each turn (when provided, must be non-whitespace with no NUL bytes). |
| `sha256` | Optional | 64-char lowercase SHA-256 of `SKILL.md` (via `shasum -a 256`) to verify file integrity before dispatch. |

#### Step 3: Validate and Use Immediately

```sh
herdr-lead skills --json
```

If validation passes, it is **live immediately—no restart required**:
- **Automatic dispatch**: the Lead sees your skills via `herdr_list_workers` and attaches them based on `when`.
- **Manual test inside a Herdr Lead terminal**:
  ```sh
  herdr-lead spawn --duty reviewer --skill code-review --task "Review recent changes" --dry-run
  # To test send, replace <terminal> with an existing idle/done managed Worker in the same project dir (e.g. t3k):
  herdr-lead send <terminal> "Re-review the fix" --skill code-review
  ```
  (From a regular terminal outside Herdr, pass `--space <space-id> --tab <tab-id>` to `spawn --dry-run`, or `--lead <lead-id> --cwd <project-dir>` to `send --skill`.)

> **Quick constraints to keep in mind**:
> - Skill IDs must be 1–32 lowercase letters, digits, `-`, or `_`, starting with a letter or digit.
> - Both `skills.json` and each `SKILL.md` must be regular files (no symlinks) up to 65,536 bytes (64 KB) each.
> - `~/.config/herdr-lead/skills/<id>/` must contain **only** `SKILL.md` (valid UTF-8, non-empty after trimming whitespace, no NUL bytes).
> - For **Lead-side** habits or personal workflows, edit `~/.config/herdr-lead/workspace/AGENTS.md` (or add files to whatever workspace skill directory your chosen Lead CLI discovers, such as `workspace/.agents/skills/` for `agy`). Those are separate from `skills.json` and are preserved on upgrade.

---

## Command Cheat Sheet

| Task | Command | Description |
| --- | --- | --- |
| Install / Upgrade | `./bin/herdr-lead.mjs install [--dry-run] [--agents a,b\|--all] [--bin-dir <dir>]` | Set up or update workspace, menu entries, MCP, and Team Board |
| Launch Lead | `herdr-lead <agent-key> [--target <dir>] [--dry-run] [-- <cli-args>]` | Start a Lead for the current or target project |
| Inspect Setup | `herdr-lead list` / `herdr-lead workers` / `herdr-lead skills --json` | Inspect Lead entries, Worker tiers, and local trusted skills |
| Team Roster | `herdr-lead team init` / `herdr-lead team --json` | Initialize or inspect `.herdr/team.json` |
| Tidy Splits | `herdr-lead rebalance` | Rebalance the Lead and Worker panes in the current Tab |
| CLI Fallback | `herdr-lead spawn` / `wait` / `read` / `send` / `interrupt` | Direct CLI equivalents when MCP is unavailable (`--help` for flags) |
| Uninstall | `herdr-lead uninstall [--dry-run] [--bin-dir <dir>]` | Remove symlink, MCP registration, and unmodified managed Mods |

> Before installation (or if `~/.local/bin` is not on `PATH`), run `./bin/herdr-lead.mjs` from the cloned repository with the exact same arguments.

---

## Upgrade and Uninstall

**Upgrade**: Pull the latest commits and re-run `install`. Pass the same `--bin-dir`, `--agents` / `--all`, or `--no-agy-global-mcp` flags you used on first install. Your custom configs and workspace rules stay intact while unmodified managed Mod files update automatically:

```sh
git pull
./bin/herdr-lead.mjs install
```

**Uninstall**: If you used a custom `--bin-dir`, pass the same `--bin-dir` here. Uninstall checks SHA-256 manifests so user-edited files are never deleted:

```sh
herdr-lead uninstall --dry-run
herdr-lead uninstall
```

---

## Technical Reference & Advanced Details

<details>
<summary>Expand: Local MCP wiring, split layouts, CLI launch flags, subagent lockout, and stronger isolation</summary>

### 1. Local MCP Wiring by Lead CLI

`herdr-lead mcp` is a local stdio MCP server that **only exposes tools when `HERDR_ROLE=lead` is set**. Regular sessions or Workers receive an empty tool list and rejected calls (`--allow-non-lead` is for explicit debugging only). All 7 tools (`herdr_get_lead_context`, `herdr_list_workers`, `herdr_spawn_worker`, `herdr_wait_workers`, `herdr_read_worker`, `herdr_send_worker`, `herdr_interrupt_worker`) are scoped strictly to the Lead's current Space.

| Lead CLI | How MCP Connects |
| --- | --- |
| Antigravity (`agy`) | When `agy` is selected, `install` merges `herdr-lead` into `~/.gemini/config/mcp_config.json` (7 tools set `eager: true`, `timeoutSeconds: 600`) while staying on the standard `agy` 1× quota session (`--agent` is disallowed). Pass `--no-agy-global-mcp` to keep MCP workspace-local in `.agents/mcp_config.json`. Resume sessions with `herdr-lead agy --target <dir> -- --resume <id>`. |
| Claude Code (`claude`) | Automatically reads `.mcp.json` in the Lead workspace root and loads the same rules via a one-line `@AGENTS.md`. |
| Codex (`codex`) | Passes inline `-c` MCP settings per Lead session (`tool_timeout_sec=600`) without touching `~/.codex/config.toml`; Codex Workers do not inherit it. Runs in the Lead workspace with `--no-daemon -s workspace-write` (leaving the target project read-only unless explicitly widened); use `herdr-lead codex -- -s read-only` for a fully read-only Lead. |

Inside a Herdr terminal (`HC_TERMINAL_ID`), the launcher tags `herdr.role=lead`, `herdr.lead_agent`, `herdr.lead_cli`, `herdr.lead_target`, and a unique `herdr.lead_session` (plus `herdr.lead_model` when a model is explicitly configured or passed), verifying ownership before restoring or clearing labels on exit.

### 2. Automatic Same-Tab Split Layout

In default `pane` placement, spawning a Worker automatically rebalances the active Tab while keeping keyboard focus unchanged:
- **2 panes**: Lead on the left, Worker on the right (50/50);
- **3 panes**: Lead on the left half, two Workers stacked on the right half;
- **4 panes**: 2×2 grid with Lead at top-left;
- **5+ panes**: Lead anchored at top-left, remaining panes arranged in balanced rows (5: 2+3, 6: 2×3, 9: 3×3).

### 3. CLI Launch Flag Injection & Subagent Lockout

| Integration | Worker CLI | Launch Flag Behavior |
| --- | --- | --- |
| Sandbox & approval flags | Codex | Auto-injects `-s workspace-write` / `-s read-only` and `-a never` based on `write` / `review` role. |
| Permission-mode flags | Antigravity, Claude Code | Auto-injects `--mode accept-edits` / `--mode plan` (`agy`) and `--permission-mode acceptEdits` / `--permission-mode plan` (`claude`); runtime approval prompts depend on client policies. |
| Custom config | OpenCode, Cursor, Hermes, Qoder | Configure a tier in `~/.config/herdr-lead/workers.json` for Worker use; to add a Lead menu entry, copy the closest item in `agents.json` and preview with `./bin/herdr-lead.mjs install --agents <key> --dry-run`. |

Bundled Worker tiers leave `args` empty by default, and skill-backed turns automatically prepend a single-agent instruction. To enforce subagent lockout at runtime (so `subagent_lockout` reports `disabled`), add these flags to tier `args` in `~/.config/herdr-lead/workers.json`:
- **Codex**: `-c features.multi_agent=false -c features.multi_agent_v2=false`
- **Claude Code**: `--disable-slash-commands --disallowedTools Agent,Task,Workflow`
- **Antigravity**: keep default `agy` session and do not pass `--agent` (interactive lockout cannot yet be verified from launch flags, so it reports `unverified`)

### 4. Bundled Mod Sync & `HERDR_APP_HOME`

`herdr-lead install` syncs bundled `mods/` to `~/.config/herdr-app/mods/`, skipping `RECIPE.md`, `preview.png`, `.DS_Store`, and private top-level `assets/` directories inside each Mod. Managed SHA-256 hashes are tracked per resolved deployment path in `~/.config/herdr-lead/installed-mods.json` (allowing independent updates/uninstalls across `HERDR_APP_HOME` targets; pass `--force` to overwrite colliding files).

### 5. Optional Stronger Isolation

- **Level 1 · Local Sandbox (default)**: role sandboxes on trusted local repos; pair with Git worktrees for parallel branches.
- **Level 2 · Container or Separate OS User**: run Workers inside Docker or a dedicated account mounting only the project directory.
- **Level 3 · Remote Execution**: register SSH hosts with `hc machine add` and drive remote terminals directly through `hc` (the local Lead MCP server enforces `localOnly` and scopes exclusively to local terminals in the current Space).

</details>

---

## License

This project is licensed under the [MIT License](LICENSE).
