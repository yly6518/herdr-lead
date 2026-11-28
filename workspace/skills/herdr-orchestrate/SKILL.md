---
name: herdr-orchestrate
description: Herdr 主理人在当前 Space 内分配任务、启动或复用 Worker、核验变更和收取回报时使用。
---

# Herdr Worker 调度

## 确认目标与终端

在 Lead 的 shell 执行。示例使用 POSIX shell；大写环境变量由启动环境提供，下面小写变量由本次派工设置。

```sh
hc get "${HC_TERMINAL_ID:?需要在 Herdr Lead 终端运行}" --json
hc ls --json
```

从 Lead 自己的 `hc get` JSON 读取两个标签：将 `labels["herdr.space"]` 赋给 `space_id`，将 `labels["herdr.tab"]` 赋给 `tab_id`。初次 `ls` 可能列出其他 Space，且省略标签。按确切标签过滤，再对同 Space 候选用 `get` 核对 Agent 类型、启动目录、当前目录（`foreground.cwd` 可用时）和状态。

```sh
hc ls --label "herdr.space=${space_id:?先确认当前 Space}" --json
```

仅复用目标仓库或指定 worktree 内、已知归本任务调度的空闲 Worker。shell、用户手动接管的终端和等待确认的会话均不可投递。缺少 Space 标识时，请在 Desktop 中确认归属；同名目录、终端序号或空闲状态都不能单独证明归属。

## 写一份可以直接验收的任务

每份任务写明目标仓库、独占文件、共享接口（字段、类型、错误语义）、验收命令和回报地址。例如 A 独占 `src/config.ts`，B 独占 `tests/config.test.ts`，双方先约定 `parseConfig(text)` 的输入、返回值及无效输入的行为。锁文件和生成物也要指定唯一负责人。需要改他人的文件时先回报 Lead 重分工。

```sh
# 示例：在 Lead 的 shell 中生成实际任务，派发前替换为项目中的路径、契约和命令。
spec="实现 parseConfig(text: string)，返回 {name: string}，无效输入抛 TypeError。仅编辑 src/config.ts；不派生子 Agent。运行项目类型检查，报告命令、退出码及遗留问题。完成或受阻时执行 hc send $HC_TERMINAL_ID '<摘要>'。"
hc send --if idle "${worker_id:?填入已核对的 Worker 地址}" "$spec"
```

`$HC_TERMINAL_ID` 在上面的双引号中展开为 **Lead 地址**；让 Worker 自己展开会发给它自己。长报告用 `mktemp` 在 `/tmp` 创建专属文件，向 Lead 发路径。若投递因状态变化失败，重新核对终端，勿强制输入。

## 启动新的 Worker

没有可复用 Worker 时，从目标仓库直接启动业务 CLI。沿用 Lead 的 Space、Tab 标签及上一步的任务。在独立 worktree 工作时，用已分配的绝对路径替换目标目录。

```sh
hc run --bg --no-parent --cwd "${HERDR_TARGET_DIR:?缺少业务项目}" \
  --label "herdr.space=${space_id:?缺少 Space}" \
  --label "herdr.tab=${tab_id:?缺少 Tab}" \
  -- env -u HERDR_ROLE -u HERDR_TARGET_DIR -u HERDR_LEAD_WORKSPACE -u HERDR_LEAD_AGENT \
  codex --no-daemon "$spec"
```

同时传入 Lead 的 `herdr.space` 和 `herdr.tab`，Herdr Desktop 会在当前 Tab 自动打开可见分屏（Pane）。Worker 正常退出时，分屏自动关闭。

记录返回的终端地址，核对 Space、Tab、目录及 Worker 身份。启动其他业务 CLI 时同样用 `env -u` 清除 Lead 变量。自动启动命令不传 `--keep`。Desktop 接管终端时可能在 core 内部启用 keep 以便崩溃恢复；后续派工仍须核对终端身份并用 `hc send --if idle` 投递，避免把任务输入恢复后的 shell。

同一 Space 另开 Tab 时，保留 `herdr.space` 并给 `herdr.tab` 一个新的唯一值。要在左侧子 Agent 树中点开 Peek，保留 `herdr.space`，去掉 `--no-parent` 并省略 `herdr.tab` 标签。

## 查看进度、停止与验收

```sh
hc read "$worker_id" --lines 30
hc interrupt "$worker_id"
```

按需读取已确认归属的任务终端；用户要求暂停或任务确需打断时才执行第二条。人工接管后停止自动投递，直到用户交还控制。

- 对照独占文件检查仓库状态与 diff，包括新增文件，区分已有改动。多 worktree 时逐一核对分支与提交。
- 检查共享接口是否吻合，运行聚焦测试和类型检查。若由 Worker 运行，核对命令、路径、退出码与失败输出。
- 对每个缺陷让原负责人修复并复测。向用户给出结果、验证依据和待决项。
