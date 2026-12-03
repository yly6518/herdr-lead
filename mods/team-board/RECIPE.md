# Team Board

Team State 展示当前 Space 的主理人、工位和可借调终端。头像标识运行中的**模型家族**，紧邻岗位名的徽章标识 **Agent CLI**。因此同一 OpenCode 工位从 DeepSeek 换到 Qwen 时，角色会随之改变。

![Team Board](preview.png)

图中是虚构的 Demo Studio。Gemini 主理人待命，Codex 正使用 GPT 开发，OpenCode 的 DeepSeek 已完成审查。预览用这组数据从面板的视图描述排版，仅包含看板区域。

## What you see

- 顶栏显示 Space 名称、整个 Space 存活的受管 Worker 数与总配额。四段色轨依次为 IDLE、WORK、REVIEW、DONE。四枚计数徽章包含主理人及本队在岗 Worker，阻塞时整条色轨转为告警色。完成数大于零时，`Done N` 徽章用实心完成色和高对比文字。
- **LEAD · 主理人**卡使用 68 × 68 像素的头像外框，圆角 8 像素，外圈为 2 像素状态色描边，内部图像区为 64 × 64 像素。卡上显示 CLI 徽章、模型角色名、终端地址、挂载形态、状态、已知的具体型号和目标目录末级名称。离线时显示 LD。
- **LEAD ▾ DISPATCH & GATES** 下按岗位排列工位。每组显示职责、在岗数／编制和借调关系。在岗卡使用 68 × 68 像素的头像外框，圆角 8 像素，外圈为 2 像素状态色描边，内部图像区为 64 × 64 像素。卡上保留 READ／WRITE、档位、模型、强度和 Peek。
- DONE 的卡框、头像描边、胶囊底色和顶栏完成提示优先使用主题绿色 `ansi2`，缺失时回退到 `done`，两者均缺失时使用默认绿色。「✓ DONE」胶囊文字自动选择对比度最高的候选色。IDLE 使用中性卡框和头像框，胶囊用低对比底色与文字。工作中头像显示青色描边，胶囊带旋转指示。阻塞或错误时卡框和头像用红色描边。
- 空槽用低对比虚线框，显示编号、默认档位与角色。可借调终端逐条列在空槽下。大编制在已展开的工位之后显示折叠的空槽数。本队临时托管 Worker 列在 AD HOC 区。其他队伍的 Worker 列在 OTHER TEAM 区并计入总配额。
- 名称使用 12–16 像素字，标签使用 9–11 像素字。界面使用宿主主题色，头像保留自己的夜蓝底和像素轮廓。顶栏固定，岗位区独立滚动。

## How it behaves

- 无人在线时为 OFFLINE。任何节点阻塞或出错优先显示 BLOCKED；接着检查工作中的审查岗或审查角色，再检查工作中的主理人、开发岗或写入角色，分别显示 REVIEWING 和 EXECUTING。其余情况下，有完成节点为 READY，在线待命为 STANDBY。
- Herdr 的 Agent 未读 DONE 会持续显示，直到被查看或状态变化。仅终端报告完成时（例如没有分屏的 Peek 终端），或看板通过工作状态或回合编号推断出完成时，DONE 保持三分钟，到期自动回落 IDLE。Agent 报告的新回合 DONE 也会刷新保持窗，供随后切回待命时使用。点击 DONE 卡片或卡内 Peek 会立即确认完成，同时照常聚焦或预览终端。
- 待命角色睁眼微笑；工作或启动中收眉抿嘴，眼底有屏幕反光，右上出现终端符号；阻塞或错误时眉头上扬、眼含泪光，伴有汗滴和问号；完成时弯眼露齿，双颊泛红，发侧有三颗金色星芒。每个角色具有自己的四色头发、虹膜配色和头饰。
- 点击工位先选 Tab 再聚焦 Pane。游离终端直接打开 Peek。卡内 Peek 按钮阻止点击向父卡冒泡。悬停卡片或按钮时底色高亮。候选提示只提供地址。
- 模型家族覆盖 Gemini、GPT、Claude、DeepSeek、Qwen、Grok、GLM、Kimi，另有戴耳机的通用 AI 角色。未上报型号时，Antigravity、Codex、Claude、Qoder 分别使用 Gemini、GPT、Claude、Qwen；其他 CLI 使用通用角色。已上报但无法识别的型号保留原名并使用通用头像。

## Built from

- Mod 名为 `team-board`，默认面板宽度 300 像素。命令面板的 **Open Team State Overlay** 打开浮层，**Toggle Team State Sidebar** 切换个人布局中的 `team-sidebar`。
- `main.js` 使用 GPUI 原生列表、`AvatarImage` 全彩图片槽和 `AvatarFallback`。工作指示使用 `.frames(..., 90)`。渲染读取 `spaces()`、`terminals()`、`agents()`、`panes()`、`theme()`。导航走 `tab.select`、`pane.focus`、`terminal.peek`。
- `logic.js` 独立计算 CLI 身份和模型身份。优先读取前台命令，然后读取启动命令。每条命令取提示词分隔符之前最后一个有效的 `-m`、`--model` 或 `--model=`。缺少命令行型号时，依次读取 Worker／Lead 标签、Agent／终端报告与终端标题。识别可带供应商前缀的型号。CLI 名称忽略路径、大小写及常见 Windows 和 JS 启动后缀。
- `pixel-avatars.js` 从空白 32 × 32 网格绘制头部剪影、衣领、刘海与鬓发、五官、头饰和表情，再铺角色轮廓与 Bayer 暗纹。以同行同色游程输出高 1 网格的矩形，SVG 标称 64 × 64，设置 `viewBox="0 0 32 32"` 和 `shape-rendering="crispEdges"`。所有轮廓、色板和像素都在 JS 源码中定义。角色概念参考图鉴文字，细节按本项目设定绘制。[AI 娘化图鉴](https://genderswapai.com/zh-CN/ai-gijinka)
- 导出文件使用 `avatars/<modelKey>-<expression>.svg`。在仓库根运行以下命令可重新生成全部美术文件。

```sh
node --input-type=module <<'JS'
import { writeFileSync } from 'node:fs';
import { MODEL_PROFILES, renderAvatarSvg } from './mods/team-board/pixel-avatars.js';
for (const key of Object.keys(MODEL_PROFILES)) {
  for (const state of ['idle', 'working', 'blocked', 'done']) {
    writeFileSync(`mods/team-board/avatars/${key}-${state}.svg`, renderAvatarSvg(key, state));
  }
}
JS
```

- `config.js` 通过 `readTextFile` 按派工端的顺序查找 `.herdr/team.json`（当前活动目录、通往目标根的父目录、目标根） 和本机 `~/.config/herdr-lead/workers.json`。本地文件由 `watchFolder` 监听。路径比较统一分隔符和尾斜杠，Windows 盘符路径忽略大小写。监听唤醒就重挂；读取中收到的目标变更合并为一次补读。切换目录与关闭视图会取消旧监听。

## Watch out

- 个人布局须有 `team-sidebar` 块才能用侧栏开关；浮层独立可用。以 220–460 像素侧栏、1.4 倍缩放为目标，长名称可截断。
- 仅收集当前机器和 Space 的存活终端。优先使用角色标签识别 Lead，兼容旧版实际启动的 `herdr-lead <agentKey>`。状态优先使用实时 Agent 报告；尚无状态为 Spawning，终端错误优先告警。
- 内置编制为 PM ×1、CODER ×2、REVIEWER ×1，总配额 4。项目提供岗位表后只展示配置的岗位，以及仍有在岗人员的已撤岗位。已撤岗位编制为零。省略借调列表表示无借调。超过八个槽位时优先展示全部在岗人员，其余空槽汇总。
- 队伍 ID 取项目配置所在根目录的 UTF-8 SHA-256 前 12 个十六进制字符。无项目配置时使用主理人目标目录或活动 Space 目录。在对应机器上解析物理目录（POSIX 使用 `pwd -P`，Windows 通过 PowerShell 查询目录句柄），哈希保留原生路径拼写。无队伍标签的旧 Worker 按本队展示。借调要求岗位、角色、状态匹配并提供绝对工作目录；候选工作目录与目标目录须解析到同一物理路径。写岗若带写能力标签，其值必须为字符串 `true`；无标签时保留旧版角色兼容。实际派工继续执行调度端的权限与目录校验。
- `init` 的第一行检查 `checking()`。运行中使用 `exec` 在头像目录枚举文件一次，macOS/Linux 用 `ls -1`，Windows 用 `dir /b /a-d *.svg`。缺图时使用 CLI 缩写。远端项目配置在进入时读取，本地监听失效时重新打开面板可重新订阅。

## Done when

- `node --test tests/team-board.test.mjs`、`npm test` 与 `herdr-app check mods/team-board` 全部通过。资产测试解码 36 份 SVG 的矩形，逐字节对比绘图函数输出，并分别检查眼部和嘴部区域的四态差异。
- 同一个 OpenCode 工位换模型后角色随之改变；未知型号仍有通用角色及明确的 CLI 名。审查、开发、阻塞、待检视与离线状态随终端更新。
- 自定义岗位、跨队 Worker、超额占用、大编制和慢读取期间连续编辑配置均有回归测试。卡片与 Peek 分别跳转到正确终端。
