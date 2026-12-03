# herdr-lead

[English](README.md) | 简体中文

`herdr-lead` 是一个基于 Herdr（Herdr Desktop + `hc`）的本地多 Agent 编排工具。它把 Antigravity、Codex、Claude Code 等编程 CLI 组织成一个包含**主理人（Lead）**、**分岗执行者（Worker）**和**实时侧边栏状态看板（Team Board）**的本地研发团队，零第三方 npm 运行时依赖。

---

## 能做什么

- **主理人与执行者隔离**：主理人运行在独立工作区 `~/.config/herdr-lead/workspace`，专注拆解任务、派工与验收；Worker 直接在你的业务仓库中干活，两者规则互不污染，长会话 `/compact` 或重启后也不会丢失身份。
- **角色分工与权限护栏**：内置 `coder`（可写）、`reviewer`（只读审查）、`pm`（只读调研）三类岗位；审查与调研默认以只读模式启动（Codex 为文件系统只读沙箱，Antigravity / Claude 为 `plan` 模式），显式要求写权限的任务或可写 Skill 会先核验启动参数再派发。
- **跨 CLI 自由组合**：支持 Antigravity (`agy`)、Codex (`codex`)、Claude Code (`claude`) 等多个 CLI 混编；主理人与各 Worker 可自由搭配（例如全流程使用同一个 CLI，或按岗位混用如 `agy`、`claude`、`codex` 分别承担主理、开发与审查），每个 Worker 都运行在随时可查看、可接管的持久化 Herdr 终端里。
- **配额与单 Agent 管控**：通过项目级 `.herdr/team.json` 控制本队岗位名额和当前 Space 的存活 Worker 上限，满额时 `spawn` 拦截新建并提示复用空闲窗口；带 Skill 派单时自动附加单 Agent 指令，并可在 `workers.json` 中配置运行时防派生开关。
- **内置 Team Board 实时看板**：一键随 `install` 同步到 Herdr Desktop，展示主理人、各岗位成员、模型像素头像与 `WORKING` / `BLOCKED` / `✓ DONE` / `IDLE` 实时状态，点击卡片直达对应终端。
- **可组装的本地 Skill 机制**：支持在 `~/.config/herdr-lead/skills.json` 登记并通过 `skills/<id>/SKILL.md` 加载自定义技能，按轮次内联注入给 Worker，支持写权限拦截与可选 SHA-256 校验。
- **人工审批边界**：本地开发、测试、审查与返修连续执行；遇到真实设计分歧、不可恢复的阻塞，或尚未授权的 `git push`、合入主分支、部署、删数据等高影响操作时暂停请示。

```mermaid
flowchart LR
    U["Herdr Desktop + / hc run"] --> L
    subgraph Lead["主理人独立工作区（~/.config/herdr-lead/workspace）"]
        L["Lead CLI 会话"]
        R["AGENTS.md · 调度手册 · notes/"] --> L
    end
    subgraph Project["业务项目 + 专职 Worker"]
        P["业务代码与项目规则"]
        C["coder Worker（可写）"]
        RV["reviewer / pm Worker（只读模式）"]
        C -->|"改代码、跑测试、返修"| P
        RV -->|"只读调研与独立审查"| P
    end
    L -->|"只读定界与抽查"| P
    L -->|"MCP 派单 / 返修"| C
    L -->|"MCP 派单独立审查"| RV
    L -->|"wait 等状态 · read 收结果"| Project
```

---

## 安装与快速开始

### 第 0 步：准备环境

- **Node.js `>= 20.0.0`**（本项目零第三方运行时依赖，**无需运行 `npm install`**）
- 已安装 **Herdr Desktop（`herdr-app`）** 与 **herdr-core（`hc`）**
- 至少安装并登录了一个编程 CLI（例如 `agy`、`claude`、`codex` 等；主理人和 Worker 可用同一个 CLI，也可自由搭配，例如 `claude` + `codex`、`agy` + `claude` 等）
- 确认 `~/.local/bin` 已加入 `PATH`（如果没有，下面安装时加 `--bin-dir <你的 PATH 目录>`）

### 第 1 步：克隆并一键安装

```sh
git clone <本仓库地址> herdr-lead
cd herdr-lead

./bin/herdr-lead.mjs list                # 查看支持的 CLI 入口
./bin/herdr-lead.mjs install --dry-run   # 可选：先预览会改动哪些路径
./bin/herdr-lead.mjs install             # 执行安装
```

这条 `install` 命令会自动完成 4 件事（且不会覆盖你之后修改过的个人配置）：
1. 创建命令链接 `~/.local/bin/herdr-lead`；
2. 初始化主理人独立工作区 `~/.config/herdr-lead/workspace` 与默认配置 `agents.json`、`workers.json`；
3. 检测本机 `PATH` 上已安装的 CLI，自动把主理人入口注册到 Herdr Desktop 的 `+` 菜单，并接好本地 MCP；
4. 自动把内置的 **Team Board** 团队看板插件同步到 `~/.config/herdr-app/mods/team-board/`。

> 只想安装指定 CLI 可用 `--agents agy,codex`；想全部注册可用 `--all`。

### 第 2 步：核对模型名（⚠️ 首次必看）

默认生成的 `~/.config/herdr-lead/workers.json` 里预填了示例模型名，**具体可用型号取决于你的账号和订阅渠道**。首次派工前，先看一眼当前档位：

```sh
herdr-lead workers
```

然后打开 `~/.config/herdr-lead/workers.json`，把各档位的 `cmd`、`model`、`effort` 改成你本机 CLI 实际支持的模型即可（下面以多 CLI 混配为例，你也可以把所有档位都设成同一个 CLI）：

```json
{
  "defaultTier": "default",
  "defaultPlacement": "pane",
  "tiers": {
    "fast": {
      "when": "改文案、查日志、小修小补、单文件测试",
      "cmd": "codex",
      "model": "<your-codex-model>",
      "effort": "low",
      "args": [],
      "role": "write"
    },
    "default": {
      "when": "常规功能开发、日常迭代、接口联调",
      "cmd": "claude",
      "model": "<your-claude-model>",
      "effort": "medium",
      "args": [],
      "role": "write"
    },
    "review": {
      "when": "只读代码审查、架构评审，不修改仓库",
      "cmd": "agy",
      "model": "<your-agy-model>",
      "args": [],
      "role": "review"
    }
  }
}
```

如果想给主理人也指定固定模型，打开 `~/.config/herdr-lead/agents.json` 加上 `"model"`（按需加 `"effort"`）即可，例如：

```json
{
  "agents": {
    "agy": {
      "model": "gemini-4-neon-xhigh"
    }
  }
}
```

### 第 3 步：打开 Team Board 团队看板

安装完成后，看板插件已经就绪，有两种打开方式：

- **方式 A（最快，开箱即用浮层）**：在 Herdr Desktop 命令面板搜 **`Open Team State Overlay`** 直接弹出查看。
- **方式 B（推荐，常驻右侧栏）**：复制一份顶层 `"type": "row"` 的布局（例如把内置的 `main.json` 复制为 `~/.config/herdr-app/layouts/team.json`），在顶层 `children` 数组末尾加上下面这段配置，再切换到 `team` 布局：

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

切过去后，随时可以在命令面板用 **`Toggle Team State Sidebar`**（或自己绑个快捷键）显隐右侧栏。

看板里的 4 种状态一目了然：
- **`WORKING`**：正在干活（带旋转动画与青色描边）；
- **`BLOCKED`**：遇到报错或弹窗卡住（整卡亮红框）；
- **`✓ DONE`**：刚跑完任务等你验收（整卡与胶囊亮绿色；后台未读会一直保持直到你查看，同屏可见或由看板推断的完成态会保留 3 分钟后自动回落，点一下卡片立刻确认已读）；
- **`IDLE`**：空闲待命（低调灰框，可随时接下一轮）。

### 第 4 步：启动主理人，跑通第一轮任务

1. 在 Herdr Desktop 打开你的**业务项目 Space**，点 **`+`** 选择刚注册的主理人入口（如 **Lead · Antigravity** / **Lead · Codex** / **Lead · Claude**）。
   也可以在终端里直接启动：
   ```sh
   herdr-lead agy --target /path/to/project --dry-run      # 先预览展开参数
   hc run --cwd /path/to/project -- herdr-lead agy         # 正式启动
   ```
2. 进会话后，先问它一句：**“报一下你的角色、当前目录和目标项目”**。
   - 正常情况下，当前目录应是 `~/.config/herdr-lead/workspace`，目标项目应是你刚才打开的业务仓库。
3. （可选）在主理人终端里跑一次 `herdr-lead spawn --dry-run` 预检 Worker 启动参数（在普通终端里测试需显式传入 `--space <space-id> --tab <tab-id>`）。
4. 之后就可以直接提需求了——比如“给 XX 接口补上参数校验和单元测试，跑完审查后再向我汇报”。主理人会自动在右侧分屏拉起 Worker 干活、测试、派独立审查员看 diff，并在完成后通知你。

---

## 自定义配置

### 1. 本机算力档位（`~/.config/herdr-lead/workers.json`）

`workers.json` 决定“什么难度的活，用哪个 CLI、哪个模型、给多大权限”。默认内置 4 个基础档位，**全部支持自由编辑，也可以按需新增自定义档位**：

| 档位 | 权限 (`role`) | 默认用途 |
| --- | --- | --- |
| `fast` | `write`（可写） | 改文案、查日志、小修小补、单文件测试 |
| `default` | `write`（可写） | 常规功能开发、日常迭代、接口联调 |
| `deep` | `write`（可写） | 复杂排障、并发或安全边界、架构实现 |
| `review` | `review`（只读） | 独立代码审查、跨模块只读调查与根因分析 |

- **自由编辑与新增档位**：`~/.config/herdr-lead/workers.json` 会与内置配置合并——你可以在 `tiers` 下**自由新增任意自定义档位名**（必填 `cmd` 和 `when`，`role` 默认为 `write`，权限只看 `role` 不看档位名），也可以覆写 4 个默认档位的 `cmd`、`model`、`effort`、`args`、`env`、`when` 和 `role`（将 `model` 或 `effort` 设为 `null` 可清除继承的默认值），并按需修改 `defaultTier` 和 `defaultPlacement`；注意 4 个内置基础档位名会作为默认项保留（仅可覆写，不会因在用户配置中删除而消失）。若新增的档位要供团队岗位使用，将其加入 `.herdr/team.json` 对应岗位的 `tier` 或 `allowedTiers` 即可。
- **切换 CLI 与模型**：换 CLI 只需改对应档位的 `cmd` 和 `model`（例如 `claude`、`agy`、`codex` 或其他 CLI）。
- **单次任务临时覆写**：不用改配置文件即可临时指定档位、模型或推理强度：
  ```sh
  herdr-lead spawn --tier default --model <your-model-id> --effort medium --task "Check pagination fields" --dry-run
  ```
- **沙箱与审批提醒**：Codex 写档默认带 `--no-daemon -s workspace-write -a never`，审查档默认带 `--no-daemon -s read-only -a never`（免交互弹窗）。若本机可信项目需放开写档沙箱，可在对应写档 `args` 中加 `["-s", "danger-full-access"]` 或 `["--yolo"]`；`agy` / `claude` 可加 `["--dangerously-skip-permissions"]` 跳过权限审批弹窗（文件系统沙箱仍由各自 CLI 策略控制）。**建议 `review` 档始终保持只读**。

### 2. 项目岗位人数（`.herdr/team.json`）

不同项目想开几个 AI，在业务项目根目录跑一次初始化即可自定义：

```sh
herdr-lead team init          # 生成 .herdr/team.json
herdr-lead team --json        # 查看当前生效的编制与配额
```

内置默认编制是 `maxWorkers: 4`（2 个 `coder` + 1 个 `pm` + 1 个 `reviewer`）。如果你想严格省额度，可以把每个岗位的 `slots` 都改成 `1`、`maxWorkers` 改成 `3`：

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
      "when": "功能开发、代码修改、测试与返修"
    },
    "pm": {
      "slots": 1,
      "tier": "review",
      "fallback": ["reviewer"],
      "when": "需求拆解、范围定界、方案讨论与调研（只读）"
    },
    "reviewer": {
      "slots": 1,
      "tier": "review",
      "fallback": ["pm"],
      "when": "独立只读代码与方案审查，不修改仓库"
    }
  }
}
```

- 满员时不会乱开新窗口，而是优先复用同岗空闲 Worker，其次按 `fallback` 顺序借调合格的空闲窗口（且严格遵守“写任务不进只读窗、独立审查不回原写入窗”）。
- 项目根目录还可放一份 `.herdr/team.md` 记录项目协作说明；如果不想把个人编制提交进团队仓库，把 `/.herdr/team.json` 和 `/.herdr/team.md` 加进仓库的 `.git/info/exclude` 即可。

---

### 3. 本地 Skill 技能配置（`~/.config/herdr-lead/skills.json`）

本开源仓库**不内置**第三方社区 Skill，只自带主理人调度手册 [herdr-orchestrate](workspace/skills/herdr-orchestrate/SKILL.md) 和受信技能加载引擎。你可以按需把自定义 `SKILL.md` 注册到本机；派工时调度器会把对应 `SKILL.md` 正文内联拼在当轮任务头部（仅本轮生效，覆盖上一轮技能）。

#### 第 1 步：创建技能正文文件

为每个技能建一个独立文件夹，里面只放一份 `SKILL.md`：

```sh
mkdir -p ~/.config/herdr-lead/skills/code-review
```

写入 `~/.config/herdr-lead/skills/code-review/SKILL.md`（示例：一份简洁好用的独立审查技能）：

```markdown
# 独立只读代码审查

全程只读，禁止修改任何文件，禁止派生子 Agent。

1. 先运行 `git --no-optional-locks status`、`git diff --no-ext-diff` 和 `git diff --no-ext-diff --cached`。
2. 重点排查真实逻辑缺陷、权限/安全边界、并发竞态与回归风险，略过纯代码风格偏好。
3. 给出明确结论：**通过 / 需返修 / 需决定**，每条问题附精确 `file:line`、触发条件与依据。
```

#### 第 2 步：在 `~/.config/herdr-lead/skills.json` 登记白名单

创建或编辑 `~/.config/herdr-lead/skills.json`，先登记刚建好的 `code-review`（之后每新增一个技能，例如可写的 `tdd-flow`，按同样结构先放好对应 `SKILL.md` 再登记即可）：

```json
{
  "version": 1,
  "skills": {
    "code-review": {
      "requiresWrite": false,
      "audience": "worker",
      "clis": ["codex", "claude", "agy"],
      "when": "对工作树改动做独立只读审查，排查真实缺陷与回归风险"
    }
  }
}
```

字段说明：

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `requiresWrite` | 是 | 是否需要写文件权限。设为 `true` 时**硬拦截只读窗**，且 `audience` 必须为 `"worker"`（适合 TDD、代码重构等写技能）。 |
| `audience` | 是 | 使用对象：`"worker"`、`"lead"` 或 `"both"`。 |
| `clis` | 是 | 允许投递给哪些 CLI（`codex`、`claude`、`agy` 中不可重复的非空列表）。 |
| `when` | 推荐 | **最关键字段**——主理人通过这句说明自动判断什么时候该给 Worker 挂上这个技能（如提供须为非空白且不含 NUL 的字符串）。 |
| `sha256` | 可选 | `SKILL.md` 原始字节的 64 位小写 SHA-256（可用 `shasum -a 256` 生成），用来防止技能文件被意外篡改。 |

#### 第 3 步：一行命令校验，立即生效

```sh
herdr-lead skills --json
```

校验通过后**无需重启**：
- **主理人自动选用**：主理人下次调用 `herdr_list_workers` 时就会看到你的 `skills` 清单，根据 `when` 自动在派单时挂上合适技能；
- **在 Herdr 的 Lead 终端内手动测试**：
  ```sh
  herdr-lead spawn --duty reviewer --skill code-review --task "审查最近的改动" --dry-run
  # 若要测试 send，先确保已有一个同目录、处于 idle/done 的受管 Worker（把 <terminal> 换成它的地址，如 t3k）：
  herdr-lead send <terminal> "复审刚刚的修复" --skill code-review
  ```
  （在普通终端外执行 `spawn --dry-run` 需加 `--space <space-id> --tab <tab-id>`，执行 `send --skill` 需加 `--lead <lead-id> --cwd <project-dir>`。）

> **几个小限制（防踩坑）**：
> - 技能 ID 只能用 1–32 位小写字母、数字、`-` 或 `_`，且以字母或数字开头；
> - `skills.json` 与每份 `SKILL.md` 各自上限 65,536 字节（64 KB），均为普通文件、不能是符号链接；
> - `~/.config/herdr-lead/skills/<id>/` 里**只能放唯一的 `SKILL.md`**（有效 UTF-8、去空白后非空、不含 NUL 字节）；
> - 如果你想给 **Lead 主理人自己** 调整规则或补充流程，直接编辑 `~/.config/herdr-lead/workspace/AGENTS.md`（或放入所用 CLI 支持的工作区技能目录，如 `agy` 的 `workspace/.agents/skills/`），这些不走 `skills.json`，升级时会自动保留。

---

## 常用命令速查

| 场景 | 命令 | 说明 |
| --- | --- | --- |
| 安装与升级 | `./bin/herdr-lead.mjs install [--dry-run] [--agents a,b\|--all] [--bin-dir <dir>]` | 初始化或同步工作区、菜单、MCP 与看板 Mod |
| 启动主理人 | `herdr-lead <agent-key> [--target <dir>] [--dry-run] [-- <CLI参数>]` | 从当前或指定业务目录启动主理人 |
| 查看配置 | `herdr-lead list` / `herdr-lead workers` / `herdr-lead skills --json` | 分别查看 Agent 入口、Worker 档位、受信技能 |
| 项目编制 | `herdr-lead team init` / `herdr-lead team --json` | 初始化或查看当前项目的 `.herdr/team.json` |
| 整理分屏 | `herdr-lead rebalance` | 将当前 Tab 内的主理人与 Worker 窗格重排为平衡网格 |
| 手动调度（CLI 兜底） | `herdr-lead spawn` / `wait` / `read` / `send` / `interrupt` | MCP 不可用时的等价命令行工具，参数见 `--help` |
| 卸载 | `herdr-lead uninstall [--dry-run] [--bin-dir <dir>]` | 清理命令链接、MCP 注册与未改动的受管 Mod |

> 安装前或命令尚未加入 `PATH` 时，可在仓库目录下直接用 `./bin/herdr-lead.mjs` 替代 `herdr-lead`。

---

## 升级与卸载

**升级**：在原克隆目录拉取最新代码并重新安装。如果你首次安装时传了 `--bin-dir`、`--agents` / `--all` 或 `--no-agy-global-mcp`，升级时沿用相同参数即可。升级会保留你改过的个人规则和配置，并自动更新未手动改动的受管 Mod 文件：

```sh
git pull
./bin/herdr-lead.mjs install
```

**卸载**：若安装时指定了自定义 `--bin-dir`，预览和卸载时一并传入相同的 `--bin-dir`。卸载按 SHA-256 清单精准清理受管文件，不会误删你的个人配置：

```sh
herdr-lead uninstall --dry-run
herdr-lead uninstall
```

---

## 进阶原理与技术参考

<details>
<summary>点击展开：MCP 接入机制、同 Tab 分屏、CLI 启动参数适配、防套娃参数与强隔离部署</summary>

### 1. 本地 MCP 如何接入各主理人 CLI

`herdr-lead mcp` 是标准 stdio 本地 MCP 服务，**默认仅对带有 `HERDR_ROLE=lead` 的主理人会话开放**；普通聊天或 Worker 即使连上也会拿到空工具列表，防止越权调用（`--allow-non-lead` 仅用于显式调试）。7 个工具（`herdr_get_lead_context`、`herdr_list_workers`、`herdr_spawn_worker`、`herdr_wait_workers`、`herdr_read_worker`、`herdr_send_worker`、`herdr_interrupt_worker`）的操作范围全部锁定在当前 Space 内。

| 主理人 CLI | MCP 接入与会话说明 |
| --- | --- |
| Antigravity (`agy`) | `install` 选中 `agy` 时默认合并写入 `~/.gemini/config/mcp_config.json`（7 个工具均设为 `eager: true`、`timeoutSeconds: 600`），保持默认 `agy` 标准 1× 配额路径、禁用 `--agent`。不想改全局配置可加 `--no-agy-global-mcp` 改用工作区 `.agents/mcp_config.json`。恢复旧会话可用 `herdr-lead agy --target <dir> -- --resume <id>`。 |
| Claude Code (`claude`) | 通过 Lead 工作区根目录的 `.mcp.json` 自动加载，并用单行 `@AGENTS.md` 导入同一份主理人规则。 |
| Codex (`codex`) | 启动器在启动时通过 `-c` 传入会话级 MCP（`tool_timeout_sec=600`），不写入全局 `~/.codex/config.toml`，Codex Worker 不继承该配置。默认以 `--no-daemon -s workspace-write` 启动在 Lead 工作区（业务目录保持只读）；传 `herdr-lead codex -- -s read-only` 可开全只读会话。 |

启动器会在含 `HC_TERMINAL_ID` 的 Herdr 终端中写入 `herdr.role=lead`、`herdr.lead_agent`、`herdr.lead_cli`、`herdr.lead_target` 与唯一的 `herdr.lead_session` 标签（若显式配置或传入模型，同时写入 `herdr.lead_model`），退出时自动核对归属并恢复或清理。

### 2. 同 Tab 自动分屏排版

默认 `pane` 模式下，每次启动新 Worker 都会自动通过 Herdr 布局文档重排当前 Tab（保留键盘焦点）：
- **2 格**：Lead 在左，Worker 在右，左右均分；
- **3 格**：Lead 占左半屏，两个 Worker 在右半屏上下均分；
- **4 格**：2×2 均分，Lead 在左上；
- **5 格及以上**：Lead 始终锚定左上，其余按行均布（如 5 格上 2 下 3、6 格 2×3、9 格 3×3）。

### 3. CLI 启动参数适配与防套娃参数

| 适配方式 | Worker CLI | 启动参数说明 |
| --- | --- | --- |
| 自动注入沙箱与审批参数 | Codex | 按 `write` / `review` 自动注入 `-s workspace-write` / `-s read-only` 与 `-a never`。 |
| 自动注入权限模式参数 | Antigravity、Claude Code | 按角色自动注入 `--mode accept-edits` / `--mode plan`（`agy`）与 `--permission-mode acceptEdits` / `--permission-mode plan`（`claude`）；具体命令审批策略随客户端版本决定。 |
| 自定义配置接入 | OpenCode、Cursor、Hermes、Qoder 等 | 接入为 Worker 时在 `~/.config/herdr-lead/workers.json` 配置档位；接入为 Lead 入口时在 `agents.json` 复制相近条目并用 `./bin/herdr-lead.mjs install --agents <key> --dry-run` 预检。 |

内置 Worker 档位默认 `args` 为空，带 Skill 派单时会自动附加单 Agent 指令；如需在运行时硬关闭子 Agent 派生（使审计字段 `subagent_lockout` 报告 `disabled`），可在 `~/.config/herdr-lead/workers.json` 对应档位的 `args` 中配置：
- **Codex**：`-c features.multi_agent=false -c features.multi_agent_v2=false`
- **Claude Code**：`--disable-slash-commands --disallowedTools Agent,Task,Workflow`
- **Antigravity**：保持默认 `agy` 会话，禁用 `--agent`（目前交互禁派生尚无法由启动参数核实，会报告 `unverified`）

### 4. Mod 同步清单与多目录隔离

`herdr-lead install` 默认将内置 `mods/` 同步到 `~/.config/herdr-app/mods/`，自动跳过 `RECIPE.md`、`preview.png`、`.DS_Store` 以及各 Mod 顶层的私有 `assets/` 目录。`~/.config/herdr-lead/installed-mods.json` 按解析后的部署目录记录每个受管文件的 SHA-256；切换 `HERDR_APP_HOME` 后各目录独立升级和卸载，使用 `--force` 可强制覆盖同名文件。

### 5. 更强隔离部署选项

- **Level 1 · 本机沙箱（默认）**：适合本地可信仓库，并行开发可配合独立 Git worktree；
- **Level 2 · 本机容器或独立 OS 账号**：将 Worker 放入 Docker 或独立系统账号，仅挂载目标目录与必要测试依赖；
- **Level 3 · 远程执行**：通过 `hc machine add` 注册 SSH 远端主机，另行配置远端仓库与权限后直接用 `hc` 操作（注意本机 Lead 的 MCP 接口默认以 `localOnly` 运行，仅操作当前 Space 内的本机终端）。

</details>

---

## 许可证

本项目使用 [MIT 许可证](LICENSE)。
