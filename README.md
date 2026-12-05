# Pi Web

[pi](https://github.com/earendil-works/pi) coding agent 的本地浏览器界面，和 pi 共用本机 `~/.pi/agent` 下的配置与会话文件：命令行里开的会话可以在浏览器里接着聊，反过来也一样。

本项目最初 fork 自 [agegr/pi-web](https://github.com/agegr/pi-web)，之后独立开发，界面和功能设计都已和原版分开。感谢 agegr 的原始工作。

<!-- 截图：放到 docs/images/ 后取消注释
![聊天工作区：分屏、过程折叠与中文排版](docs/images/workspace.png)
-->

## 特点

### 聊天工作区

- **多标签与左右分屏**：标签可拖拽、跨窗口移动，显示未读和等待输入标记；切换标签保留草稿。规则见 [docs/chat-tabs.md](./docs/chat-tabs.md)。
- **过程与回答分开**：思考和工具调用折叠成带耗时与费用的步骤时间线，最终回答单独排版；流式输出显示实时耗时与速度。
- **引用、命令与追问**：选中回答或文件内容可作为多段引用卡片发进聊天并跳回原处；支持多 skill 芯片、扩展 slash 命令参数补全；运行中发送消息可选择引导（steer）或排队（follow-up）。
- **旁问（Side Chat）**：在不污染主对话的前提下开出只读旁聊临时追问，沿用主会话的模型、工具声明与缓存前缀以复用 prompt cache，并归入主会话家族。
- **分支与长会话导航**：从任意消息 fork 出新会话（侧栏按父子关系展示），或在同一会话内编辑重来、切换分支；提供整段提问列表、压缩（compaction）历史和未完成回合一键继续。
- **富内容渲染**：支持 Markdown 内嵌音频/视频播放、SVG 预览、展示公式一键复制为 LaTeX、代码块记住换行设置及宽表格适配。

### Agent 能力与自动化

- **内置子代理**：`Agent` 工具可派发前台或后台子任务，支持查看结果、引导和中止；支持 **Git worktree 隔离运行**（有改动自动提交分支，无改动自动清理）、按配置授予指定 **MCP server**、按项目定制与跨项目导入，顶部栏角标实时提示运行与失败状态。见 [docs/subagents.md](./docs/subagents.md)。
- **定时任务（Routines）**：按计划自动给 Agent 发 prompt，支持**每次新建会话**或**往同一对话追加**；内置调度器与运行历史页面，也可按全局或项目开启定时任务工具，在聊天里直接让 Agent 创建和调整。见 [docs/routines.md](./docs/routines.md)。
- **对话生图**：Agent 调用 `generate_image` 或从输入栏直接生成、改图，支持多种连接，见 [docs/image-generation.md](./docs/image-generation.md)。
- **工具预设与扩展**：全部、默认、只读、仅聊天（不加载工具和扩展）；默认加载 pi 的 MCP、codemode、工具搜索扩展并提供 MCP 管理页面；兼容扩展自定义 TUI 面板与交互对话框（含手机快捷按键栏）。
- **内置 Antigravity Provider（可选）**：可在设置中启用本地 `agy` CLI 接入，每会话独立进程、支持工具镜像卡片与多 hunk diff，并可桥接调用 Pi Web 内置子代理。

### 文件、随记、终端与浏览器

- **改动与文件**：右侧面板提供「改动 / 文件 / 随记」视图。改动视图可切换**全部未提交**与**仅本轮写过的**文件并显示增删行数，宽屏支持双栏并排 Git diff；文件视图多标签预览源码、Markdown（带大纲）、CSV/TSV 表格、图片、PDF、DOCX，支持**文本原地编辑**（带草稿保存）和**沙箱 HTML 预览**（支持加载项目内相对路径样式、脚本、图片与字体，见 [docs/html-preview.md](./docs/html-preview.md)）。
- **文件管理与引用**：支持拖拽文件或整个文件夹上传，目录树内新建、重命名、移动、删除，跨项目切换与文件内查找；输入栏 `@` 引用文件，文件选区可作为引用卡片发进聊天。见 [docs/files.md](./docs/files.md)。
- **随记（速记与常用语）**：跨项目共享的全局 Markdown 速记（支持可勾选待办清单、标签分组与并发编辑冲突保护）和常用语（可从输入栏 `+` 菜单一键插入）。见 [docs/notes.md](./docs/notes.md)。
- **内置终端与浏览器**：内置终端支持独立明暗主题（[docs/terminal.md](./docs/terminal.md)）；浏览器标签可一键探测并在面板里打开本机开发服务，远程访问时自动代理（[docs/preview.md](./docs/preview.md)）。

### 会话与项目

- **多项目侧栏**：按项目、按状态或按时间分组，支持项目**目录分组**、置顶项目、拖拽排序、快速搜索面板，以及会话置顶、归档、标为已读未读（含全部已读）和批量操作。
- **状态提醒**：浏览器标签页 **favicon 与应用角标**同步反映侧栏状态，未读回复与未查看错误一目了然。
- **Git worktree**：同一仓库的 worktree 归到一个项目下，支持新建、切换、删除及缺失工作目录恢复，见 [docs/worktrees.md](./docs/worktrees.md)。

### 中文与代码排版

- 内置更纱黑体 / 更纱等宽（中文恰好占两个英文字符宽），不依赖本机字体。
- 正文字体方案可选：系统字体（默认）、更纱黑体、霞鹜文楷。
- 中性配色（参照 Cursor 与 VS Code 取色），支持浅色、深色和跟随系统；字号、字重、圆角遵循统一规范，见 [docs/ui.md](./docs/ui.md)。

### 模型、用量与导出

- **模型与缓存控制**：模型菜单内直接切换思考力度并按模型记忆；支持 Anthropic Prompt Cache TTL（5m / 1h）切换、按模型覆盖 Base URL；每个会话冻结启动时的上下文文件（如 `AGENTS.md`）以保护缓存命中。
- **用量统计**：Usage 页面按模型 / 日期统计 token、费用、缓存命中率、首 token 延迟（TTFT）和输出速度（TPS），以及星期 × 小时热力图；会话面板展示上下文构成、费用和子代理用量。
- **导出**：回答、宽表格和 Mermaid 图可导出为图片；会话可导出为带 YAML frontmatter 的 Markdown 或 HTML。

### 设置与运维

- 网页内管理 provider 登录与 API key、聊天模型范围与请求参数、插件与技能（逐项开关与项目级覆盖）、MCP、子代理与定时任务设置，见 [docs/settings.md](./docs/settings.md)。
- 设置页一键更新并重启；可选密码登录；适配手机触摸操作；界面支持简体中文和英文。

## 安装与运行

环境要求：Node.js >= 22.19.0。自动读取本机已有的 `~/.pi/agent` 配置。

### npm

```bash
npm install -g @calmabacus/pi-web
pi-web
```

### Git

```bash
# 1. 安装依赖并构建
git clone https://github.com/zhudatou630/pi-web.git
cd pi-web
npm install
npm run build

# 2. 启动服务（前台运行）
npm start

# 或后台常驻启动（推荐 AI Agent 自动部署时使用，避免前台卡命令超时）
nohup npm start > pi-web.log 2>&1 &
```

服务启动后，访问 `http://127.0.0.1:30141`。

## 更新

npm 全局安装并通过 `pi-web` 启动时，可从 **设置 → 常规 → 版本与更新** 查看当前版本和更新状态；新会话页面也会提示新版本。点击“更新并重启”后，页面会等待服务恢复并自动刷新。请先结束 Agent / 子代理任务并关闭内置终端；更新期间服务会短暂不可用，配置和会话仍保存在 `~/.pi/agent`。

Git 安装、systemd / PM2 托管，以及没有安装目录写入权限的实例使用手动更新，页面仍会提示新版本。如需单独关闭版本检查，可设置 `PI_WEB_SKIP_VERSION_CHECK=1`。设置了 `PI_OFFLINE`（即使值为空）也不会访问 npm 检查新版本。

npm 手动更新（先停止正在运行的 Pi Web）：

```bash
npm install -g @calmabacus/pi-web@latest
pi-web
```

如果页面更新超时，请查看启动 Pi Web 的终端输出，并使用以上命令恢复。

Git，在项目根目录下执行：

```bash
git pull && npm install && npm run build
npm start # 或后台运行：nohup npm start > pi-web.log 2>&1 &
```

## 常用参数

Git 安装用 `npm start --`，npm 全局安装把前面换成 `pi-web` 即可。

- **改端口**：`npm start -- -p 8080`
- **局域网访问**：`npm start -- -H 0.0.0.0`
- **访问密码**（局域网建议设置，用户名固定为 `pi`）：`PI_WEB_PASSWORD='your-password' npm start`
- **后台常驻 / 不自动弹浏览器**：`npm start -- --no-open`
- **定时任务调度器**：生产构建默认开启、`next dev` 默认关闭；可通过 `PI_WEB_SCHEDULER=1` 或 `0` 显式覆盖
- **同时开很多页面时走 HTTP/2**：纯 HTTP 下浏览器对同一地址最多 6 条连接、所有标签页共用，而每个打开的聊天、终端和监视中的文件各占一条事件流，开多了其他请求会排队。用终止 TLS 的反向代理即可换成 HTTP/2，Pi Web 无需改动：本机如 `caddy reverse-proxy --from localhost:8443 --to 127.0.0.1:30141`，远程如 `tailscale serve`（外部主机名加入 `PI_WEB_ALLOWED_HOSTS`）。开发者工具 Network 面板的 Protocol 列显示 `h2` 即生效。
- **远程打开本机服务（浏览器标签页）**：设置 `PI_WEB_PREVIEW_PORT` 和 `PI_WEB_PREVIEW_URL`，见 [docs/preview.md](./docs/preview.md)

## 对话生图

在 **设置 → 图片生成** 中开启并启用连接（配置保存在 `~/.pi/agent/images/settings.json`）后，既可由 Agent 调用内置 `generate_image` 工具，也可从输入栏 `+` 菜单直接生成或改图（支持仅聊天模式）。配置与使用方式见 [docs/image-generation.md](./docs/image-generation.md)。

## License

[MIT License](./LICENSE)。本项目最初 fork 自 [agegr/pi-web](https://github.com/agegr/pi-web)，原作者版权声明保留在 LICENSE 中。
