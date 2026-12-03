# herdr-lead

[English](README.md) | 简体中文

在 Herdr Desktop 的项目 Space 发出一个本地开发任务，就可以离开终端。v0.2.0-alpha.1 的 Lead 负责派工、等待、收取审查结论，并让原 Worker 修复和复测。目标是在已授权的项目范围内连续完成这些步骤，只在有可验收成果、真实设计分歧或不可恢复的阻塞时通知你。

高影响操作按已有授权处理。未经授权的 push、合入主分支、部署、对外发消息、删除持久数据或向项目外写入任务产物，由 Lead 在执行前一次说明影响并请示。整套编排可在一台电脑上运行，无需内网服务器；启动器使用 Node.js，无第三方运行时依赖。

## 为什么单独开一个工作区

聊天里的一句“你是主理人”会随 `/compact` 被摘要，新会话也没有这段对话。把同一句话写进业务仓库的 `AGENTS.md`，又会让从该仓库启动的每个 Worker 都读到派工指令。herdr-lead 把角色写进独立工作区的规则文件。支持项目规则的 CLI 在新会话中可以重新加载，压缩后也能从原文件恢复。Claude Code 通过单行 `@AGENTS.md` 导入同一份规则。

Antigravity 路径使用默认 `agy` 加载工作区规则，省去 `--agent` 自定义角色。项目使用经验以默认用量为 **1×**，自定义 Agent 曾出现约 **4×** 的配额消耗；实际用量取决于模型、账号和服务端策略。Codex 和 Claude Code 同样走各自的标准 CLI 会话，按各自的套餐计量。

```mermaid
flowchart LR
    U["Herdr Desktop ＋ / hc run"] --> L
    subgraph Lead["Lead Workspace"]
        L["默认 CLI 会话"]
        R["AGENTS.md · 调度手册 · notes/"] --> L
    end
    subgraph Project["Target Project + Workers"]
        P["业务代码与项目规则"]
        W["Worker · 目标仓库或 worktree"]
        W -->|修改并测试| P
    end
    L -->|读取上下文| P
    L -->|MCP 派工或返修| W
    L -->|wait 等状态 · read 取本轮输出| W
```

启动器先将调用目录（或 `--target`）保存到 `HERDR_TARGET_DIR`，再切换到 `~/.config/herdr-lead/workspace`，设置 `HERDR_ROLE=lead`、`HERDR_LEAD_WORKSPACE` 和 `HERDR_LEAD_AGENT`。Worker 直接从业务目录启动，通常只加载业务侧项目规则。同一系统账号的文件权限、用户级 skills 和 hc 控制权仍然共享。

在提供 `HC_TERMINAL_ID` 的 Herdr 终端里，启动器会在 Lead 启动前设置 `herdr.role=lead`、`herdr.lead_agent`、`herdr.lead_cli`、`herdr.lead_target` 和唯一的 `herdr.lead_session`。最后一个生效的显式模型来自 Agent 配置或 CLI 参数，同时写入 `HERDR_LEAD_MODEL` 和 `herdr.lead_model`。退出或启动报错时，启动器会核对会话标签，再恢复外层 Lead 的标签或清除本次标签。若重试后仍无法读取会话归属，启动器会保留当时的标签。

Codex Lead 默认以 `--no-daemon -s workspace-write` 在 Lead 工作区启动。启动器默认只将 Lead 工作区作为项目可写根，交接笔记写入该工作区的 `notes/`。`$HERDR_TARGET_DIR` 只传递业务目录路径，业务目录位于沙箱可写根之外时保持只读。Codex 的 `--add-dir` 用于显式增加可写根。agy 和 Claude Code 的默认配置通过 `--add-dir` 接入业务目录，访问范围由各自的 CLI 决定。

用 `herdr-lead codex -- -s read-only` 可以把本次 Lead 会话改为只读。用 `herdr-lead codex -- resume` 恢复会话时，沙箱权限由 Codex 处理，启动器继续传入 Lead MCP 配置。使用内置 `codex` 入口时，若本机 `~/.config/herdr-lead/agents.json` 仍使用旧版出厂参数 `["--no-daemon", "--add-dir", "{target_dir}"]`，启动器会在运行时将这组参数映射为 `["--no-daemon"]`。

## 快速开始

准备 Node.js `>= 20.0.0`、Herdr Desktop（herdr-app）、可用的 herdr-core / `hc`，以及至少一个已登录的 Agent CLI。本项目无第三方运行时依赖，无需 `npm install`。

确认 `~/.local/bin` 已加入 `PATH`，或在安装时用 `--bin-dir <dir>` 指定另一个已在 `PATH` 中的目录。复制本仓库的克隆地址后，在终端运行以下命令。

```sh
printf '本仓库的克隆地址：'
read -r kit_url
git clone "$kit_url" herdr-lead
cd herdr-lead
./bin/herdr-lead.mjs list
./bin/herdr-lead.mjs install --dry-run
./bin/herdr-lead.mjs install
```

默认 `workers.json` 中的模型名需与所用 CLI 和订阅渠道匹配。首次派工前，在普通终端运行 `herdr-lead workers` 核对档位和模型，按需调整 `~/.config/herdr-lead/workers.json`。如需指定 Lead 模型，也可调整同目录的 `agents.json`。在 Herdr 的 Lead 终端运行 `herdr-lead spawn --dry-run` 预检启动参数。在普通终端执行同一预检时，显式传入 `--space <space-id> --tab <tab-id>`。

`herdr-lead install` 默认将内置 `mods/` 同步到 `~/.config/herdr-app/mods/`，跳过 `RECIPE.md`、`preview.png`、`.DS_Store` 和各 Mod 顶层的私有 `assets/` 目录。`~/.config/herdr-lead/installed-mods.json` 按解析后的实际部署路径记录 SHA-256。切换 `HERDR_APP_HOME` 后，各部署目录独立更新和卸载。旧版平铺清单仅用于默认部署目录。升级会更新或清理内容未改动的受管文件，移除整个内置 `mods/` 目录时同样清理。使用 `--force` 可覆盖同名文件，使用 `--dry-run` 可预览改动。

### 打开 Team Board

在 Herdr Desktop 的命令面板执行 **Open Team State Overlay**，即可打开看板浮层。

如需常驻右侧栏，复制顶层 `type` 为 `"row"` 的布局，例如将内置 `main.json` 复制为 `~/.config/herdr-app/layouts/team.json`。在副本的顶层 `children` 数组末尾加入以下块。切换到该布局后，在命令面板用 **Toggle Team State Sidebar** 开关侧栏。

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

### 启动 Lead

在 Herdr Desktop 打开**业务项目**对应的 Space，点击 **＋**，选择已注册的 Lead 入口。安装器负责更新 `~/.config/herdr-app/programs.json`。若从终端启动，可先预览相同目标，再在真正的项目路径下启动：

```sh
herdr-lead agy --target /path/to/project --dry-run
hc run --cwd /path/to/project -- herdr-lead agy
```

打开会话后让 Lead 报出角色、当前目录和目标目录。当前目录应是 Lead 工作区，目标目录应是所选业务项目。使用其他 CLI 时，额外确认它能读取工作区规则和目标目录。

## 接入 Lead 的本地 MCP

默认仅限 Lead 会话。`herdr-lead mcp` 通过本地标准输入输出连接客户端；只有 `HERDR_ROLE=lead` 时才提供编排工具。普通会话或 Worker 即使连接成功，看到的也是空工具列表，直接调用也会被拒绝。`--allow-non-lead` 仅供显式调试。

| Lead CLI | 接入方式 |
| --- | --- |
| Antigravity | 安装选中 `agy` 时，`herdr-lead install` 默认将 `herdr-lead` 条目合并到 `~/.gemini/config/mcp_config.json`，保留其他 MCP 服务器。7 个工具均设为 `eager: true`，长等待使用 `timeoutSeconds: 600`。沿用默认 agy 会话，不注册自定义 Agent。 |
| Claude Code | 自动读取 Lead 工作区根目录的 `.mcp.json`。 |
| Codex | `herdr-lead codex` 通过 `-c` 将 MCP 配置传给本次 Lead 会话，透传 Lead 环境变量，并设置 `tool_timeout_sec=600`。无需手动运行 `codex mcp add`，启动器不会写入全局 `~/.codex/config.toml`；Codex Worker 不继承这份会话配置。 |

交互式 Antigravity 在启动时就加载全局 MCP，因此新建和恢复的 Lead 会话在第一轮即可使用编排工具。运行 `herdr-lead uninstall` 会移除安装器添加的全局条目。

若只想在 Lead 工作区启用 MCP，运行 `herdr-lead install --no-agy-global-mcp`，改用该工作区的 `.agents/mcp_config.json`。交互模式下，这种连接通常在发出第一条消息后才就绪。从旧版升级时，`herdr-lead install` 会自动清理内容未改动的旧版插件目录 `.agents/plugins/herdr-lead/`。

**恢复旧会话。** 运行 `herdr-lead agy --target /path/to/project -- --resume <id>`，将 `<id>` 替换为实际会话 ID。默认安装下，第一轮即可调用 `herdr_get_lead_context` 核对目标项目并派工。若安装时选了 `--no-agy-global-mcp`，先用一轮核验工作区和目标目录，确认工具可用后再派工。

七个工具的控制范围限于当前 Space。Lead 用 `herdr_get_lead_context` 核对环境，`herdr_list_workers` 查候选，`herdr_spawn_worker` 新建；用 `herdr_wait_workers` 等事件、`herdr_read_worker` 读回本轮输出、`herdr_send_worker` 交办返修、`herdr_interrupt_worker` 执行中断。默认 pane 保留 parent 并带 `--outlive-parent --no-notify`，同时沿用 Space 和 Tab 标签，Worker 在当前 Tab 拆出可见分屏。

Worker 在终端完成本轮总结即可结束回合。编码总结列改动、测试命令和退出码；独立审查给出“通过／需返修／需决定”及文件行号。Lead 收到 done 后仍需读取输出、核对实际差异，并在返修后复审新版本。

## 同 Tab 分屏

默认 `pane` 模式下，`herdr-lead spawn` 和 `herdr_spawn_worker` 启动 Worker 后，会通过 herdr-core 的 herdr-app 布局文档重排当前 Tab，保留键盘焦点。下表的窗格数包含 Lead。

| 窗格数 | 布局 |
| --- | --- |
| 2 | Lead 在左，Worker 在右，各占一半。 |
| 3 | Lead 占左半屏，两个 Worker 在右半屏上下均分。 |
| 4 | 2×2 均分，Lead 在左上，占四分之一。 |
| 5 个及以上 | Lead 始终在左上，其余窗格分行排布。5 格上 2 下 3，6 格为 2 行 3 列，9 格为 3 行 3 列。 |

需要手动整理时运行 `herdr-lead rebalance`。若桌面布局文档不可用或自动重排出错，会静默沿用 Herdr 默认布局。

## 命令

| 命令 | 用途 |
| --- | --- |
| `herdr-lead list` | 查看配置中的 Agent key。 |
| `herdr-lead install [--agents a,b] [--all] [--no-agy-global-mcp] [--force] [--dry-run]` | 安装工作区、启动入口并注册 Desktop 菜单。用 `--agents agy,codex` 指定子集，或用 `--all` 选择全部配置。加 `--force` 前先预览覆盖范围。 |
| `herdr-lead <agent-key> [--target <dir>] [--dry-run] [-- <extra-args...>]` | 从当前或指定项目启动 Lead，`--` 后的参数传给该 CLI。 |
| `herdr-lead workers [--json]` | 查看 Worker 档位与配置；`--json` 供脚本读取。 |
| `herdr-lead skills [--json]` | 校验并列出本机登记的技能。 |
| `herdr-lead team [init] [--cwd <dir>] [--force] [--json]` | 查看生效编制，或在指定目录初始化项目模板。 |
| `herdr-lead spawn [--duty <name>] [--tier <tier>] [--model <m>] [--effort <e>] [--place <place>] [--cwd <dir>] [--space <id>] [--tab <id>] [--task <text>] [--skill <id>] [--dry-run] [-- <extra-args...>]` | 在目标项目启动 Worker。默认档为 `default`，默认位置为 `pane`，另支持 `tab`、`peek`。省略 `--task` 可启动待机 Worker。 |
| `herdr-lead rebalance [--lead <id>] [--space <id>] [--tab <id>] [--json]` | 手动将当前 Tab 的窗格重排为平衡网格。 |
| `herdr-lead wait` | 等待 Worker 状态变化或用户新消息；收到事件后读取对应轮次。 |
| `herdr-lead read` | 读取指定 Worker 的终端输出。 |
| `herdr-lead send <terminal> <text> [--skill <id>] [--cwd <dir>] [--require-write]` | 由 Lead 向指定 Worker 投递任务或返修要求。 |
| `herdr-lead interrupt` | 中断指定 Worker 当前执行的任务。 |
| `herdr-lead mcp [--allow-non-lead]` | 启动供 Lead 客户端连接的本地 MCP 服务。 |
| `herdr-lead uninstall [--dry-run]` | 预览或执行卸载。 |

## 定制规则与 Agent

编辑已安装的 `~/.config/herdr-lead/workspace/AGENTS.md` 即可调整主理人习惯，普通重复安装会保留已有规则。共用开发约定放进业务仓库的规则文件；主理人私有交接记录放在 Lead 工作区的 `notes/`。

要接入 Hermes、OpenCode、Cursor、Qoder 或其他 CLI，打开仓库的 `agents.json`，复制最接近的一项，沿用同一结构，设置唯一 key、实际可执行文件和该 CLI 支持的参数。以该 CLI 的 `--help` 核对额外目录选项与规则文件支持。更新后运行 `./bin/herdr-lead.mjs list`，再用 `./bin/herdr-lead.mjs install --agents <key> --dry-run` 预览并安装，最后用新 key 预览启动参数。如果该 CLI 要求其他规则入口，按其约定在 Lead 工作区引用现有的 `AGENTS.md`。

## 定制主理人模型与 Worker 档位

**主理人模型。** 随附的 `agents.json` 默认省略可选字段 `model` 和 `effort`，由各 CLI 使用自身默认值。个人设置写入 `~/.config/herdr-lead/agents.json`。例如，为 agy 选择模型时，可将以下配置与已有的个人设置合并。启动参数沿用原配置。

```json
{
  "agents": {
    "agy": {
      "model": "gemini-4-neon-xhigh"
    }
  }
}
```

agy 的部分模型 ID 已包含思考力度后缀，例如这里的 `-xhigh`。对于支持单独设置 `effort` 的 CLI，可按需补充该字段。在 `herdr-lead agy --dry-run` 中核对实际参数。选择模型仍使用默认 agy 会话，无需 `--agent`。

**Worker 档位。** 编辑 `~/.config/herdr-lead/workers.json` 可调整档位的 `role`、CLI、模型和 effort。角色决定写入权限，模型与推理力度决定用哪种配置执行任务。

| 档位 | role | 默认 CLI / 模型 | effort | 使用场景 |
| --- | --- | --- | --- | --- |
| `fast` | `write` | codex / `gpt-6.2-sol` | low | 文案、日志、小修、单文件测试 |
| `default` | `write` | codex / `gpt-6.2-sol` | max | 常规开发、日常迭代、接口联调 |
| `deep` | `write` | codex / `gpt-6.2-astra` | high | 复杂修复、并发或安全边界实现、架构改动 |
| `review` | `review` | codex / `gpt-6.2-astra` | high | 独立审查、跨模块只读调查与根因分析，输出结论与依据 |

Codex 写入角色自动注入 `--no-daemon -s workspace-write -a never`，在工作区沙箱内编辑、运行测试。审查角色注入 `--no-daemon -s read-only -a never`，由沙箱阻止对仓库的写入。两者都关闭运行时提权弹窗，超出沙箱的操作会失败，错误经 Lead 收取。只读审查可用 `git diff --no-ext-diff` 和 `git --no-optional-locks status` 查看差异与未跟踪文件。

Lead 优先复用当前 Space、目标项目或 worktree 中角色及配置匹配的空闲 Worker，有可用席位时按需新建。用户可指定模型或档位。启动时清除四个 Lead 专用环境变量，模型覆盖不会把只读角色改成写入角色。

要长期调整常规开发的用量，在 `workers.json` 的 `default` 条目把 `model` 改为 `gpt-6.2-astra`、`effort` 改为 `medium`，保留其他字段。要换 CLI，也在相应档位选择 CLI 与它支持的模型，例如 Claude Code 配 `claude-opus-5-5` 或 `claude-sonnet-5-5`，Antigravity 选 `agy`。角色模式由适配器注入，附加参数应与所选角色一致。模型可用性以本机 CLI 和账号为准。

若只想为一个任务提高推理力度，可在 Lead 终端先预览覆盖后的启动命令。移除 `--dry-run` 即可执行，个人档位配置保持原值。

```sh
herdr-lead workers --json
herdr-lead spawn --tier default --model gpt-6.2-astra --effort medium --task '核对分页接口的返回字段' --dry-run
```

### 本机沙箱与审批设置

内置 Codex 档位默认启用文件系统沙箱，并通过 `-a never` 关闭交互式审批。需要调整时，Worker 参数写入 `~/.config/herdr-lead/workers.json` 的 `tiers.<档位>.args`，Lead 参数写入 `~/.config/herdr-lead/agents.json` 的 `agents.<名称>.args`。

- Codex 的全权限参数可用 `["-s", "danger-full-access"]` 或 `["--yolo"]`。`--yolo` 同时跳过审批，Worker 只指定 `-s` 时仍默认带 `-a never`。
- Antigravity（`agy`）和 Claude Code 可加入 `["--dangerously-skip-permissions"]` 跳过工具权限审批。文件系统沙箱由各 CLI 的沙箱设置控制。

建议 `review` 档保留只读设置。Codex 的全权限参数会解除文件系统沙箱限制。

### 项目团队编制

在项目根目录运行 `herdr-lead team init` 生成 `.herdr/team.json`，用 `herdr-lead team --json` 查看来源、岗位和配额。已有文件需显式传 `--force` 才会覆盖。可选的 `.herdr/team.md` 用于记录协作约定，也可用 `guide` 指向项目内的说明文件。若只在本机使用，可在仓库的 `.git/info/exclude` 加入 `/.herdr/team.json` 和 `/.herdr/team.md`。

内置编制是 2 个 `coder`、1 个 `pm` 和 1 个 `reviewer`。四席按需启动，另有一个 Lead 窗口。项目可设 `slots`、`maxWorkers`、`when`、`fallback`，并用 `tier`、`allowedTiers` 引用本机档位。CLI、模型、沙箱与审批参数由本机 `workers.json` 管理。缺少项目编制时使用内置模板，配置损坏或含未知字段时会报错。

例如 `herdr-lead spawn --duty coder --tier deep --dry-run` 可预览开发岗。省略岗位时，唯一匹配的档位自动归岗，共用的 `review` 档只计入总额。Space 总席位涵盖其他团队和旧窗口，各岗位的席位仅统计本团队成员。

满员时优先复用同岗，再按 `fallback` 顺序派单顶班。候选窗必须位于本次任务的工作目录。写任务还要求启动参数能确认写权限，即使配置了 `write` 档位，只读或无法判定的权限覆写也会排除该窗口。默认 `pm` 与 `reviewer` 可互代，独立审查须避开原写入窗。

### 本机受信技能

在 `~/.config/herdr-lead/skills.json` 登记自己信任的技能，正文存为 `~/.config/herdr-lead/skills/<id>/SKILL.md`。ID 使用 1 至 32 个小写字母、数字、下划线或连字符，以字母或数字开头。清单和正文各限 65536 字节，每个技能目录只能包含这一份非空 UTF-8 正文，禁止 NUL 字节。程序检查托管目录和文件是否为符号链接，前提是本机 `~/.config/herdr-lead` 及其父目录的写权限受控。可用 64 位小写十六进制的 `sha256` 校验原始字节，用 `when` 记录适用场景。

```json
{
  "version": 1,
  "skills": {
    "review-checklist": {
      "requiresWrite": false,
      "audience": "worker",
      "clis": ["codex", "claude"],
      "when": "审查测试覆盖和权限边界"
    }
  }
}
```

`herdr-lead skills --json` 校验单文件和可选摘要，只列元数据。`herdr_list_workers` 在清单有效时返回 `skills`，遇到损坏或不可读的清单时返回 `skills_error` 和普通 Worker 盘点。CLI 用 `--skill <id>`，MCP 用 `skill`，两种派工方式都要求非空任务。Lead MCP 默认只对 Lead 会话开放，操作限于当前 Space。派工会检查技能受众、目标 CLI 和实际写权限。`requiresWrite: true` 只允许 `worker` 受众和已核实可写的 `write` 窗。

带技能的发送只接受有 `herdr.worker_tier` 标签的托管 Worker。通过 MCP 的 `cwd` 或 CLI 的 `--cwd` 指定目标目录，省略时使用 Lead 的 `HERDR_TARGET_DIR`。缺少目标目录时拒绝发送。校验要求 Worker 的实际目录与目标目录解析后完全一致。

技能正文只随本轮任务投递，并要求 Worker 以单 Agent 执行。复用或顶班时按本轮任务选择技能，省略 `skill` 时原样发送。`spawn --dry-run`、带技能的 MCP 新建结果及带技能的发送结果会返回 `subagent_lockout`。`disabled` 表示检测到对应启动参数，`unverified` 表示无法从启动参数核实。运行时禁派生由实际 CLI 执行，需要时在本机 `~/.config/herdr-lead/workers.json` 的档位 `args` 中配置。

- Codex 使用 `-c features.multi_agent=false -c features.multi_agent_v2=false`。
- Claude Code 使用 `--disable-slash-commands --disallowedTools Agent,Task,Workflow`。
- Antigravity 的交互禁派生参数尚未核实。沿用默认 `agy` 会话与标准 1× 配额路径，禁用 `--agent`。

## CLI 适配分级

| 级别 | Worker CLI | 适配范围 |
| --- | --- | --- |
| Tier 1 · 优先闭环 | Codex | 优先用于无人值守的本地开发和只读审查。写入与审查角色分别使用上表所述沙箱，测试需要的资源仍须落在授权范围内。 |
| Tier 2 · 有条件适配 | Antigravity、Claude Code | 按 write / review 分别为 agy 注入 `--mode accept-edits` / `--mode plan`，为 claude 注入 `--permission-mode acceptEdits` / `--permission-mode plan`。agy 保持默认 Agent，禁用 `--agent`。编辑和计划模式的实际访问范围、命令审批取决于客户端版本及宿主策略，不能据此承诺全程零弹窗。 |
| Tier 3 · 手动档 | OpenCode、Cursor、Hermes、Qoder | 可配置启动入口；需自行核对规则加载、写权限、结束状态与输出回收，再决定哪些任务可交给它。 |

## 可选：更强隔离部署

| 级别 | 适用场景与边界 |
| --- | --- |
| Level 1 · 本机沙箱（默认） | 本地可信项目可直接使用角色沙箱。并行改动可用独立 worktree；worktree 仍共享 Git 元数据。 |
| Level 2 · 本机容器或独立 OS 账号 | 需要隔离用户目录、凭据或依赖时，将 Worker 放入 Docker 或专用账号，只授予任务目录和必要测试资源。 |
| Level 3 · 远程执行 | 通过 `hc machine add` 注册 SSH 可达的执行主机。另行配置远端仓库、Worker CLI 和权限，并核对远端任务归属后使用。 |

## 升级与卸载

升级时在原克隆目录执行以下命令。重新安装时沿用首次安装使用的 `--bin-dir`、`--agents` 或 `--all`、`--no-agy-global-mcp` 等选项。安装会保留个人配置和工作区规则，并自动更新内容未改动的受管 Mod 文件。

```sh
git pull
./bin/herdr-lead.mjs install
```

若安装时指定了 `--bin-dir`，预览和执行卸载时都传入相同的 `--bin-dir`。

```sh
herdr-lead uninstall --dry-run
herdr-lead uninstall
```

卸载会删除当前部署中仍与安装记录一致的 Mod 文件和因此变空的 Mod 子目录，并保留用户新增或修改的文件。同一配置目录的安装和卸载共用一把锁，遇到其他安装或卸载正在运行时，等该命令完成后重试。

安装前或命令尚未加入 PATH 时，可以从克隆目录运行 `./bin/herdr-lead.mjs`，参数完全相同。

## 许可证

本项目使用 [MIT 许可证](LICENSE)。
