# AGENTS.md

内置 `antigravity` provider 通过 `agy acp` 调用官方 CLI。宿主从 `lib/agy.ts` 按路径加载 `src/index.ts`，不要改为 Next 静态导入。

## 开发流程

- 检查（在 pi-web 根目录）：
  - `npm run test:agy`：单元测试，加上通过真实 pi SDK、用 `test/fake-agy` 模拟 agy 的端到端测试；也包含在 `npm test` 里；
  - `npm run typecheck:agy`：单独检查本目录。根目录的 `npm run typecheck` 也会运行 `tsc --noEmit -p extensions/agy`；根 `tsconfig.json` 和 lint 仍排除本目录。
- 改 ACP 协议交互时，另跑 `cd extensions/agy && npm run smoke`。它调用真实 agy，会消耗额度；模型以 `test/smoke-real-agy.ts` 为准。
- 改动影响 pi-web 显示时，在 dev server（30143）上打开内置开关目测；不要动 30141 的稳定服务。
- 修 bug 时先补一个能复现问题的测试。fake agent 的脚本按 `SCRIPT:<name>` 来选择，需要新场景就在 `test/fake-agent.ts` 里加；真实抓包里的时序用 `SCRIPT:replay <文件>` 重放（`test/fixtures/`，放进仓库前把会话 id 换掉）。
- 涉及 pi-web 怎么调用 provider 的改动（子代理、side chat、自动命名、工具预设、压缩），在 `test/host.test.ts` 里按 pi-web 的做法复现。

## 版本与发布

- 随 pi-web 一起发布，没有单独的版本或标签。
- 共享运行时挂在 `globalThis` 上，键里带 `VERSION`；`/reload` 和 dev 热更新都不会重建它。改了 `src/runtime.ts` 中运行时或会话对象的结构时，要同时更新 `src/runtime.ts` 的 `VERSION` 和本目录 `package.json` 的 `version`，并在提交说明里写明"需要重启 pi-web"。

## 不要改变的设计约定

详见 `docs/design.md`。改动以下任何一条之前，先和维护者确认：

- 每个 ACP 会话在实际 cwd 中独占进程组；空闲 10 分钟回收，只有后台工作时从最后活动起最多保留 4 小时，进展重置预算，保留 binding。会话进程用 `agy acp --dangerously-skip-permissions`，登录不加此参数。仅对 agy 上报的请求应答：聊天放行，维护会话或已停止的回合拒绝工具权限，`interaction_*` 由用户回答。Stop 发 `session/cancel`，不依赖权限回调。
- 不向 agy 发送 pi 的 system prompt、工具清单或 skills；允许发送的输入见 `docs/design.md` 第 4 节。
- 仅在允许委派的父会话挂载 v2 子代理 MCP 桥；引导优先于 agy 内置子代理后台委派，完成通知由宿主投递，不用命令轮询。父会话 Stop 不终止子代理。工具契约见 `docs/design.md` §3.14。
- agy 执行过的操作用隐藏的镜像工具（`agy_*`）展示，镜像工具只等待 ACP 的结果，绝不重新执行。
- 不把 agy 的 slash 命令注册到 pi，不提供 agy mode 切换；管理命令只有 `/agy`。
- 压缩不取消 pi 自己的流程：pi 的 `/compact` 先让 agy 压缩再照常做摘要，`/agy compact` 只压缩 agy。
- 请求归属看它属于谁的 agent run（`options.signal` 与实例的 `ctx.signal` 是同一个对象），不认“注册 provider 的那个实例”，也不认 `options.sessionId`；找不到归属的按维护类处理。
- agy 的 `/compact` 不走 turn，不解除“已停止”状态；聊天不排队等它，新消息直接接管。
- factory 和模型列表加载时不启动 agy；agy 进程在第一次真正请求时才懒启动。
- 只管理自己拉起的进程组；不扫描、不终止其他 agy、language_server 或 hub 进程。
- 只使用官方的登录流程。不读取、复制或上传 `~/.gemini` 下的凭证，不读写 agy 的私有数据库。

## 代码地图

- `src/index.ts`：注册 provider、镜像工具、`/agy` 命令和会话生命周期钩子。
- `src/provider.ts`：streamSimple。负责锚点匹配后的续接、新开或 replay，并把事件泵成 pi 事件。
- `src/runtime.ts`：共享注册表、每会话进程、收发和权限应答、模型目录探测、空闲退出。
- `src/turn.ts`：一个 turn 的事件队列和阶段，agy 自己的工作何时算结束的判定。
- `src/acp.ts`：NDJSON JSON-RPC 和进程组生命周期。
- `src/subagents.ts` / `src/pi-agent.mjs`：pi-web 子代理 MCP 桥；`pi-agent.mjs` 是 agy 拉起的 stdio 中继，通过 Unix socket 或 Windows 命名管道连回插件。
- `src/auth.ts`：官方 `agy login --no-browser` 登录，宿主 Provider 页面也静态导入，只能依赖 Node 内置模块。跨进程锁在 `src/auth-lock.ts`（宿主维护）。
- `src/usage.ts`：`/agy usage` 的配额报告与会话计费用量统计。
- `src/debug.ts`：ACP 抓包与图片脱敏。
- `src/bindings.ts` / `src/replay.ts` / `src/mirror.ts` / `src/catalog.ts`：会话映射、历史转录、工具卡片形状、模型缓存。
- `docs/research/agy-acp-handshake.md`：agy 实测的协议形状。改协议处理前先对照这份文档；agy 升级后用 `docs/research/probe/` 重新实测。

## 文档与提交规范

- 仓库是公开的。代码、文档、测试、提交信息里不要出现个人路径、账号、邮箱、会话 id、订阅信息或本地私有配置。
- 文档写结论和约定，不写开发流水账。
