---
name: herdr-orchestrate
description: Herdr 主理人按角色在当前 Space 派工，通过 wait 和 read 收取本轮结果，完成独立审查与返修。
---

# Herdr Worker 调度

## 确认环境，选择执行者

1. 调用 `herdr_get_lead_context` 核对 Lead、Space、Tab 和目标项目，再用 `herdr_list_workers` 查候选。按本机档位配置选用 Worker；配置路径为 `~/.config/herdr-lead/workers.json`。
2. 独立代码或方案审查、跨模块只读调查与根因分析优先用 `review`（`role=review`），复杂问题可覆盖模型或 effort。确认需要写入后再按改动选 `fast`（小修）、`default`（常规开发）或 `deep`（复杂修复或架构实现），三者均为 `role=write`。遵从用户指定的模型与档位，只读角色不得接写入任务。
3. 从 `herdr_list_workers` 的 `team` 读取生效的 `.herdr/team.json`、岗位配额和可选协作说明 `guidePath`（默认 `.herdr/team.md`）。先复用同 Space、同项目或指定 worktree、处于 `idle` 或 `done` 且已收齐输出的同岗位 Worker。核对角色、档位、CLI、模型和 effort，避开人工接管的终端。有空位时按需带 `duty` 启动，待机可省略 `task`。满员时不新开、不关窗，按 `fallback` 顺序用 `herdr_send_worker` 将任务交给最近的合格空闲岗，保留原岗位标签，无人可接则等待。写任务设置 `require_write: true`，独立审查避开原写入窗。
4. 任务写明目标、独占文件、接口和验收命令。并行任务各自拥有不同文件。要求 Worker 在自己终端输出改动、测试命令、退出码和未验证项，随后结束回合。执行任务无需调用编排工具。

## 本机受信技能

`herdr_list_workers` 的 `skills` 来自 `~/.config/herdr-lead/skills.json`。遇到 `skills_error` 时仍可盘点和派发普通任务。正文只从 `~/.config/herdr-lead/skills/<id>/SKILL.md` 加载，可用 `herdr-lead skills --json` 校验单文件及配置的 `sha256`。目录防链接以本机 `~/.config/herdr-lead` 及其父目录写权限受控为前提。

Lead MCP 默认只对 Lead 会话开放，操作限于当前 Space。派工会核验技能受众、目标 CLI 和实际写权限。`herdr_spawn_worker` 与 `herdr_send_worker` 传 `skill` 和非空 `task`，CLI 对应用 `--skill <id>`。技能仅用于当前轮次，复用与顶班时应重新选择。写技能在 `require_write: false` 时仍须通过写权限核验。

Worker 以单 Agent 执行本轮任务，禁止派生子 Agent。带技能新建和派单的 `subagent_lockout` 为 `disabled` 时表示检测到禁派生启动参数，`unverified` 表示无法核实。运行时禁派生需要用户在本机 `~/.config/herdr-lead/workers.json` 配置档位参数。Codex 可用 `-c features.multi_agent=false -c features.multi_agent_v2=false`，Claude Code 可用 `--disable-slash-commands --disallowedTools Agent,Task,Workflow`。Antigravity 的交互禁派生参数尚未核实，沿用默认 `agy` 会话与标准 1× 配额路径，禁用 `--agent`。

## 等待与收取结果

默认 pane 保留 Lead 为 parent，同时传入 `--outlive-parent --no-notify` 及 `herdr.space`、`herdr.tab` 标签。新 Worker 启动后，当前 Tab 的窗格会自动排成平衡网格，键盘焦点保持原位。Lead 重连后先核实终端、任务与轮次，再继续。

通过 `herdr_wait_workers` 等本任务的 Worker。并行时处理先到的事件；只有等待对象确属当前 Lead 的子终端时，才使用按子终端等待。复用其他已核实归属的 Worker 时，按其具体终端等待。

| 唤醒原因 | Lead 的下一步 |
| --- | --- |
| done 或退出 | 用 `herdr_read_worker` 取该终端本轮结论，核对修改版本、测试命令及退出码。初始待机或没有结论的退出不能证明成功。 |
| blocked 或 error | 读取具体错误，在原授权范围内恢复。若需新权限或无法恢复，报告原因；禁止代答权限框。 |
| message | 先处理用户的新指令；若要求停止，核实目标后用 `herdr_interrupt_worker` 中断并检查状态。 |
| timeout | 检查点到达，继续等待尚未完成的任务。 |

## 独立审查与返修

指定 `review` 档审查同一版本或工作树差异，审查期间暂停对该版本的写入。Codex 审查角色使用只读沙箱；以下 Git 命令避免外部 diff 程序及可选索引锁。补查暂存变更和相关新增文件。

```sh
git --no-optional-locks status
git diff --no-ext-diff
git diff --no-ext-diff --cached
```

审查员在终端输出 **通过 / 需返修 / 需决定**，附文件行号、影响和依据。Lead 用 wait + read 收取结论，将可修缺陷用 `herdr_send_worker` 发给原写入 Worker，复测后复审新差异。交付时简报改动、证据和遗留项。只有需要用户选择的设计分歧、不可恢复的阻塞或超出授权的外部影响才中断流程。

已授权的 Git commit 或 PR 一律禁止附带 `Co-Authored-By` 或任何 AI 署名。

## MCP 不可用时

每次工具调用只运行一条前缀清晰的 CLI 命令。用 `herdr-lead workers` 查档位，`herdr-lead spawn` 启动，`herdr-lead wait` 等状态，`herdr-lead read` 取本轮输出，`herdr-lead send` 派单或返修，`herdr-lead interrupt` 中断。必要时使用同 Space、已核实归属的原生 `hc` 命令。不要串联环境探测或用 `2>&1` 合并错误。

```sh
herdr-lead spawn --tier default --task "${spec:?请先准备任务}"
```

沙箱报 `operation not permitted`、`EPERM` 或 `not found` 时，通过宿主批准的非沙箱或提权模式单独重试一次。未获准或仍受阻就停止，报告命令和具体错误。Lead 始终遵守业务目录写入边界。
