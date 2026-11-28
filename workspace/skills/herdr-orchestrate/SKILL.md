---
name: herdr-orchestrate
description: Herdr 主理人按任务选档，在当前 Space 内复用或启动 Worker，核验变更与回报。
---

# Herdr Worker 调度

## 沙箱与命令执行规则

- `hc` 和 `herdr-lead` 通常安装于工作区外的 `~/.local/bin`，分别需要访问 `~/.local/state/herdr-core` 和 `~/.config/herdr-lead`。每次工具调用单独执行一条命令，保留可辨认的命令前缀和原始 stderr。不要与 `env`、`ls`、`which` 串联或使用 `2>&1`。
- 沙箱报 `operation not permitted`、`EPERM` 或 `command not found` / `not found` 时，立即通过宿主批准的非沙箱或提权模式（如 `BypassSandbox`）重试该命令。若无法获准或重试后任一工具仍不可用，立即停止，向用户报告受阻步骤和具体报错。禁止自行代写业务代码。
- 优先用 `herdr-lead workers` 查档位。默认配置位于 `~/.config/herdr-lead/workers.json`；不要读取 `$HERDR_LEAD_WORKSPACE/workers.json`。

## 确认目标与终端

在 Lead 的 shell 中先运行上文的档位查询，再单独查询自己的终端。示例使用 POSIX shell。

```sh
hc get "${HC_TERMINAL_ID:?需要在 Herdr Lead 终端运行}" --json
```

从 Lead 自己的 JSON 把 `labels["herdr.space"]` 存入 `space_id`，把 `labels["herdr.tab"]` 存入 `tab_id`。另行执行 `hc ls --json` 查看候选；结果可能跨 Space 且省略标签。缺少 Space 时先确认归属。

## 主动选档与复用

| 档位 | 适合的任务 |
| --- | --- |
| `fast` | 改文案、查日志、局部小修或单文件测试。 |
| `default` | 常规功能、日常迭代、接口联调。未另选时用此档。 |
| `deep` | 复杂排障、并发与安全边界分析、架构设计或对应实现。 |
| `review` | 对已有代码或方案做只读评审，交付发现和依据。 |

按用户指定的档位或模型优先选用；写入任务与指定的只读档冲突时先澄清。用 `herdr-lead workers --json` 核对档位配置，再将选定的档位赋给 `tier`。按 Space 和档位筛选，针对候选地址用 `hc get` 复核。

```sh
hc ls --json --label "herdr.space=${space_id:?先确认当前 Space}" --label "herdr.worker_tier=${tier:?先选档}"
```

只复用同项目或指定 worktree、状态为 `idle` 或 `done` 且归本任务调度的 Worker。核对 `labels["herdr.worker_tier"]`、`herdr.worker_cli`、`herdr.worker_model`、`herdr.worker_effort` 与本次所需值（含单次覆盖），检查运行程序与当前目录。禁止将只读 review Worker 用于写入；跳过标签缺失、已恢复为 shell、正被人工接管或正在等待确认的终端。

## 编写并投递任务

明确目标、独占文件、共享接口、验收命令和回报地址。例如 A 独占实现文件，B 独占测试文件，事先约定输入、返回类型和错误行为。锁文件及生成物也指定唯一写入者。

```sh
spec="实现 parseConfig(text: string)，返回 {name: string}，无效输入抛 TypeError。仅编辑 src/config.ts，不派生子 Agent。运行类型检查，列出命令、退出码和遗留问题。完成或受阻时执行 hc send $HC_TERMINAL_ID '<摘要>'。"
```

上例在 Lead 侧展开回报地址。长报告存入 `/tmp` 下唯一文件，回报路径。

后台刚完成一轮、用户尚未点开的 Worker 状态为 `done`。`hc send --if` 只支持 `idle` 和 `working`，对 `done` 使用 `--if idle` 会报 `done not idle`。派工前用 `hc get "$worker_id" --json` 复核归属与当前状态，再按状态投递：

- `idle`：执行 `hc send --if idle "$worker_id" "$spec"`。
- `done`：执行 `hc send "$worker_id" "$spec"`，省略 `--if` 和 `--force`，以保留对 `blocked` 终端的保护。

其他状态暂缓投递。若投递失败，重新查询状态，避免重复派单。

## 启动新的 Worker

无匹配空闲 Worker 时，使用已选档位启动。待机 Worker 省略 `--task`。用 `--cwd` 指定业务 worktree，`--model`、`--effort` 只覆盖本次启动。

```sh
herdr-lead spawn --tier "${tier:?先选档}" --task "$spec"
```

默认 `--place pane` 沿用 Lead 的 Space 和 Tab，新 Worker 在当前 Tab 拆出可见分屏，正常退出时自动关闭。可选 `--place tab` 在同 Space 新开 Tab，或 `--place peek` 从左侧子 Agent 树点开。启动器清除四个 Lead 变量、标注档位/CLI/模型/effort，并省略 `--keep`。Desktop 接管时可能在 core 内部启用 keep 以便崩溃恢复，后续派工仍须核实 Worker 身份，按上文的 `idle` 或 `done` 规则投递。

**原生 hc 启动。** 明确选用原生命令时，按实际档位展开 CLI 和标签；遇到上述沙箱错误仍须执行重试和停工规则。下例的 `env -u` 是传给 Worker 的启动参数。下例对应随附的 `default`，使用其他档位时须同步参数、标签和沙箱权限，尤其是 `review` 的 `-s read-only`。

```sh
hc run --bg --no-parent --cwd "${HERDR_TARGET_DIR:?缺少业务项目}" \
  --label "herdr.space=${space_id:?缺少 Space}" --label "herdr.tab=${tab_id:?缺少 Tab}" \
  --label herdr.worker_tier=default --label herdr.worker_cli=codex \
  --label herdr.worker_model=gpt-6.2-sol --label herdr.worker_effort=max \
  -- env -u HERDR_ROLE -u HERDR_TARGET_DIR -u HERDR_LEAD_WORKSPACE -u HERDR_LEAD_AGENT \
  codex --no-daemon -m gpt-6.2-sol -c 'model_reasoning_effort="max"' "$spec"
```

## 进度与验收

记录启动返回的地址，用 `hc read "$worker_id" --lines 30` 查看已确认归属的终端。需要打断时执行 `hc interrupt "$worker_id"`。人工接管后，待用户交还控制再投递。

- 对照独占文件检查 diff、新增文件与用户已有改动；多 worktree 分别核对分支和提交。
- 检查接口是否吻合，运行聚焦测试或类型检查；若由 Worker 执行，核对命令、路径、退出码和失败输出。
- 让对应 Worker 修复发现的问题并复测，再向用户简报结果和未验证项。
