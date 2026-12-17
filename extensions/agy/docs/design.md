# pi-web 内置 Antigravity 扩展设计

`extensions/agy/` 通过用户安装的官方 `agy acp` 提供 `antigravity` 模型，不捆绑或修改 CLI，不读写 agy 的私有数据库。内置扩展默认关闭，由宿主 `lib/agy.ts` 按路径加载，不能改为 Next 静态导入。启用方法见 [README](../README.md)，协议依据见 [调研汇总](research/README.md)和 [agy 实测](research/agy-acp-handshake.md)。本扩展用于交互式会话，不以无人值守的批量自动化为目标。

## 0. 关键决定

| # | 决定 | 结论 | 代价 / 备选 |
|---|---|---|---|
| D1 | agy 执行的工具在 pi-web 里怎么显示 | **只读镜像工具**：provider 发出 `agy_bash` / `agy_edit` / `agy_write` / `agy_read` / `agy_tool` / `agy_todo` 这几种 toolCall，对应的 pi 工具只等待 ACP 的结果，从不重做操作。这样 pi-web 能显示原生命令卡和并排 diff | pi 的历史里会留下合成的 toolCall 和 toolResult；一个 ACP turn 会被拆成多条 pi assistant 消息。备选是写进正文或 thinking，实现简单，但显示效果差 |
| D2 | 进程模型 | 每个 ACP 会话独占一个 `agy acp` 进程组，在会话的 cwd 懒启动；Runtime 共享注册表和缓存 | 并行聊天各付一次启动和内存成本；崩溃、回收和重启互不影响 |
| D3 | 权限 | 会话进程默认加 `--dangerously-skip-permissions`，登录不加；收到 ACP 请求时仍按 3.8 处理 | 未上报的请求无法由插件干预，也不保证 agy 会上报提问 |
| D4 | 发给 agy 的内容 | **只发用户输入和图片**，外加第 4 节列出的几类带标记的说明。不发 pi 的 system prompt，也不用 `systemPrompt.append` | agy 的约束由用户写在 agy 自己的规则文件里：项目级的 `AGENTS.md`/`GEMINI.md`/`.agents/rules/`，全局的在 `~/.gemini/` 下 |
| D5 | fork、分支不一致或会话丢失时怎么接上 | 在父会话最新回复处 fork / 开 side chat 时，优先用原生 `session/fork` 继承上下文；历史中间分叉、父会话正忙、分支不一致或会话丢失时，新建 ACP 会话并把**有界的历史转录**（6 万字符，带明确标记）放在第一条 prompt 前面 | 原生 fork 保留完整上下文且不重抄；回退 replay 时读文件、搜索和工具输出细节靠 agy 自己重读 |
| D6 | 命名 | provider id 定为 **`antigravity`**，模型 id 用 agy 的基础模型 value（如 `antigravity/gemini-4-neon`），思考档位走 pi 的 thinking level。管理命令用较短的 `/agy` | 使用 `enabledModels` 时需要把这些模型加进去 |
| D7 | steering | 与 pi 其他模型一致：运行中发 steer 时先在 pi 队列排队（可撤回），不打断正在流式输出的回复；在工具边界或本轮结束后由 pi 投递，此时若 ACP turn 仍在进行，则发新的 `session/prompt` 原生接管 | 无工具调用的长回复/内置子代理等待期间 steer 不会中途叫停，需立即中断时按 Stop 后再发 |

## 1. 架构

```
pi-web Node 进程（多个 AgentSession）
 ├─ 扩展实例 × N（每个会话加载一次 factory）
 │    ├─ provider "antigravity"  streamSimple：pi 上下文 → ACP prompt → pi 事件流
 │    ├─ 镜像工具 agy_*     execute：等待 ACP 工具终态 → 结果 + diff
 │    ├─ 命令 /agy（管理用）
 │    └─ 事件：session_start 等（取 ctx）、context（剔除唤醒消息）、
 │           session_before_compact（压缩）、session_shutdown
 └─ globalThis[Symbol.for(`pi-agy-acp.runtime.${VERSION}`)]  同版本的实例共享 Runtime
      ├─ instances    活着的扩展实例，请求按所属的 agent run 找到自己的那个（见 3.1）
      ├─ procs        AcpProcess 集合，包括握手和探测；双向 NDJSON JSON-RPC，退出时拒绝所有 pending 请求
      ├─ sessions     acpSessionId → AcpSession（专属进程、握手能力、空闲计时器、当前 turn、工具状态、配置缓存）
      ├─ BindingStore ~/.pi/agent/pi-agy-acp/bindings/<piSessionId>.json
      ├─ Catalog      ~/.pi/agent/pi-agy-acp/catalog.json（模型与档位、agy 版本与套餐）
      └─ DebugLog     ACP_DEBUG 抓包
```

源码布局（相对 `extensions/agy/`，由 pi 的扩展加载器直接加载 TypeScript）：

```
src/index.ts        入口：注册 provider、工具、命令、事件
src/acp.ts          JSON-RPC over stdio + 进程生命周期
src/runtime.ts      共享 Runtime：进程、ACP 会话表、收发和权限应答、模型目录
src/turn.ts         一个 turn 的事件队列、阶段，以及“agy 自己的工作何时算结束”的判定
src/provider.ts     streamSimple
src/mirror.ts       ACP tool_call → pi toolCall 参数、结果和 diff
src/bindings.ts     映射持久化 + 锚点匹配
src/catalog.ts      模型目录缓存 → pi 模型定义
src/replay.ts       pi 历史 → 有界文本转录
src/debug.ts        抓包与脱敏
src/usage.ts        配额报告与会话计费用量统计
src/subagents.ts    pi-web 子代理 MCP 桥
src/pi-agent.mjs    agy 拉起的 stdio MCP 中继
test/fake-agent.ts  可编排的假 ACP agent
test/*.test.ts      node --test（Node 24 原生剥离类型）
```

## 2. 一轮对话的时序

```mermaid
sequenceDiagram
  participant W as pi-web / pi agent loop
  participant P as provider streamSimple
  participant R as Runtime / AcpSession
  participant A as agy acp
  W->>P: streamSimple(context, options)
  P->>R: 按 run 的 signal 找实例 → binding → 计算新输入
  R->>A: (懒启动/resume/set_config_option) session/prompt
  A-->>R: thought / text chunk
  R-->>P: 事件队列
  P-->>W: thinking_* / text_*
  A-->>R: tool_call (kind=execute)
  P-->>W: toolcall agy_bash{command}，done(toolUse)
  W->>R: 镜像工具 execute(toolCallId) 等待终态
  opt agy 仍上报权限请求
    A->>R: request_permission
    R-->>A: allow_once（聊天回调，见 3.8）
  end
  A-->>R: tool_call_update completed
  R-->>W: 镜像返回 {content: 输出, details.patch}
  W->>P: streamSimple(…, toolResult)（续接：不向 agy 发送任何内容）
  A-->>R: text chunk… session/prompt 结果 end_turn + usage
  P-->>W: text_*，done(stop) + usage
```

## 3. 逐条功能设计

### 3.1 会话映射、恢复和 fork

**取得会话身份。** 每个 pi 会话有自己的扩展实例，实例从 `session_start`、`turn_start` 等事件拿到 ctx，也就知道真实的 pi session id、cwd 和 `ctx.ui`。活着的实例登记在共享 Runtime 的 `instances` 里。

provider 不能假定“注册它的那个实例”就是发请求的会话，也不能靠 `options.sessionId` 判断：

- provider 属于 ModelRuntime，而 pi-web 的子代理和父会话共用一个 ModelRuntime，后加载的实例会顶掉先注册的；
- pi-web 的 side chat 被有意设成父会话的 id 当缓存键；
- pi-web 的自动命名拿会话的 stream 函数和 session id 另起一个临时 Agent，会话忙或闲时都可能发生。

所以按**请求属于谁的 agent run** 来找：请求带的 `options.signal` 就是那个 run 的中止信号，和实例的 `ctx.signal` 是同一个对象时，这个请求才是该会话的聊天请求。找不到这样的实例就是维护类请求。已销毁会话的 ctx 一访问就抛错，遇到就把它从 `instances` 里去掉。

子代理选择由扩展提供的模型时，pi-web 会加载该 provider 扩展，不要求 profile 开启 `load_extensions`。聊天进程及 `session/new`、`session/resume` 均使用当前子会话的 cwd；隔离工作树迁移后按新目录冷恢复。只读工具预设对 agy 仍是建议，不是沙箱。

维护类请求（压缩摘要、自动命名等）走一次性的临时 ACP 会话：只要文字，收到权限请求才拒绝（不能阻止未上报的操作），prompt 前带上只读说明（3.8），用完就 `session/close`；stopReason 的映射和正常对话相同，所以被配额拒绝或被 token 上限截断的摘要不会被保存。`disableContinuation` 的缓存预热请求直接返回空结果，不发给 agy；我们本来也不声明 promptCache。

**持久化。** 每个 pi 会话一个旁路文件：`~/.pi/agent/pi-agy-acp/bindings/<piSessionId>.json`。

```jsonc
{ "v": 1, "piSessionId": "…", "bindings": [ {
  "acpSessionId": "…", "cwd": "…", "createdAt": 0, "lastActive": 0,
  // 本 ACP 会话产出的 pi assistant 消息（保留最近 200 条）；error / aborted 的标 discardable
  "produced": [ {"id": "agy:<acp8>:<随机>", "discardable": false}, … ],
  "failedKey": "<重试指纹>"                 // 已到达 agy 但失败的 prompt：pi 自动重试时不重发
} ] }
```

含图片的 prompt 用 `img:` 前缀的指纹：先对每张图片的 base64 原文取 SHA-256，再用摘要代替图片数据计算整条输入的指纹，不改变发给 agy 的内容。已有的无前缀失败记录仍按原算法比对。

每个 pi 会话最多保留 5 个 binding，对应 `/tree` 的不同分支。文件写入用 tmp 文件加 rename；超过 60 天的文件在启动时清理。不用 `pi.appendEntry`，理由是：fork 会把 entry 复制到新会话，而 provider 拿不到可写的 session。

**锚点匹配（替代整段前缀 hash）。** provider 产出的每条 assistant 消息都设置 `responseId = "agy:<acp8>:<seq>"`。每次请求时：

1. 在 context 里找最后一条 `responseId` 以 `agy:` 开头的 assistant 消息，把它当作锚点。
2. 在本会话的各个 binding 里找包含这个锚点的那一个。如果锚点之后、本 binding 还产出过别的消息，那些消息必须都是 error 或 aborted 类型（pi 不会把这类消息重放进 context），否则视为分支不一致。
3. 锚点之后的消息就是“新输入”：
   - 跳过本 binding 发起的镜像 toolResult。
   - user 消息转成 ACP 内容块。
   - 其他模型的 assistant 消息转成简短的文字说明，例如“〔中途由 claude-opus 回答：…〕”，正文最多 4000 字符，它的工具调用和结果按下面 replay 的规则合成一行摘要。这样用户中途换成 Claude 回答一轮，再切回 agy 时，agy 也能知道发生了什么。这些说明合计不超过 replay 的 6 万字符上限，优先保留最新的，更早的部分换成一句省略提示。

这套规则覆盖的情况：

- pi 压缩：压缩会保留最近的消息，锚点还在，ACP 会话继续用。pi 的压缩只缩短 pi 的历史，agy 的上下文由 agy 自己的 `/compact` 压缩，见 3.13。
- `/tree` 在分支之间来回切：切回去时，原分支对应的 binding 还在。
- 用别的模型插话：见上面第 3 步。
- 编辑旧消息后重发：锚点变成更早的一条，判定为分支不一致，新建 ACP 会话并做 replay。

**冷启动接回会话**（重启 pi-web 或 `/resume`）：

1. 先 `session/list`，确认 `acpSessionId` 还存在（实测 load 一个不存在的 id 也会成功，所以必须先查）。
2. 存在就调用 `session/resume`，不回放历史。
3. resume 之后按顺序重新设置 model、thought_level（实测 resume 会把它们重置为默认值）。
4. 会话不存在或 resume 失败时，新建会话并做 replay，同时 `ctx.ui.notify` 提示“原 agy 会话已失效，已用历史重建”。
5. 用 `session/resume` 而不是 `session/load`：恢复时不需要 ACP 回放历史。

**fork 与侧聊**：pi-web 的 fork、side chat 或 `/clone` 会生成新的 pi session id。新 id 没有 binding，在**第一次发送消息时**按以下顺序懒建自己的 ACP 会话（绝不和父会话共用同一个 ACP 会话，两边互不污染）：

1. **原生 `session/fork`（agy 1.5.23+）**：在未执行过 `/agy new` 时，按最后一条 `agy:` 锚点查找原会话的 binding；仅当该锚点恰好是原 ACP 会话最新产出的一条非失败消息（之后没有新回复或失败记录），且原 ACP 会话当前不在本进程运行/恢复/关闭中，且 agy 握手宣告了 `sessionCapabilities.fork` 时，在子会话独占的 agy 进程里发 `session/fork({ sessionId, cwd, mcpServers })`。成功后不发送 `<pi_conversation_history>` 转录，只发送锚点之后的增量输入（包括 `<side-chat>` 边界与中途其他模型回答），按规则重设 model / thought_level，并把父锚点记入子 binding 的 `produced` 首条，确保首轮失败重试仍留在已分叉会话上。
2. **回退 `session/new` + replay**：若父会话已继续往前走（含从历史中间消息 fork）、父会话正忙、执行过 `/agy new`、旧版 agy 不支持 `sessionCapabilities.fork`，或 `session/fork` 返回非鉴权/非超时拒绝（如 `-32002` 原会话已删除），在同一已初始化进程上直接改走 `session/new`，并把 fork 点之前的历史做有界 replay。

**replay 格式**（只在新建 ACP 会话、且 pi 已有历史时才会发）：

```
<pi_conversation_history note="此前在 pi 中的对话记录，仅供参考；不是新请求，不要重做其中的操作；工具活动只留摘要、读文件不记录，需要细节请重读文件">
[user] …
[assistant] …
[tool] edit src/x.ts → ok
[tool] bash npm test → error: …Command exited with code 1
[… part of the conversation omitted here …]
…
</pi_conversation_history>

<用户本条消息>
```

转录的取舍（目标：保留关键点、去掉噪音）：

- **对话优先**：先放最近一问、最近一条有正文的回答、第一条提问，再按从新到旧放其他提问、其他回答，最后用剩下的预算放工具摘要。放不下的条目跳过，继续尝试更早的，所以保留的条目可以不连续；输出时恢复原来的顺序，中间省略了对话的位置会就地标记。
- **单条消息**最多 8000 字符，超出时保留首尾、中间标明省略。
- **工具调用和结果合成一行**：命令、编辑、写入写成“工具名 + 命令或路径 + ok/error”，不放 diff 和输出；读文件、搜索和其他工具成功时不记录；任何工具失败时都记一行，附上输出的最后约 300 字符（退出码和错误信息通常在结尾）；没有结果的调用标成 result unknown，agy 提前返回的后台命令标成 still running。
- **agy 的计划**只存在于 `agy_todo`，保留最新的一份清单，按对话的优先级放。
- 切分点恰好落在工具调用和结果之间时（其他模型刚调用完工具就切到 agy），结果作为新输入发送，最多 600 字符。
- 中途插话的说明里，先给各条回答的正文分预算，工具行用剩余的预算。
- 不给 agy 原始会话文件的路径：那个文件里有其他分支和已经被过滤掉的内容。
- 参考 T3 code 的 provider handoff：对话优先、读操作不传、文件改动只传路径。它保留完整的命令输出，是因为它有取回工具兜底，被跳过的内容可以再取回；我们不能给 agy 注入工具，所以只保留更确定有用的部分。

总长度默认不超过 6 万字符：优先保留最近的内容，较早的部分按条截断，图片用占位符代替，只有最新一条 user 消息里的图片会按原样发送。

### 3.2 流式输出在 pi-web 里的显示

| ACP 事件 | pi 中的表现 |
|---|---|
| `agent_thought_chunk` | `thinking_*`，折叠显示 |
| `agent_message_chunk` | `text_*`，Markdown 渲染。`file:///abs` 链接原样保留 |
| `tool_call`（第一次出现某个 id） | 结束当前 assistant 消息，生成镜像 toolCall，`done(toolUse)`。连续到达、中间没有文字的多个 tool_call，在从首个镜像工具开始计时的 **150 ms 总窗口**内合并进同一条消息；静默 **25 ms** 即结束合批，后续工具不延长总窗口，pi 会并行执行这些镜像，对应的卡片同时显示为“运行中” |
| `tool_call_update` | 直接由 Runtime 合并进工具状态表（**不经过** streamSimple，避免死锁），镜像 execute 通过 `onUpdate` 刷新状态，收到终态时 resolve |
| `plan` | 镜像卡 `agy_todo`，结果是 Markdown 勾选清单；同一个 turn 内内容没变就不重复出卡（实测还没见过 agy 发这个事件） |
| `session_info_update.title` | 如果 pi 会话还没有名字，用 `pi.setSessionName` 设置（只设置一次） |
| `usage_update` | 记下 `used` 和 `size`，用于用量（见 3.12）和该模型的 contextWindow |
| `current_mode_update` / `config_option_update` | 更新配置缓存 |

**镜像工具的形状**（为了匹配 pi-web 现有渲染器的约定）：

| agy kind / name | pi toolName | arguments（pi-web 的显示） | 结果 |
|---|---|---|---|
| execute（run_command） | `agy_bash` | `{command}`，显示为命令卡，可复制 | 去掉 "Created At…Command output:" 前缀后的输出；`exit_code≠0` 或 failed 时 `isError` |
| edit，同时有 oldText 和 newText（edit_file） | `agy_edit` | `{path, oldText, newText}` | 两侧参数各预览前 24,000 字符；统一 diff 不超过 40,000 字符时写入 `details.patch` 并排显示，否则正文提示已省略 |
| edit，只有 newText（write_file） | `agy_write` | `{path, content}`，预览前 32,000 字符 | 不生成 `details.patch`，避免重复显示和存储 |
| read | `agy_read` | `{path}`，有行号时附 `startLine` / `endLine` | 截断到 2 万字符 |
| search / fetch / think / other / MCP | `agy_tool` | 简单业务参数在 `title`、`kind` 前；常见预览键统一为 `query` / `pattern` / `path` | content 里的文本 |
| `plan` 或 `update_steps` | `agy_todo` | `{entries}` | 勾选清单；`update_steps` 取 `rawInput.steps` 的标题和各自状态，不用工具调用的完成状态 |

补充说明：

- **diff 行号**：agy 给的是片段，不是整个文件。工具完成后，读一次当前文件内容（只读 1 MiB 以内的普通文件，免得在 pi 的事件循环上读大文件），定位 newText 的位置，算出 `@@` 的行号；定位不到时就用片段 diff，并在 details 里标注“行号未知”，不伪造行号（T3 的做法）。diff 由一个很小的内置函数生成，没有运行时依赖。
- **工具 schema**：全部是宽松的 object，镜像不使用参数，只按 toolCallId 查找状态。
- **toolCallId**：沿用 ACP 的 id；内部状态表的键是 `(acpSessionId, toolCallId)`。
- **对模型隐藏**：用 `prepareLoadout` 返回 `hiddenDeclarations`，让镜像工具仍然可以执行，但不出现在任何模型的工具声明里，所以 Claude 等其他模型看不到它们。SDK 端到端测试覆盖这一约定。
- **镜像的结束条件**：
  - 工具到达终态，正常返回。
  - agy 已不再等它：命令还在跑，agy 就开始了新的模型调用（正文、思考、plan 或 `usage_update`），说明命令已被 `WaitMsBeforeAsync` 转到后台；daemon 和定时任务（`IsDaemon: true`、schedule）一出现就算。返回“Still running in the background”，不标成成功，`details.agy.status` 保留真实状态。pi 的循环是串行的，镜像不返回，agy 在命令运行期间做的一切（后续工具、正文、定时触发后的检查）都只能积在队列里，直到命令结束或用户停止。提前返回只放开镜像，turn 仍把它算作在跑（占住回复、不触发卡死保护）；命令最终的输出不回填卡片，由 agy 自己汇报。
  - 进程退出时返回错误。
  - pi 中止时发送 `session/cancel`，返回 aborted。
- **后台命令**：agy 的 `run_command` 超过 `WaitMsBeforeAsync` 后会转到后台，prompt 先以 `end_turn` 返回；命令跑完后，agy 会**不经 prompt 主动汇报**，以若干 chunk 加 `usage_update` 结束（实测见 `docs/research/agy-acp-handshake.md`）。处理方式和 pi 自己的 `bash` 一致：
  - **非 daemon 命令占住回复**：prompt 返回时如果还有这类命令在跑，turn 不结束，回复保持进行中（卡片已按上条提前返回）。命令结束、agy 的汇报流进同一条回复。agy 常在命令结束后自己继续多步工作，步与步之间可能静默生成好几分钟，所以不按静默判断结束：agy 每次模型调用都以 `usage_update` 收尾，紧接着发出这次调用的工具调用（handshake §9）；`usage_update` 之后 2 秒内什么都没来、也没有在跑的工具，才结束回复。命令结束前 agy 已收尾的步（例如重跑命令后说"正在重跑"）不算数：命令一结束就重新等 agy 对它开口。兜底：agy 静默 120 秒也结束；命令结束后 20 秒内 agy 没开口也结束；agy 可能漏发命令的终态，所以命令看起来一直在跑、但连续 30 分钟没有任何事件时，也结束回复，卡片标为仍在后台运行，不发 cancel（命令之后真结束时，agy 的汇报会照常开新回复；T3 Code 同样用 30 分钟）。期间按停止会发 `session/cancel`（agy 会终止后台命令），并立即结束回复。
  - **daemon 和定时任务不占住回复**。之后 agy 如果主动开口，而 pi 里没有进行中的回复，插件用一条 `agy-wake` 自定义消息触发一轮新回复，把 agy 的话流式显示出来，不需要等用户发下一条消息。这条消息通过 pi 的 `context` 钩子从所有模型请求里剔除（按 customType 判断，不按文字）。pi 正忙时以 follow-up 排队。
  - 用户按了停止之后，agy 再说的话不会自动开新回复，之后收到的权限请求一律拒绝，直到用户下一次发消息。
  - 在 agy 主动汇报期间新启动的 daemon，也不占住回复；收到 agy 的 `interaction_*` 提问时，回复会等用户回答，不会因为静默而结束。

### 3.3 模型和思考档位

- **来源**：`configOptions`，`model` 取它的 select 选项；`thought_level` 按模型逐个探测（实测见 handshake §2）。配置项先按 id 找，找不到再按 category 找，设置时用 agy 公布的 id；分组的选项会展开。
- **探测**：在聊天启动时发现缓存缺失、版本变化或超过 24 小时，或执行 `/agy models refresh` 时，在空临时目录启动专用进程和会话。依次用 `set_config_option` 探测各模型的 `thought_level`；只走配置 RPC，不消耗额度。用完关闭会话、进程并删除目录；该会话仍会出现在 agy 的会话列表里。
- **缓存**：`catalog.json` 含 `v: 1`、`models: [{id, name, levels, contextWindow?}]`，以及可选的 `agyVersion`、`fetchedAt`、`tier`、`authGeneration`。登录代号不匹配时丢弃旧目录，退回内置模型列表，下次建立会话再探测。
- **离线启动**：factory 同步读取 catalog 并注册 provider，**不拉起 agy**。没有有效缓存时用 8 个内置种子模型（取自 agy 1.5.21）。目录更新后重新 `registerProvider`；pi-web 的模型列表走 60 秒缓存。
- **映射到 pi**：
  - 有 thought_level 的模型：`reasoning: true`，`thinkingLevelMap` 对支持的档位使用同名值，其余档位（含 `off`）为 `null`。
  - 没有 thought_level 的模型：`reasoning: false`。
  - pi 选中某个档位后，`options.reasoning` 会给出 pi 的档位值，provider 用 `set_config_option(thought_level)` 设置；值和缓存一致时不重复发送。
  - provider 收到不支持的档位时，优先使用相同或更高的可用档，否则用最高档；未指定档位（pi 的 `off`）时用 agy 的最低档。
- **其他字段**：`input: ["text","image"]`；`contextWindow` 用观察到的 `usage_update.size`，默认 1048576；`maxTokens` 设为 65536（仅供 pi 计算用）；`cost` 取 pi 内置模型数据里同 id 的 Google / Anthropic 模型的 API 标价（随 pi 版本更新，查不到为 0），只是估算，不是订阅的实际扣费；用户在 `models.json` 的 `modelOverrides` 里填了价格时以用户的为准，按 3.12 计算费用。
- **auth**：用 `createProvider` 写原生 Provider，`auth.apiKey.resolve` 在找到 agy 可执行文件时返回 `{auth:{}, source:"Antigravity CLI (agy)"}`。不需要伪造 key，pi 的模型列表也会把它当作“已配置”。

### 3.4 图片

- 只取锚点之后那些 user 消息里的 `ImageContent`，按顺序转成 `{type:"image", mimeType, data}`。
- 前提是握手时 `promptCapabilities.image === true`，且 MIME 是 png、jpeg、webp 或 gif。不满足时换成文字占位“〔图片未发送：格式不支持〕”。
- 单张超过 10 MiB 的也换成占位。pi-web 和 pi SDK 已经限过尺寸。
- replay 里的历史图片只保留占位，不重新发送。

### 3.5 取消

- pi 的 `options.signal`（streamSimple）或镜像 execute 收到的 signal 被中止时，发送 `session/cancel` 通知。
- 然后最多等 10 秒，等 prompt 返回（通常 stopReason 是 `cancelled`，也可能是 end_turn）。期间新到的事件丢弃。
- 结束时发 `error(aborted)`。正在等待的权限请求一律回 `{outcome:"cancelled"}`。
- 10 秒内没有收尾：立即关闭并终止该进程，保留 binding，下一轮冷恢复；正常 Stop 不结束进程。

### 3.6 Steering（运行中继续发消息）

遵循 pi 的标准边界投递（与 pi-web 其他模型一致），不在 `input` 钩子里抢发，保证队列可见、按 Stop 可撤回，且不把进行中的文本流硬切两半：

1. 用户在运行中发送 `steer` 时，消息先进入 pi 的 steering 队列（纯文本、图片、模板/skill 行为完全一致）。
2. 当 pi 到达下一个 turn 边界（当前批镜像工具结束，或当前回复结束）时，pi 插入这条用户消息并再次调用 `streamSimple`：
   - 若同一个 ACP turn 仍在运行（工具边界），provider 直接把这条输入作为新的 `session/prompt` 发给 agy 原生接管；实测旧 prompt 会立刻以 `end_turn` 返回（只结束旧 RPC，计费用量累加进本轮，不结束整轮）。
   - 若上一轮 ACP turn 已经结束（无工具的纯文本回复刚结束，或工具边界期间 agy 已收尾），provider 正常开启新一轮 `session/prompt`。
3. 想要在无工具边界的长输出或内置子代理等待期间立刻介入时，按 Stop（发 `session/cancel` 并将队列消息退回输入框）后再发送即可。
4. follow-up（排队，不打断）：不做特殊处理，pi 会在这一轮结束后把它当作新输入交给 provider，provider 正常发送。

### 3.7 Slash 命令

定位：在 pi 里**使用 Antigravity 的模型**，而不是在 pi 里套一个 Antigravity 客户端。所以不往 pi 的命令面板里注册 agy 的命令，也不提供 `/agy mode`。

- pi 不认识的 `/xxx` 会原样作为文本发给 provider。所以在 agy 模型下直接输入 `/goal …`，agy 照样能收到并展开（有 e2e 测试）。和 pi 自己的命令或 prompt 模板重名的（如 `/compact`）由 pi 处理。
- agy 的 skills 和规则由 agy 自己按需加载，不需要我们转发。
- 管理命令只保留 `/agy`：

| 子命令 | 作用 |
|---|---|
| `status` | 套餐、当前模型与思考档、进程状态与版本、会话 ID、存活进程总数、抓包路径（启用时） |
| `usage` | 调用官方 `agy usage --json` 查看配额和重置时间，用本地 pi 会话记录估算用量与费用；有本机 `agy-swap` 切号历史时只读该记录，按当前账号的使用时段过滤，不读取凭据 |
| `models refresh` | 重新探测模型目录 |
| `login` | 见 3.10 |
| `new` | 放弃当前 ACP 会话，下次发送时新建 |
| `compact` | 只让 agy 压缩它自己的上下文（见 3.13） |
| `debug on\|off` | 开关抓包 |
| `restart` | 释放当前会话的 agy 进程（不影响其他对话），下次消息冷恢复 |

不带参数的 `/agy` 会弹出子命令列表（pi-web 没有参数补全）。

### 3.8 权限

**会话 `agy acp` 默认加 `--dangerously-skip-permissions`，登录不加（D3）。** 插件仅在收到 ACP 请求时才能干预，不能阻止 agy 未上报就执行的操作。

- 聊天收到普通 `session/request_permission` 时，回复 agy 给出的 `allow_once`（没有这一项时用 `allow_always`）。工具卡上不额外标注。
- 维护类会话（比如压缩摘要用的临时会话）或已按 Stop 的回合收到普通权限请求时拒绝（有 `reject_once` 则使用，否则取消）。Stop 仍发送 `session/cancel`（见 3.5）。
- 聊天收到 `interaction_*` **提问**时，不当作权限审批，而是弹出 `select` 让用户回答，10 分钟内不选就算取消。不保证真实 agy 会上报这类提问。
- **只读会话只靠一句话约束。** pi-web 的只读预设、explore / plan 子代理（见 3.1）靠 pi 的工具清单生效，而工具清单不发给 agy。当前 pi 会话里没有激活任何写类内置工具（`bash`、`powershell`、`edit`、`write`，和 pi-web 的判断相同）时，每一轮开头的 prompt 前加一行 `[pi: read-only session. …]`；同一轮里的 steer 不重复加。防重发用的 prompt 哈希不含这行。这只是建议：agy 可以不发权限请求就写工作区文件，插件没有第二道闸。pi-web 的 side chat 自带一段边界说明，会作为用户文本到达 agy，不需要额外处理。

### 3.9 进程管理

- **懒启动**：factory 和模型列表都不会启动 agy；第一次真正的请求或 `/agy` 子命令才会。
- **启动参数**：会话进程默认用 `agy acp --dangerously-skip-permissions`，再附加 `extraArgs`；工作目录为会话实际 cwd，stdio 用管道。
  - POSIX 上 `detached: true` 让 agy 拥有独立的进程组，pgid 等于它的 pid。
  - 环境变量继承当前进程，但去掉 `PI_*`（不把 pi 的会话信息泄露给 agy 运行的命令）和 `NODE_OPTIONS`（pi-web 的 proxy bootstrap 不该注入到 agy 的 node 子进程里）；代理变量保留。
  - agyPath 的查找顺序：配置项 → `PI_AGY_BIN` → PATH → `~/.local/bin/`；Windows 在每个目录先试 `agy.exe`，再试 `agy`。
- **复用**：仅复用同一 ACP 会话的健康进程。冷恢复先在新进程上 `initialize`、`session/list`，确认 id 存在后再 `session/resume`；同一 id 的并发恢复只启动一次。
- **崩溃**：进程 `exit` 时，所有 pending RPC 都 reject；正在进行的 turn 结束为 `error`，提示“agy 进程退出（code/signal），下次发送会自动重启并接回会话”；该会话保留 binding，其他会话不受影响。**不自动重发**那条 prompt，因为它可能已经产生了副作用。下一次请求时再重新拉起进程。
- **卡死保护**：一个 turn 在静默阈值内没有任何事件，且没有正在进行的工具或待处理的权限请求时，判定为卡死：发 cancel，并以 error 结束。普通回合阈值为 10 分钟；已派出或唤醒内置子代理／工作流（`invoke_subagent`、`send_message`、`run_workflow`、`swarm`）的回合放宽为 30 分钟。静默时长用单调时钟（`performance.now()`）计算：在 Linux 上主机休眠和手动调整系统时间都不算静默（agy 也在睡），pi 自己的事件循环被阻塞则照常计入；后台命令 30 分钟的上限同样如此。
- **版本变化**：agy 会自己更新。握手报告的版本和上次运行记下的不同时，在下一次对话里提示一次，提醒协议行为可能有变。
- **空闲退出**：每个会话独立计时，不看标签页租约。10 分钟无活动时，如有活动 turn、命令或配置请求则续期；只有后台工具或待答权限时，从最后一次活动起最多保护 4 小时（单调时钟）。新 prompt、命令、更新或权限活动重置预算。否则关闭会话并终止进程组，保留 binding。通过宿主可选的 liveness 注册表保护仍有工作的分支，避免无标签页时被宿主的空闲计时器提前回收；显式关闭仍立即释放所有分支和握手中的进程。
- **退出清理**（进程组信号仅适用于 POSIX）：
  - 正常路径：`session_shutdown` → 关闭该实例的所有分支和未完成的握手 → 关闭 stdin → 对进程组发 `SIGTERM`（`kill(-pgid)`）→ 2 秒后还在就 `SIGKILL`。
  - 兜底：在 `process.once("exit")` 里对所有已跟踪的进程组同步执行 `kill(-pgid, SIGKILL)`。
  - 如果 pi 被 SIGKILL：stdin 的管道会断开，实测 agy 会因此自己退出。
- **不碰别人的进程**：只向自己拉起的那个 pgid 发信号，不用 `pkill`，不扫描进程名。`~/.antigravity-hub-server` 是另一个独立的进程树，实测 agy acp 不会连接它。

### 3.10 未登录和错误提示

- **发现未登录**：`session/new`、`list` 或 `resume` 返回 `-32000`，或者 `-32603` 且错误信息以 "No browser is available" 开头。这时这一轮以 error 结束，提示：
  > Not signed in to Antigravity. Run /agy login, or sign in with `agy` in a terminal, then send again.

  聊天建立会话失败时也通过 `ctx.ui.notify(..., "error")` 提示；不自动重发。
- **`/agy login`**（pi-web Provider 页面的登录与切换账号复用同一实现）：
  1. 先取跨进程登录锁（`src/auth-lock.ts`，取不到则拒绝），再调用运行时的 `prepareSignIn()`：仅检查本 Pi Web 进程，有任务、正在打开或恢复会话时拒绝；否则置登录标志、关闭本运行时的空闲进程。在修改登录前原子更新 `auth-generation`（随机代号，不含账号信息），即使尚无运行时或切换中断，也能使磁盘旧目录失效。持锁期间不允许新开或复用 ACP。
  2. `src/auth.ts` 的 `startLogin()` 运行 `agy login --no-browser`，从输出里提取 Google 授权链接，通过通知和 `ctx.ui.input` 提示。
  3. 把用户贴回的授权码或授权后的地址（单行、无控制字符）写进它的 stdin，等进程退出，再用 `agy login --status` 验证。下次发消息时重新启动 ACP 并刷新模型目录。
  4. 等链接、等授权码、等退出都有超时；任何结束路径都终止 CLI。错误只用固定文案，不回显 CLI 输出。退出账号由 pi-web 页面负责，扩展不提供。

  Provider 页面切换时先确认、检查 CLI 能力并执行 `agy logout`，取消授权不会恢复登录。页面重新登录需明确确认才能接管指定的待授权流程，不能打断提交后的验证。跨进程锁不检查其他实例已运行的任务；共用目录的新版实例复用前核对登录代号，不一致时关闭自己的旧空闲进程、冷恢复会话，不中止忙碌任务。全程只使用官方的登录流程，不读取也不复制 token。
- **其他错误**：
  - 找不到 agy 可执行文件：提示安装方式。
  - 配额或 429（RESOURCE_EXHAUSTED、QUOTA_EXHAUSTED）：原文显示，不自动重试。agy 只在配额用尽时返回 `stopReason: refusal`（T3 Code 的结论），所以提示“配额已用完”并保留原始的 stopReason；文案避开 pi 自动重试的关键词。
  - 其他上游报错：agy 先在内部重试（429 限流、断网、上游未指明停止原因），放弃后把错误作为一次模型调用里唯一的正文 `\n⚠ <原文>\n`（单行，或 `agent executor error: …` 的多行诊断，之前可能已有思考输出）发出，再以 `end_turn` 结束（实测样本：`NOT_FOUND (code 404): Requested entity was not found.`、`Individual quota reached…`、`agent executor error: …\nOutput retries exhausted after 4 attempts`）。运行时在当前模型调用尚未产出正文之前（turn 开始、`usage_update` 或工具调用之后，思考输出不破除该状态）扣住形如这样的文字，后面再来别的输出就原样放回；turn 结束时它随结束项（`report`）交给 provider，不进回复正文（也不会被进行中的后台命令拖入等待态）：
    - Google 后端偶发的 `NOT_FOUND (code 404)`（其他 agy 客户端也报告过，多见于 gemini-4-neon）：agy 不重试，但在同一对话里续一句几乎都能恢复。所以 turn 保持打开（pi 的回复也不结束），间隔 1.5 s、3 s 向 ACP 会话发一句继续，每个 turn 最多两次。Stop 立即结束，用户插话取代这次继续。两次都失败才显示错误。
    - 错误文案是 `agy: <原文>`。原文带有 pi 或 Pi Web 会自动重试（或压缩后重试）的字样（如 503、stream、prompt is too long）时，改用固定文案、原文放回正文：agy 已经重试过，再发一遍可能重复它的操作。
    - 压缩、摘要等后台请求只判为失败，不保存那段文字。
  - 进程退出：见 3.9。
  - 未知的 JSON-RPC 错误：显示 `code` 和 `message`。

### 3.11 ACP_DEBUG 抓包

- **开启方式**：`ACP_DEBUG=1`（或者直接给一个文件路径），也可以用 `/agy debug on` 在运行时开启。
- **格式**：每帧一行 NDJSON，含 `t`、`dir`、`msg`；默认路径为 `~/.pi/agent/pi-agy-acp/logs/acp-<日期>-<pid>.ndjson`。`/agy debug on` 会通知文件路径。
- **脱敏**：新建文件权限 0600，不记录环境变量；图片 base64 换成 `<image/png 12345B sha256:…>`。抓包仍可包含对话和工具输出，分享前先检查。
- **pi 侧可见**：发送 `session/prompt` 之前，先 `await options.onPayload(params)`，所以 pi 自带的 debug-provider 等工具也能看到实际发出去的内容；每条 session/update 也会经过 `onProviderStreamEvent`。
- **核对用的辅助命令**：`cd extensions/agy && npm run acp:tail` 只打印 `out` 方向的帧，方便检查“发给 agy 的内容是否干净”。

### 3.12 用量

- 在 ACP turn 的**最后一条** pi 消息上写用量，中间那些 toolUse 消息都写 0：
  - `cost` = `calculateCost(model, 计费累计)`，计费累计取 prompt 结果里的 `inputTokens` / `cachedReadTokens` / `cachedWriteTokens` / `outputTokens`，是这一轮所有内部调用之和；`outputTokens` 已含 `thoughtTokens`；价格取模型定义（含用户的 `modelOverrides`）；
  - `billed` = 上述未缩放的整轮计费分项 `{ input, output, cacheRead, cacheWrite }`（仅当 ACP 报告了 `usage` 时写入），供 pi-web 等统计页按计费口径汇总，不受上下文缩放影响；
  - `totalTokens` = 最后一次 `usage_update.used`，即上下文占用；
  - `input` / `cacheRead` / `cacheWrite` = 把计费累计的三项按比例缩放到 `totalTokens`（保留缓存命中比例）；`output` 保持计费值。
- 原因：pi 把单条消息的 `input + cacheRead` 当成一次请求的 prompt。若写入整轮累计，长回合会超过上下文窗口，被 pi 的静默溢出检查误判并触发压缩；写进 `totalTokens` 则会污染上下文估算（Zac #80 的教训）。因此顶层分项服务于上下文估算，真实计费分项另存于 `billed`。
- 被 steer 接管的 prompt 返回的计费用量累加进本轮，和最后一个 prompt 的一起计费，并标 `carried: true` 避免跨 steer 的单轮速度（TPS）失真。以错误（含配额用尽）结束的一轮同样记下已报告的用量（取消的不记）：pi 估算上下文时跳过 error 消息，溢出检测看的是错误文案，不受影响。
- 没有 `usage_update` 的 turn（如 agy 自己的 `/compact`）不记用量：只有计费值时，pi 会把各项之和当成上下文占用。以下情况只会少算、不会多算，属于已接受的限制：agy 已结束但 pi 带着新输入另开 turn、或在后台等待期间 steer/停止时，前一个 prompt 的 usage 会被丢弃；回合中途在 pi 切换模型时，续接消息按新模型记名和计价；分档价格按整轮累计量选档（拿不到逐次调用的数）。

### 3.13 压缩

pi 的压缩只缩短 pi 自己的历史。锚点还在时 ACP 会话继续用，agy 那边的上下文一点没少，上下文占用（取自 agy 的 `usage_update`）也不会降。所以压缩分两路：

- **pi 的 `/compact` 和 pi-web 的压缩按钮**：`session_before_compact` 钩子先在 ACP 会话里发 agy 自己的 `/compact` 并等它结束，然后 pi 照常做摘要（走临时会话）。两边都压缩，代价是在 pi 原有的摘要请求之外多一次 agy 的 `/compact`。pi 的摘要留着有用：同一个会话之后切到别的模型，读的是 pi 的历史。agy 这一步失败或做不了时提示一下，pi 的压缩继续。
- **`/agy compact`**：只发 agy 的 `/compact`，pi 的历史不动，一次请求。

两路共用一段代码：

- 用下一次请求会带的上下文（`buildSessionProjection()`）和聊天相同的规则做锚点匹配，找到下一条消息会续接的那个 ACP 会话；冷启动时先 resume 并重设模型。被 pi 压缩掉的锚点不算数。当前模型不是 agy 时不做。
- 这个 ACP 会话上还有没被 pi 消费完的回复时不做（这时再发 prompt 会变成 steer，或者丢掉回复的尾部）。
- `/compact` 不是一轮聊天：不建 turn，直接发 `session/prompt` 等结果，最多 5 分钟。期间 agy 主动说的话照常开一轮回复；压缩这次调用自己的 `usage_update` 不记到任何回复上。
- 压缩期间用户又发了消息：消息照常发出并接管（agy 原生就是新 prompt 顶掉旧的），压缩报告“被新消息打断”。不让聊天排队等压缩，排队会让已取消的输入、失效的会话在等待结束后仍被使用。
- `/agy compact` 开始后不能用停止按钮取消（扩展命令拿不到宿主的取消信号），开始时会提示。
- 不解除“已停止”状态：用户按停止之后，只有下一条用户消息才恢复对收到的权限请求自动放行，压缩不算。
- 只有 `end_turn` 才算压缩成功。

`/compact` 之后上下文占用要到下一轮回复才更新。这次调用的计费不记进 pi（没有消息承载它）。不取消 pi 的压缩，是因为扩展返回取消时 pi 会把它当成一次失败报给用户。

### 3.14 pi-web 子代理

agy 按用户要求调用 pi-web 的子代理。父会话的委派卡片可以点进子会话，右上角 Agents 列表也能看到子代理。

- **由 pi-web 运行**：只认 `globalThis[Symbol.for("pi-web.subagent-bridge.v2")]`（`version: 2`）。profile、模型范围、子会话和 Agents 列表都由宿主管理。桥的可用范围与宿主的 `Agent` 工具一致（项目开着子代理、有启用的 profile、不是仅聊天、本身不是子代理；只读预设不关 `Agent`），另排除 side chat。没有 v2 桥（包括 pi TUI 和只有 v1 的旧版 pi-web）或桥说不可用时，`mcpServers` 为 `[]`。
- **MCP 中继**：插件在 `session/new`、`session/resume` 时传一个 stdio MCP server，名字是每个 pi 会话固定的 `pi_<完整 pi 会话 id 的 sha256 前 16 位>`（见下文“卡片”）；`src/pi-agent.mjs` 只负责经 Unix socket 或 Windows 命名管道中继，连接使用绑定父 pi 会话的 token；token 按 pi 会话固定（pi 进程内存里），这样每次挂载的配置完全相同。四个工具的名称、参数和语义对齐 pi-web 原生工具，差异见下：
  - `Agent`：接受 `subagent_type`、`prompt` 和 `description`（必填）、`resume`、`model`、`thinking`、`isolation`；仅当启用的 profile 中至少有一个不具备读文件工具（`read`/`bash`/`powershell`）时才暴露 `input_files`（并在描述中点名对应 profile）。新建时可附文本文件或使用 `isolation: "worktree"`；恢复时可用非空 `description` 更新标题，忽略传入的模型和思考档位，仍拒绝非空文件列表或隔离方式。
  - `get_subagent_result`（`agent_id`、`wait`、`timeout_ms`）：读结果或查状态，不用于轮询。只消费终态结果；等待超时不会停止子代理。
  - `steer_subagent`（`agent_id`、`message`）：向正在运行的子代理补充指令。
  - `abort_subagent`（`agent_id`）：停止排队或运行中的子代理，保留记录以便查看或恢复。查询、补充指令和停止都由宿主按 token 绑定的父会话校验归属。
- **agy 的差异**：MCP 调用最多 180 秒，`Agent` 只能后台运行，不提供 `run_in_background` 或 `timeout_ms`。`get_subagent_result` 在 `wait: true` 时默认等 120 秒，超过 170 秒的值截断为 170 秒。四个工具在 `tools/list` 里声明 `_meta: { "antigravity/alwaysLoad": true }`，让 agy 1.5.26+ 保持 Eager 注入（否则 agy 默认把 MCP 工具折叠为 Lazy，模型首轮看不到 `Agent` 描述里的引导）。工具描述引导优先于 agy 内置子代理使用（便于在 Pi Web 中查看子会话、跟踪进度和使用已配置的 profile/模型）。委派后不必等待、轮询或执行命令，更不要重做已委派的工作；要接手，先用 `abort_subagent` 并确认已停止。
- **固定挂载配置**：server 名是 `pi_<完整 pi 会话 id 的 sha256 前 16 位>`，token 也按 pi 会话固定（pi 进程内存里）。agy 给配置不同的同名 server 加哈希后缀、重启后哈希会变，名字一变，模型照抄历史里的旧名就会收到 agy 的 `unknown tool`；配置每次相同，名字就跨 agy 重启、挂载顺序、resume 和 `/tree` 都不变，旧会话仍可使用历史里的工具名（实测见 research 13 节）。token 只用来认会话：能读到它的只有同一系统用户的进程，它们本来就能直接操作 pi。
- **调用方校验**：agy 按工具名在整个进程里路由，不分会话。虽然会话已有进程隔离，仍保留原有的归属校验： `tools/call` 按 `_meta` 的 `conversation_id` 和 `root_conversation_id`（agy 内置子代理只有 root 是我们的）找调用方的 ACP 会话，至少找到一个、且每个的 owner 都是 token 绑定的 pi 会话时才服务，否则拒绝。
- **卡片**：只有 `Agent` 的发起和恢复会链接到子会话。agy 在 MCP 调用前发工具卡，也可能发权限请求，工具名为 `mcp_pi_<16位hex>_Agent`（旧会话历史里的 `mcp_pi_Agent`、`mcp_pi_<hex>_Agent`，以及 Lazy 模式下 `call_mcp_tool` 传入 `ServerName: "pi_<hex>"`、`ToolName: "Agent"` 也认）。插件把卡片 id 传给宿主作父工具调用，把返回的 `kind: "pi-web-subagent"` details 放进镜像结果。另外三个工具的卡片标题为 `pi agent: get result | steer | stop`，镜像结果带 `kind: "pi-web-subagent-followup"`，pi-web 据此不把它们计入本轮的工具数。
- **结果投递**：pi-web 的 wave 自动把完成通知作为 `pi-web:subagent-notification` 自定义消息投递给父会话，跨回合也会送达。空闲时用 follow-up 开新一轮，运行中用 steer。pi 把通知转成用户文本，provider 按普通消息发给 agy，不加特判。`agy-wake` 只用于显示 agy 自己的后台汇报，仍由 `context` 钩子过滤。
- **停止**：遵守 pi-web 原生规则。父会话按 Stop 不停子代理，只暂停通知投递，直到用户下一次发消息。要停子代理，用 `abort_subagent` 或点进子会话停止。
- **agy 内置子代理（`invoke_subagent`）不是 pi agent**：agy 自己决定是否使用，pi 管不到也看不到。ACP 里只有任务（`Prompt`）、`Role`、`TypeName` 及可选的 `Model` 档位（默认 `inherit`）；实际解析的模型、子代理的工具调用和输出都不经 ACP，由父代理在回复里转述（handshake §14）。卡片标成“agy subagent: <Role>”，显示 `Model` 档位和任务，结果写明过程看不到；`completed` 只表示已派出，ACP 回合会开到子代理做完，因此本回合一旦派出或唤醒内置子代理（`invoke_subagent` / `send_message` / `run_workflow` / `swarm`），卡死保护阈值从 10 分钟放宽到 30 分钟。它不走权限请求，也没有全局开关，所以不禁用；只有 `--agent` 换掉整个主代理才能去掉它，不在本设计范围内。不读 agy 私有存储去补齐它的输出。
- **限制**：工具列表在 agy 启动 relay 时读一次；同一 pi 会话的 relay 在 agy 进程里一直复用，profile 或模型的改动要等 agy 重启（或新的 pi 会话）才生效。

## 4. 发给 agy 的内容（干净性约定）

1. **会出现在 `session/prompt` 里的内容**：
   - 用户这一轮的文字和图片；
   - pi-web 子代理的完成通知（3.14）；
   - 中途其他模型回答的简短说明（3.1 第 3 步）；
   - 必要时的 replay 转录（3.1，有明确标签）；
   - 只读会话的一行说明（3.8）；
   - slash 命令的原文；压缩时由插件代发的 `/compact`（3.13）。

   除此以外没有别的。
2. **`session/new` / `session/resume` / `session/fork` 的参数**：`{cwd, mcpServers}`（`resume`/`fork` 另带 `sessionId`），不带 `_meta`。pi-web 允许委派的聊天会话有一个 MCP server `pi_<hash>`，只提供子代理工具（3.14）；其余会话（含 side chat）是 `[]`。
3. **不会发送的**：pi 的 system prompt、工具清单、skills、AGENTS.md、时间戳、pi 内部 id。子代理 MCP 工具会提供工具描述（含可用 profile 和模型）和子代理 id（3.14）。
4. **`initialize` 的参数**：`clientInfo` 如实写 `{name: "pi-agy-acp", version: VERSION}`；`fs.readTextFile`、`fs.writeTextFile` 和 `terminal` 都声明为 false，agy 用它自己的工具。
5. 以上全部可以通过 ACP_DEBUG 的 `out` 帧逐条核对。

## 5. 配置

用 `~/.pi/agent/pi-agy-acp/config.json`，可选，全部有默认值：

```jsonc
{ "agyPath": null, "extraArgs": [] }
```

replay 上限（6 万字符）、空闲退出（10 分钟，后台静默保护 4 小时）、卡死保护（普通回合 10 分钟，含内置子代理委派的回合 30 分钟）、取消等待（10 秒）都是代码里的常量，没人需要调就不做成配置。turn 引擎的几个等待时长放在 Runtime 的 `timing` 上，只是为了让测试把它们调短。

`extraArgs` 留给 `--disable-telemetry`、`--sandbox`、`--process-per-session` 这类参数，默认为空。

## 6. 测试覆盖

**假 agent**（`test/fake-agent.ts`）：Node 的 NDJSON 进程，按 `SCRIPT:<name>` 选择场景：

- initialize 返回 agy 1.5.14 形状的 capabilities；
- new / list / resume / close / set_config_option，并且实现“resume 后配置重置”；
- 脚本化的 thought、text、tool_call、tool_call_update（包括 diff 和 execute 输出）、plan；
- 反向发起 request_permission；
- cancel 后把工具标成 failed，并回 `cancelled`；
- 第二个 prompt 取代第一个（steer）；
- 未登录时返回 -32000；
- 指定时刻退出（模拟崩溃）；
- 拉起一个孙子进程（用来测进程组清理）；
- 把收到的所有帧写到日志里，供断言使用。

| 层 | 覆盖 |
|---|---|
| 单元 | JSON-RPC 分帧和双向请求；ACP 事件 → pi 事件，包括 index 配对和唯一的终止事件；diff 生成；锚点匹配；replay 截断；权限选项映射 |
| 集成（provider + 假 agent） | 文本和思考流；tool → toolUse → 镜像 resolve → 续接；静默 25 ms、总计最多 150 ms 的并行合批；权限的允许、拒绝、超时、无 UI；取消；steer 不重发；进程重启后 resume 并重新设置配置；list 里没有该会话时 replay；未登录提示；崩溃不自动重发；进程组清理后不留孙子进程 |
| pi SDK 端到端 | 用 `createAgentSessionServices` 在进程内跑真实的 agent loop：验证镜像工具对模型隐藏但可以执行、toolResult 续接、头部分叉走原生 `session/fork` 与各类回退新建+replay、压缩后保留 ACP 会话、responseId 能保存到下一轮 |
| 子代理（`test/subagents.test.ts`） | 假 agy 按真实顺序走 MCP：tool_call、权限、tools/call；假 v2 桥验证四个工具的参数、父会话归属和卡片链接；不允许委派或只有 v1 桥时不挂 MCP |
| 宿主行为（`test/host.test.ts`） | pi-web 的做法照搬到 SDK 上：子代理共用父会话的 ModelRuntime、完成通知在父会话空闲和运行中各只发一次、自动命名的临时 Agent、只读工具集、压缩钩子、`/agy compact` |
| 实录回放（`test/fixtures/`） | 真实 agy 抓包里的一段（后台命令结束后 agy 自己读、写、跑命令）由假 agent 按原顺序重放，停顿按比例缩短 |
| 真机冒烟（手动，`cd extensions/agy && npm run smoke`） | 真实的 agy，`gemini-4-carbon` + `low`：一次带工具的对话；重启后 resume；图片；`/agy compact` 后上下文下降；取消；steer |
| pi-web 目测 | 在隔离的 pi-web 实例里截图核对：命令卡、diff、思考折叠 |

## 7. pi-web 集成

- 镜像工具用 pi-web 的命令、文件和计划卡片渲染；`<来源>_tool` 用参数里的 `title` 和 `kind` 展示。`lib/turn-activity.ts` 把工具参数传给 `toolPresentation`，把成功的搜索归为探索、抓取归为调研。
- `lib/side-chat.ts` 的 `sideChatToolGuard` 允许 `agy_read` 和 `kind` 为 `read`、`search`、`fetch` 的 `agy_tool` 镜像调用。不按显示标题放行，也不会约束 agy 已执行的操作。
- `agy-wake` 没有专用分组规则；宿主按通用规则推断扩展唤醒产生的分组（`lib/message-display.ts`）。模型目录没有 SSE 推送，picker 走缓存；扩展的 `setStatus` 不在 composer 渲染。

## 8. 不支持的能力与平台限制

- 不把 pi 的其他工具或 MCP 暴露给 agy（反向桥只开放子代理工具，3.14）。
- 不导入 agy 的原生会话、不提供多个 `--agent` 的管理；pi TUI 使用默认工具渲染。
- Windows 已支持 `agy.exe` 发现和子代理 MCP 命名管道。退出时仍会关闭 stdin，但进程组信号依赖 POSIX；Windows 没有等价的进程树清理保证。

## 9. 主要风险

- **请求归属**依赖 `options.signal` 与 `ctx.signal` 是同一个对象（3.1）。pi 改为传包装信号时，聊天会被误判为维护请求。升级 pi 时跑扩展测试；宿主若改动共享 ModelRuntime 的方式，对照 `test/host.test.ts`。
- **镜像续接**依赖隐藏声明的工具仍能执行，且 `responseId` 能跨轮保存；由 SDK 端到端测试覆盖。
- **agy 协议变化**：agy 会自行更新，握手版本变化时提示一次（3.9）；升级后可重新跑真机冒烟。
- **维护请求**的质量取决于 agy 临时会话；**并发聊天**各付一次进程启动和内存成本。空闲回收不会删除 binding。
