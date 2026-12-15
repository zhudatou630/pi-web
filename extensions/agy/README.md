# Antigravity（pi-web 内置，原 pi-agy-acp）

pi-web 内置的 provider：通过官方 Antigravity CLI 自带的 ACP 服务端（`agy acp`），把 Antigravity 的模型接成 pi 的 provider `antigravity`。原先是独立的 pi 扩展包 [pi-agy-acp](https://github.com/zhudatou630/pi-agy-acp)，现已并入 pi-web，旧仓库已归档。

定位是“在 pi 里用 Antigravity 的模型”，而不是在 pi 里再套一个 Antigravity 客户端：

- agy 执行过的命令、读写的文件、做过的编辑，都显示成 pi 原生的工具卡片（命令和输出、并排 diff）。
- 模型和思考档位直接取自 agy。
- 会话能在重启后接上。
- 运行中可以继续发消息，也可以随时停止。

> 非官方项目，与 Google 无关。使用时请遵守 Antigravity 的服务条款。

## 前提

- 已安装 Antigravity CLI（`agy --version` 为 1.5.x 或更高），并且已经在终端里用 `agy` 登录过。插件直接复用 CLI 的登录状态，不另外保存或读取任何凭证。
## 启用

默认关闭。在 pi-web 的 Settings › Models 点“添加 provider”，在“本地命令行”分组里选 Antigravity 即可开启；它的 provider 页里有“停用”。新会话立即可用，已打开的会话重新加载后生效。和其他 provider 一样，如果你用了 `enabledModels`，在 provider 页把需要的模型加进聊天列表。思考档位用 pi 自带的 thinking level，模型不支持的档位会显示为不可选。

以前在 `packages` 里装过 pi-agy-acp 的话，装着的那个优先，内置版不加载；把它从 `packages` 里删掉后再开启内置版。

如果 agy 没有登录，执行 `/agy login`，或在 pi-web 的 Provider 页面登录或切换账号。两者都用官方 `agy login --no-browser`：在自己的浏览器打开链接，授权后把授权码或回调地址粘贴到弹窗，不要发到聊天里。登录期间，共用此配置的 Pi Web 不会新开 ACP 进程。其他设备接管等待中的网页登录前需要确认。当前 Pi Web 会拒绝在有 agy 任务时切换账号；共用配置的新版实例会在下次使用时重启旧的空闲进程。切换前请先结束其他实例或终端里的 agy 任务。

## 用法

- **进程**：每个 ACP 会话在自己的工作目录独占一个进程组。空闲 10 分钟释放，不看标签页租约；仅剩后台工作时从最后一次活动起最多保留 4 小时，收到进展后重新计时。释放不删除绑定，下次消息自动恢复。
- **权限**：会话 `agy acp` 默认加 `--dangerously-skip-permissions`，agy 可以直接执行命令和修改文件，请只在你信任的目录里使用。插件只有收到 ACP 请求才能干预：聊天权限自动确认，维护类请求或已按 Stop 的回合收到普通权限请求则拒绝；收到 `interaction_*` 提问才弹出选择框，真实 agy 不一定会上报提问。
- **只读只是建议**：pi-web 的只读预设、side chat、只读的子代理靠 pi 的工具清单生效，对 agy 不起作用。这些场合插件会告诉 agy“本次请求不要改文件、不要运行会改动东西的命令”，但没有强制手段。
- **工具卡片**：`agy_bash`（命令及输出）、`agy_edit`（并排 diff）、`agy_write`（内容预览）、`agy_read`、`agy_tool`、`agy_todo`（计划）。这些卡片只用来展示，pi 不会把这些操作再执行一遍。
- **运行中发消息**：和 pi-web 其他模型一致，steer 会先在 pi 队列里排队（按停止可退回输入框），在工具边界或本轮结束后转给 agy；想要在长回复或等待期间立刻介入时，按停止（向 agy 发送 `session/cancel`）再发送即可。
- **后台命令**：agy 把耗时命令转到后台时，回复会一直等到命令结束，agy 的结果汇报会接在同一条回复里，和 pi 自己的 bash 一样。dev server 这类常驻进程不会占住回复；之后 agy 如果主动汇报，插件会自动开一轮回复显示出来。
- **语言**：插件自身的提示文字都是英文；agy 的回答语言跟随你提问的语言。
- **会话**：每个 pi 会话对应一个 agy 会话，重启后自动接上。在父会话最新回复处 fork 或开启 side chat 时，agy 1.5.23+ 优先用原生 `session/fork` 继承上下文；从历史中间分叉、父会话正忙或旧版 agy 则自动回退为新开会话并附上对话转录。这些会话也会出现在 agy CLI 的会话列表里，可以用 `agy --conversation <id>` 接着聊（`/agy status` 可以看到 id），但不要两边同时用同一个会话。
- **压缩**：pi 的 `/compact`（和 pi-web 的压缩按钮）会先让 agy 压缩自己的上下文，再照常压缩 pi 的历史，比原来多一次请求。只想压缩 agy 那边就用 `/agy compact`，一次请求，pi 的历史不动；它开始后不能用停止按钮取消，期间再发消息会打断它。上下文占用在下一轮回复后更新。
- **pi-web 子代理**：子代理选 antigravity 的模型时自动带上本 provider，不需要打开 `load_extensions`。agy 在子会话实际 cwd 中运行；采用 `worktree` 隔离时即为子代理的工作树；只读的子代理对 agy 也只是建议（见上）。
- **让 agy 调用 pi 的子代理**（需要支持这四个工具的 pi-web v2 子代理桥）：agy 决定委派时优先使用 Pi 子代理，也可以显式指定 profile 或模型（如“用 pi 的 explore agent 看一下 …”或“让 opus review …”）。工具与 pi-web 原生对齐：`Agent` 发起或恢复任务，`get_subagent_result` 读取结果或查状态，`steer_subagent` 补充指令，`abort_subagent` 请求停止。`Agent` 只在后台运行，报告由 pi-web 自动投递，无须等待或轮询。需要用 `get_subagent_result` 等待时默认 120 秒，上限 170 秒。从父会话卡片或右上角的 Agents 列表可进入子会话。父会话按停止不停止子代理，只暂停投递到用户下一次发消息。pi TUI 不提供。
- **规则和约束**：插件不会把 pi 的 system prompt 发给 agy。agy 的规则写在 agy 自己的位置：项目里的 `AGENTS.md` / `GEMINI.md` / `.agents/rules/`，或者全局的 `~/.gemini/`。
- **agy 自带的 slash 命令**：不会注册到 pi。真要用的话，在 agy 模型下直接输入 `/goal …`，会原样发给 agy。
- **管理命令**：`/agy status | usage | models refresh | login | new | compact | debug on|off | restart`。只输入 `/agy` 会列出这些子命令。

## 抓包核对

- 开启方式：用 `ACP_DEBUG=1` 启动 pi / pi-web，或者在 pi 里执行 `/agy debug on`。
- 抓包写到 `~/.pi/agent/pi-agy-acp/logs/acp-*.ndjson`，每帧一行，图片已脱敏。
- 只看发给 agy 的内容：`cd extensions/agy && npm run acp:tail`；在同一目录加 `-- --all` 可连同 agy 的回复一起看。

## 文件位置

都在 `~/.pi/agent/pi-agy-acp/` 下（如果设置了 `PI_CODING_AGENT_DIR`，则跟随它）：

- `bindings/<pi会话id>.json`：pi 会话和 agy 会话的映射。
- `catalog.json`：模型和思考档位的缓存，离线启动时使用。
- `config.json`：可选配置，只有 `agyPath`（agy 不在 PATH 里时指定路径）和 `extraArgs`（额外的 `agy acp` 参数）两项。
- `logs/`：抓包文件。

## 开发与测试

在 pi-web 根目录（依赖用 pi-web 自己的 `node_modules`）：

```sh
npm run test:agy        # 单元测试 + 通过真实 pi SDK 跑的端到端测试（用 test/fake-agy 模拟 agy）；也包含在 npm test 里
npm run typecheck:agy
(cd extensions/agy && npm run smoke)   # 连真实 agy 的冒烟测试（gemini-4-carbon、low，会消耗少量额度）
```

设计见 [docs/design.md](docs/design.md)，调研见 [docs/research/](docs/research/README.md)。

## 许可证

[MIT](LICENSE)
