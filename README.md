# Pi Web

[pi](https://github.com/earendil-works/pi) coding agent 的本地浏览器工作台，与 pi 共用本机 `~/.pi/agent` 下的配置与会话文件：命令行里开的会话可以在浏览器里接着聊，反过来也一样。

本项目最初 fork 自 [agegr/pi-web](https://github.com/agegr/pi-web)，之后独立开发，界面与功能设计已与原版分开。感谢 agegr 的原始工作。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/images/workspace-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="./docs/images/workspace-light.webp">
  <img alt="Pi Web 工作区：多项目侧栏、多标签聊天、子代理与 Git diff" src="./docs/images/workspace-light.webp">
</picture>

## 特点

### 聊天工作区与分屏

- **多标签与左右分屏**：标签可拖拽、跨窗格移动，显示未读与等待输入标记，切换标签保留草稿（[docs/chat-tabs.md](./docs/chat-tabs.md)）。
- **过程与回答分开**：思考与工具调用折叠为带耗时与速度（TTFT / TPS）的步骤时间线，最终回答单独排版；支持内嵌音视频、SVG 预览与 LaTeX 公式复制。
- **旁问（Side Chat）与分支**：在不打断主对话的前提下开出只读旁聊临时追问，沿用主会话模型、工具与缓存前缀以复用 prompt cache；支持从任意消息 fork 新会话或在同会话内切换分支。
- **引用、命令与追问**：选中回答或文件代码即可生成多段引用卡片并跳回原处；支持多 skill 芯片、扩展 slash 命令参数补全，以及运行中引导（steer）或排队（follow-up）。

![左右分屏、旁问与按状态分组的侧栏](./docs/images/split-workspace.webp)

### 文件、随记、终端与浏览器

- **改动、文件与随记**：右侧面板集成三套固定视图。改动视图区分全部未提交与本轮写入文件，宽屏支持双栏语法高亮 Git diff；文件视图多标签预览源码、Markdown（带大纲）、CSV/TSV、图片、PDF、DOCX，并支持**文本原地编辑**（[docs/files.md](./docs/files.md)）与**沙箱 HTML 预览**（[docs/html-preview.md](./docs/html-preview.md)）。
- **文件操作与随记**：支持拖拽文件/文件夹上传、目录内新建/重命名/移动/删除、`@` 引用文件；随记提供跨项目共享的 Markdown 速记（带待办清单与标签分组）和常用语（输入栏 `+` 一键插入，[docs/notes.md](./docs/notes.md)）。
- **内置终端与浏览器**：内置终端支持独立明暗主题（[docs/terminal.md](./docs/terminal.md)）；浏览器标签可一键探测并打开本机开发服务，远程访问自动代理（[docs/preview.md](./docs/preview.md)）。

### 会话、项目与中文排版

- **多项目侧栏**：支持按项目、按状态、按时间分组与排序，支持项目目录分组、置顶、快速搜索、归档与批量操作；浏览器 favicon 与应用角标同步提醒未读和未查看错误。
- **Git worktree**：同一仓库的 worktree 归入同一项目，支持新建、切换、删除及缺失工作目录恢复（[docs/worktrees.md](./docs/worktrees.md)）。
- **中文与代码排版**：内置更纱黑体 / 更纱等宽（中文等宽对齐），正文字体可选系统字体、更纱黑体或霞鹜文楷；浅色 / 深色 / 跟随系统三态配色遵循统一设计规范（[docs/ui.md](./docs/ui.md)）。

### Agent 能力与定时任务

- **内置子代理**：`Agent` 工具可派发前台或后台子任务并支持查看、引导与中止；支持 **Git worktree 隔离运行**（有改动自动提交分支）、按配置授予 **MCP server** 及项目级定制覆盖（[docs/subagents.md](./docs/subagents.md)）。
- **定时任务（Routines）**：按计划自动向 Agent 发送 prompt，支持**每次新建会话**或**追加到同一对话**，内置调度器与运行历史，也支持按项目开启聊天内创建工具（[docs/routines.md](./docs/routines.md)）。
- **工具预设、扩展与生图**：提供全部 / 默认 / 只读 / 仅聊天预设；默认集成 pi 的 MCP、codemode 与工具搜索，兼容扩展自定义 TUI 面板；支持内置对话生图与改图（[docs/image-generation.md](./docs/image-generation.md)）。

![定时任务页面与按时间分组的侧栏](./docs/images/routines.webp)

### 模型、设置与 Antigravity

- **统一网页管理**：网页内配置各 Provider 登录与 API key、聊天模型范围、按模型记忆的思考力度、Anthropic Prompt Cache TTL（5m / 1h）、MCP、插件与技能（含项目级覆盖）以及子代理（[docs/settings.md](./docs/settings.md)）。
- **内置 Antigravity Provider（可选）**：可在 **设置 → Models** 启用本地 `agy` CLI 接入（如 Gemini 4 Neon、Claude Opus 5.5 等），每会话独立进程、带工具镜像卡片与多 hunk diff，并可桥接调用 Pi Web 子代理。
- **会话缓存保护**：每个会话冻结启动时的上下文文件（如 `AGENTS.md`），避免跨重载破坏缓存前缀。

![模型与 Provider 设置（含内置 Antigravity CLI 与缓存 TTL）](./docs/images/settings-models.webp)

![子代理管理与项目级开关](./docs/images/settings-subagents.webp)

### 用量统计与导出

- **Usage 仪表盘**：按模型 / 日期 / 项目统计费用、token、缓存命中率、首 token 延迟（TTFT）、输出速度（TPS）与活跃热力图；会话面板展示上下文构成、费用与子代理用量。
- **导出**：回答、宽表格与 Mermaid 图可导出为图片；会话可导出为带 YAML frontmatter 的 Markdown 或 HTML。

![Usage 统计面板：每日费用、多模型缓存命中率、TTFT 与 TPS](./docs/images/usage.webp)

### 移动端与日常运维

- **手机触摸适配**：针对窄屏与触屏独立优化顶栏、侧栏抽屉、文件面板与扩展自定义面板；支持设置页一键更新并重启、可选密码登录，以及简体中文 / 英文界面。

![手机端视图：聊天、侧栏抽屉与项目文件树](./docs/images/mobile.webp)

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
