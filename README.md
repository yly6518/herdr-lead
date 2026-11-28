# herdr-lead

从 Herdr Desktop 的项目 Space 启动一位主理人（Lead）。它读项目、澄清需求、派工和验收；Worker 在业务仓库里写代码。切换项目时沿用同一套主理人规则。启动器使用 Node.js，无第三方运行时依赖。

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
    L -->|hc 派工| W
    W -->|回报给 Lead 终端| L
```

启动器先将调用目录（或 `--target`）保存到 `HERDR_TARGET_DIR`，再切换到 `~/.config/herdr-lead/workspace`，设置 `HERDR_ROLE=lead`、`HERDR_LEAD_WORKSPACE` 和 `HERDR_LEAD_AGENT`。agy、codex、claude 配置通过 `--add-dir` 加入目标目录，Codex 另带 `--no-daemon`。Worker 直接从业务目录启动，通常只加载业务侧项目规则。目录布局解决角色串用；同一系统账号的文件权限、用户级 skills 和 hc 控制权仍然共享，`--add-dir` 本身也不强制只读。

## 快速开始

准备 Node.js、Herdr Desktop（herdr-app）、可用的 herdr-core / `hc`，以及至少一个已登录的 Agent CLI。复制本仓库的克隆地址，在终端执行：

```sh
printf '本仓库的克隆地址：'
read -r kit_url
git clone "$kit_url" herdr-lead
cd herdr-lead
./bin/herdr-lead.mjs list
./bin/herdr-lead.mjs install --dry-run
./bin/herdr-lead.mjs install
```

在 Herdr Desktop 打开**业务项目**对应的 Space，点击 **＋**，选择已注册的 Lead 入口。安装器负责更新 `~/.config/herdr-app/programs.json`。若从终端启动，可先预览相同目标，再在真正的项目路径下启动：

```sh
herdr-lead agy --target /path/to/project --dry-run
hc run --cwd /path/to/project -- herdr-lead agy
```

打开会话后让 Lead 报出角色、当前目录和目标目录。当前目录应是 Lead 工作区，目标目录应是所选业务项目。使用其他 CLI 时，额外确认它能读取工作区规则和目标目录。

## 命令

| 命令 | 用途 |
| --- | --- |
| `herdr-lead list` | 查看配置中的 Agent key。 |
| `herdr-lead install [--agents a,b] [--all] [--force] [--dry-run]` | 安装工作区、启动入口并注册 Desktop 菜单。用 `--agents agy,codex` 指定子集，或用 `--all` 选择全部配置。加 `--force` 前先预览覆盖范围。 |
| `herdr-lead <agent-key> [--target <dir>] [--dry-run] [-- <extra-args...>]` | 从当前或指定项目启动 Lead，`--` 后的参数传给该 CLI。 |
| `herdr-lead workers [--json]` | 查看 Worker 档位与配置；`--json` 供脚本读取。 |
| `herdr-lead spawn [--tier <tier>] [--model <m>] [--effort <e>] [--place <place>] [--cwd <dir>] [--space <id>] [--tab <id>] [--task <text>] [--dry-run] [-- <extra-args...>]` | 在目标项目启动 Worker。默认档为 `default`，默认位置为 `pane`，另支持 `tab`、`peek`。省略 `--task` 可启动待机 Worker。 |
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

**Worker 档位。** 编辑 `~/.config/herdr-lead/workers.json` 可为不同任务配置 CLI、模型、effort 和附加参数。档位名描述用途，替换模型后仍沿用原来的派工规则。

| 档位 | CLI | 模型 | effort | 自动选用场景 |
| --- | --- | --- | --- | --- |
| `fast` | codex | `gpt-6.2-sol` | low | 文案、日志、小修、单文件测试 |
| `default`（默认） | codex | `gpt-6.2-sol` | max | 常规功能、日常迭代、接口联调 |
| `deep` | codex | `gpt-6.2-astra` | high | 复杂排障、并发或安全边界、架构设计 |
| `review` | codex | `gpt-6.2-astra` | high | 只读代码或架构评审，附加 `args: ["-s", "read-only"]` |

Lead 主动按任务复杂度和读写需求选档，尊重用户指定的档位或模型。先查同 Space、同目标项目或 worktree 的空闲 Worker，核对档位、CLI、模型和 effort（含本次覆盖）。有匹配者才复用，写入任务跳过只读 review Worker；无匹配者再用 `spawn`。每次启动会清除四个 Lead 环境变量，并写入 `herdr.worker_tier`、`herdr.worker_cli`、`herdr.worker_model`、`herdr.worker_effort` 标签。

要长期调整常规开发的用量，在 `workers.json` 的 `default` 条目把 `model` 改为 `gpt-6.2-astra`、`effort` 改为 `medium`，保留其他字段。要换 CLI，也在相应档位选择 CLI 与它支持的模型，例如 Claude Code 配 `claude-opus-5-5` 或 `claude-sonnet-5-5`，Antigravity 选 `agy`。切换 CLI 时同步调整其专用参数，特别是只读评审所需的权限设置。模型可用性以本机 CLI 和账号为准。

若只想为一个任务提高推理力度，可在 Lead 终端先预览覆盖后的启动命令。移除 `--dry-run` 即可执行，个人档位配置保持原值。

```sh
herdr-lead workers --json
herdr-lead spawn --tier default --model gpt-6.2-astra --effort medium --task '核对分页接口的返回字段' --dry-run
```

## 卸载

```sh
herdr-lead uninstall --dry-run
herdr-lead uninstall
```

安装前或命令尚未加入 PATH 时，可以从克隆目录运行 `./bin/herdr-lead.mjs`，参数完全相同。

## 许可证

本项目使用 [MIT 许可证](LICENSE)。
