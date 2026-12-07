# Routines（定时任务）

Pi Web 按计划向 agent 发送 prompt，结果保存在会话里。`new_session` 每次在指定 cwd 新建会话，可用独立 Git worktree；`same_session` 继续已有会话，或在首次运行时创建并绑定。前者适合靠记忆衔接的重复任务，后者适合需要完整会话细节的跟进。不支持云端执行、外部事件触发、自然语言调度、模板或任务专属 Inbox。

## 工具开关

- 设置 › 常规 › 对话的“Agent 定时任务工具”只控制 `create_routine`、`routines`、`ask_user`。关闭不隐藏侧栏入口，也不停调度；任务由自身的启用状态决定是否按计划运行。
- 全局默认关，保存在 `routines.json`：开写 `toolsEnabled: true`，关写 `toolsDisabled: true`（兼容只读后者的旧版）。都没有时，已有任务的旧文件算开，其余算关；每次实际写入都会固定写入前的默认值，首个任务或删光任务不会改变它。
- 项目开关可双向覆盖全局，按侧栏项目根存在 `projects`，worktree 共用。匹配全局时删除覆盖。关闭的项目不注册工具；已有会话应 Reload，执行入口也会再次检查，拒绝旧声明发来的调用。重新开启后，关掉期间已移除工具的会话也要 Reload。
- 旧 `featureDisabled: true` 迁移为关闭工具，同时暂停启用的非手动任务，避免旧总开关下没有运行的任务突然开跑。迁移随下次写入落盘。

## 存储契约

`lib/routines.ts` 管理 `~/.pi/agent/pi-web/routines.json`。所有进程的读改写共用 `proper-lockfile`（stale 30 秒），提交前检查锁，再原子写；内容没变不重写，损坏文件拒绝覆盖。持锁进程挂起超出 stale 期限可能丢失认领保护。

```ts
interface RoutinesFile {
  version: 1;
  toolsDisabled?: true;
  toolsEnabled?: true;
  featureDisabled?: true; // 旧总开关，读取时迁移
  projects?: Record<string, boolean>;
  routines: Routine[];
}

interface RoutineChatSetup {
  cwd: string;
  toolNames?: string[];
  model?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
  worktree?: boolean; // 只对 new_session 生效
}

type RoutineTarget =
  | ({ kind: "new_session" } & RoutineChatSetup)
  | ({ kind: "same_session"; sessionId?: string } & RoutineChatSetup);

type RoutineSchedule =
  | { kind: "manual" }
  | { kind: "once"; at: string }
  | { kind: "cron"; exprs: string[];
      repeat?: { every: number; unit: "minute" | "hour" | "day" | "week" | "month"; anchor: string };
      endsAt?: string };

interface Routine {
  id: string; // UUID
  name: string; // ≤80 字
  prompt: string; // 原样发送，可用 /skill 或 /prompt 模板
  enabled: boolean;
  schedule: RoutineSchedule;
  target: RoutineTarget;
  timeoutMinutes: number; // 默认 30，整数 1–720
  createdAt: string;
  updatedAt: string;
  lastScheduledFor: string; // 最新已认领场次（含跳过），由调度器维护
  runs: RoutineRun[]; // 新的在前，最多 50 条；裁剪保留运行中的记录
  memory?: string; // 不属于 RoutineInput，独立读写
}

interface RoutineRun {
  runId: string; // <routineId>:<scheduledFor ISO>；手动为 <routineId>:manual:<uuid>
  trigger: "schedule" | "catch_up" | "manual";
  scheduledFor: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "succeeded" | "failed" | "aborted" | "timed_out" | "skipped";
  skipReason?: "previous_running" | "concurrency_limit" | "target_busy";
  pid?: number; // running 所属进程；进程不在时读作 failed（Interrupted）
  sessionId?: string;
  branch?: string; // 隔离运行保存改动的分支
  error?: string;
  progress?: string;
}
```

- `toolNames` 缺省跟随 `defaultTools`；`[]` 是 Chat only。只有完全匹配列表才算预设，自定义列表原样保存，避免为无人值守任务意外打开 Bash/写工具。未指定 `model` / `thinkingLevel` 则使用当前设置；`same_session` 的启动配置只在首次创建会话时用。
- 不存时区字段；服务器本地时区解析 cron 和墙上时间，`GET /api/routines` 把时区传给界面用于预览和显示。`endsAt` 是包含当天的 `YYYY-MM-DD`；`once.at` 是 `YYYY-MM-DDTHH:mm`，夏令时跳过的时间在跳过后立即运行。

## 计划与调度

### 表单与 cron

- `lib/routine-schedule.ts` 前后端共用：手动、一次、每小时、每天、工作日、每周、每月、自定义和 Cron。周/月支持多选，月末用 `L`。天/周/月可有多个时间，按分钟归组为 1–8 条五段 cron；任一表达式匹配即可触发。Cron 模式一行一条。
- cron 步长每周期重算；只有整除 60 的分钟步长、整除 24 的小时步长可直接用 `*/N`。其余用 `repeat` 从 `anchor` 保留第 0、N、2N… 个周期；周从周一算，月按日历月，没选中日期的月份仍计数。步长最多 999。分钟级 `repeat` 只接受 `* * * * *`，按 anchor 直接计算，不逐分钟扫描。
- 分钟/小时 anchor 取服务器当地当天零点（小时再加所选分钟），不是向前找上一个匹配。天/周/月取创建后的首个触发点。编辑保留原 anchor，换单位时清除；已有相位的分钟/小时节奏即使能整除，也不改写成 `*/N`。
- 切入 Cron 时预填已编译的表达式；表单自定义的“每 N”不在表达式里，会丢失。切回时只反解表单能表示的形状。API 写入且表单无法表达的 cron 在 Cron 模式下保留原 `repeat`。

### 认领与补跑

- 生产默认开启，`next dev` 默认关闭；`PI_WEB_SCHEDULER=1` / `0` 可覆盖。只在机器唤醒、Pi Web 运行时触发。立即运行由请求进程执行，不受调度开关影响。
- dev 与 stable 共用数据目录。调度器每 30 秒 tick（启动立即 tick），只有持 `~/.pi/agent/pi-web/routines-scheduler.lock` 的进程认领；其他进程重试，死进程锁约 10 秒后过期。丢锁暂停调度。热更新不会替换进程级闭包，修改调度/存储后重启 dev；立即运行用新代码。
- `claimDueRuns` 按任务隔离计划异常并记录日志。认领在存储锁内推进 `lastScheduledFor` 并写 run，再启动；同一场次不重复认领。用 `croner` 计算时点及 DST。停机/休眠后只补最近 7 天内最新的一场；迟到超 2 分钟标为 `catch_up`。指令应自带时间护栏。
- 同一任务有运行则跳过（`previous_running`）；全局已达两个非手动 run 则跳过（`concurrency_limit`），都不排队。立即运行不占该上限，但同任务正在运行时返回 409。
- 最小间隔：新会话 15 分钟、同一对话 5 分钟（`minIntervalMs()`）。创建、恢复和改计划从当前时间开始，暂停期间不补跑。一次性计划认领后即暂停（运行或跳过都算），也遵循 7 天补跑规则；过期计划可在暂停状态保留，重新启用前必须改到未来。

## 运行

`lib/routine-runner.ts` 的 `openRunChat()` 先确定会话，`executeRoutineRun()` 写回会话 ID、结算状态及分支等记录。启动失败（包括应用升级或 cwd 不存在）记 `failed`。

### 新建与继续

- 新会话用 `startRpcSession()`，沿用新聊天的项目信任门控。显式模型/思考级别传 `persistStartupPreferences: false`，防止无人值守运行覆盖用户默认。新会话名为“任务名 · 本地日期时间”；首次创建绑定会话只用任务名。直接调 `session.inner.setSessionName()`，不走 RPC，避免在 `session_start` 对话框上先于 prompt 超时阻塞。
- `same_session` 首次新建后 `bindSession()` 回写 ID 并更新 `updatedAt`。之后沿用该会话的模型、思考和工具；fork 不换绑定。保存时没带 ID，在存储锁内保留当前绑定（包括表单加载后才创建的会话）；明确另选会话会替换，改回新会话模式会移除。
- 继续的会话若运行中或有文件变更预留，每 5 秒等空闲，不用 steer/follow-up 插队。等到下一场次仍忙则 `skipped/target_busy`；手动或没有下一场次时用任务超时作为等待上限。等待期间仍计为运行并占用相应名额。目标文件已删除则失败、自动暂停并说明原因。
- Git 独立 worktree（仅新会话，默认关）复用 `lib/subagent-worktree.ts`：从当前 HEAD 在临时目录 detached 检出，不带未提交改动；非 Git 项目失败。与子代理不同，routine 从临时 cwd **加载配置和信任**，不借用父目录，因此原项目未跟踪的 `.pi/settings.json` 和信任决定不会随检出带入。
- 无改动和新提交则移除检出；有未提交改动则提交（`routine: <名称>`）。用 `routine/<ID 前 8 位>-<YYYYMMDD-HHmm>` 分支保留所有新增提交（重名加后缀），再移除检出；实际分支写入 run。改动未保存在分支且检出仍在时，记失败并给出路径；已保住分支的清理错误仍记在 run 上。检出删除后该会话可回看，继续改动应在项目中检出分支。

### 投递和结算

- 顺序：继续会话超过 150K token 先尝试压缩（提示不要罗列过去运行；失败仍可继续），其余交给 pi 自动压缩 → 注入记忆 → 写 `pi-web:routine-run` → 发送原 prompt。标记必须紧跟在本次用户消息之前，见下文“会话来源”。
- 超时从投递准备前开始，涵盖压缩、记忆、prompt admission 和卡在对话框的命令。到期发送 abort，最多再等 30 秒，不等会话无限收尾或继续占并发名额。Stop 中断准备后不得再投递。pi 内置工具没有权限对话框；扩展的 `ctx.ui.select/confirm/input/editor` 可以挂起，打开会话应答即可，否则到期中止。
- 收到 `prompt_done` / `agent_settled` 且会话真正闲置才完成（重试、压缩、排队可能越过第一个终止事件）。中止记 `aborted`；`prompt_error` 或本次最后一条 assistant 的 `stopReason: "error"` 记 `failed`；到期记 `timed_out`，其余成功。只读取本次 prompt 后的 assistant 事件，不误取上次回复。

## 记忆与进度

仅作用于任务，不加工具、不改系统提示。`lib/routine-memory.ts` 构造上下文；`beforePrompt()` 在准备投递时重读定义，避免目标会话等候期间的编辑丢失。

| 层 | 保存位置 | 写入方式 |
|---|---|---|
| 做法 | `prompt` | 用户或 `routines` 整段替换 |
| 长期规则、事实和坑 | `Routine.memory`，≤30 行，每行 ≤200 字 | `routines` 整段替换，或任务概览独立编辑 |
| 本次完整进度（不是增量） | `RoutineRun.progress`，单行 ≤300 字 | runner 从本次 assistant 回复的最后一个 `routine-progress` 块提取，超长截断；没有块不写 |

- 在运行标记之前发隐藏的 `pi-web:routine-memory`（`display: false`, `sendCustomMessage(..., { triggerTurn: false })`）：来源、记忆、已结束运行（时间/状态/跳过原因/错误/进度）和格式说明。新会话最多 20 条，同一个对话最多 3 条，合计不超 3000 字。不能用 `deliverAs: "nextTurn"`（会排到 user 之后），也不拼进指令（会破坏 slash 命令参数）。
- 有 `routines` 且非只读时，说明如何带任务 ID 更新长期记忆；否则指向任务页，不扩大权限。工具的空字符串算没给，清空只在任务页。记忆不随 `RoutineInput` 的 PATCH 替换；通过单独的 PUT 保存，内容不变不重写。
- 历史时间旁显示进度；概览在指令下展示和编辑记忆。不提供旧条目检索、自动合并、共享、版本历史或独立记忆开关。

## 对话工具

`lib/routine-tool-extension.ts` 挂在普通会话的宿主扩展列表，Chat only、子代理没有。启用时直接声明三个 `model-only` 工具，不通过 Codemode，不打开 `tool_search`。既有会话记录的 `tool_search` 和已声明工具按 SDK 规则恢复，不尝试自动清理。描述静态，不把当前时间写进提示缓存；校验错误附服务器时间供模型修正。

### `create_routine`

- 工具描述要求先明确会改变结果的选择（需要时用 `ask_user`），用计划中的方法试跑并结束本轮让用户看结果，得到同意再创建，把来源、工具、筛选、输出、去重和受阻处理写进指令。纯提醒可跳过试跑；这是指引，不是执行拦截。后续用 `routines` 修改，不建第二个。
- 参数：`name`、`instructions`、`run_in`（`new_chat` / `this_chat`），以及一条 `cron` 或一次性 `at`。复杂计划在任务页编辑。cwd 固定为当前会话；新会话复制当前模型、思考和持久化工具选择（缺省仍跟随 `defaultTools`）。绑定本会话 ID 时不要求文件已落盘。
- 使用与表单相同的服务端校验（`parseRoutineInput`）。经 `ctx.ui.confirm` 传 `piWebCard`，RPC 透传为 `card`：在工具调用下方内联展示待确认卡（名称、计划、服务器时区、下一次运行、运行方式、可展开的指令和调度状态）；其他客户端用 Markdown 兜底。Esc、拒绝、中止或 15 分钟无人回答都不创建；批准后重新检查开关和时间，过期的一次性任务不创建。
- 通过后返回任务名和下次运行；调度关闭时提示只能立即运行。批准卡消失，调用归入过程组；只在成功时由 `details.created/routineId` 生成 `TurnArtifactChip`，可打开任务。失败/拒绝提供服务器当前时间。

### `routines`

- 仅能看或改当前项目的任务（`resolveProject()`，worktree 共用项目）。不带改动字段即只读查看：每项列 ID、名称、启停、计划、下次与上次运行、目标；指定 ID 再给完整指令、记忆和最近 10 次记录（计划/实际开始时间、状态、跳过原因、错误、进度、会话 ID）。空字符串视为未给。
- 带 ID 及改动字段：只改名称、指令、记忆、计划、启停。`cron`/`at` 替换整个计划（包括原多时间、重复相位和截止日期）。校验同表单，定义改动在存储锁内合并最新值。删除及修改目标、模型、工具只在任务页；不确认的修改立即生效并列出变化，成功生成可点的更新标签（旧 `update_routine` 记录也能显示）。
- 只读工具预设不许修改。非只读会话可能被所读内容提示注入、进而改写任务；不要把“无需确认”视为授权边界。

### `ask_user`

- 参数：`question`、2–6 个单行短 `options`、`multi_select`；背景放调用前的回答，不另设字段。选项禁止以 `!` 或 `/` 开头，防止点卡片走普通发送时执行 shell/slash。长度在 `parseAskUserParams` 校验。
- 不用阻塞对话框：立即返回 `terminate: true`；应单独调用，SDK 要求同批工具都请求 terminate 才结束本轮。用户可普通打字，也可发送选项文本（每行一个）。因此无人值守、关页面和空闲回收都不会卡在此工具上。
- `QuestionCard` 作为回答的一部分，不进过程组。只有最新未回答、会话空闲且未编辑历史时可操作；单选即发送，多选提交。回答成功后突出所选项（逐行匹配）；普通文本回答使选项变灰。只在调用成功、问题后的第一条用户消息为纯文本且恰好是卡片发送的选项时隐藏气泡（`findAskUserAnswers().cardAnswerIndexes`）；失败与手输回答照常显示，模型收到的仍是普通用户消息。

## 通知

`lib/routine-notify.ts` 复用 Web Push 与订阅者语言，按 `routine-runner` 的最终状态统一发送（运行标记激活期间 `rpc-manager` 跳过通用完成推送），手动中止不发。继续同一对话（`same_session`）的成功与失败沿用 `pi-session-complete:<会话>`，与后台标签页的页内通知共享 10 秒去重；新建会话（`new_session`）与任务级提醒统一按 `pi-routine:<id>` 合并为单槽位。成功、跳过与补跑用 1 小时 TTL，失败、超时与自动暂停用 24 小时 TTL；所有推送均按 `tag` 的 SHA-256 前 32 字符发送 Web Push `Topic` 头。

| 事件 | 时机与去向 |
|---|---|
| 成功 | 写完记录后；打开会话，新会话用 `pi-routine:<id>`、同对话用 `pi-session-complete:<会话>` |
| 失败、超时 | 写完记录后；有会话打开会话，否则到任务概览 |
| 跳过 | 认领判定或同对话等待超时后；到任务概览 |
| 自动暂停 | 绑定会话已删、运行失败时；到任务概览 |
| 补跑 | 调度器开始补跑时；到任务概览 |

## API

| 方法 | 路径 | 契约 |
|---|---|---|
| GET | `/api/routines` | 定义和 `runs`、`nextRunAt`、`schedulerEnabled`、服务器 `timeZone` |
| POST | `/api/routines` | 校验计划、间隔及 cwd 或选中的会话存在 |
| PATCH | `/api/routines/[id]` | 替换 `RoutineInput`，启停从列表/概览发回原定义；只校验新选的会话。已失效的目标仍可改名、暂停；创建后 cwd 不可变 |
| DELETE | `/api/routines/[id]` | 删除定义和记忆，保留会话；仅归档该任务的 `routineRunOnly` 会话 |
| PUT | `/api/routines/[id]/memory` | `parseRoutineMemory` 校验并替换记忆，空字符串清空 |
| POST | `/api/routines/[id]/run` | 立即运行（202），已有 run 运行中返回 409 |
| GET | `/api/routines/settings[?cwd=]` | 全局工具开关；带 cwd 时也返回项目状态 |
| PUT | `/api/routines/settings` | `{ enabled }` 设置全局，或 `{ cwd, projectEnabled }` 设置项目工具开关 |

## 工作区与来源标记

### 任务页

- Routines 与聊天平级，不是设置项。侧栏新建会话下方的导航行可切换，工作区顶栏返回箭头可回到聊天；选会话或切换/新建聊天标签也返回。`?routines` / `?routines=<id>` 支持刷新、直达和通知；切回聊天恢复 `?session=`。任务标签与运行标记通过 `pi-web:open-routine` 打开任务。Routines 打开时侧栏只高亮其入口，任务页用工作区顶栏面包屑替代聊天标签和工具。
- `RoutinesView` 覆盖聊天但不卸载聊天，后者 `inert` 且流不中断。首次打开后任务页也保持挂载，切换工作区保留草稿，只在显示时每 5 秒轮询。干净表单跟随服务器，脏表单不被覆盖；放弃编辑或打开其他任务会先确认。
- 列表卡片汇总计划、下次运行、上次结果和启停，提示调度关闭；新建直接进表单。已有任务先进概览，可编辑、确认删除和立即运行（不在列表重复这些动作）。概览显示状态/计划/运行设置、指令、独立记忆和历史；有会话的历史行可跳过去，有分支则显示分支。复用聊天样式和常规控件；窄屏改为单栏并保留可读的标题、状态与历史备注。
- 表单依次编辑名称、指令、运行方式、计划、超时。项目选择复用新聊天的 cwd 校验，创建后只读；模型与思考显示具体值，新任务预填并保存，旧任务缺省不补写。同会话绑定后隐藏启动配置。对话选择按 `sameCwd()` 匹配 cwd（兼容 Windows），取最近 50 个非子代理、非 `routineRunOnly` 会话，保留当前绑定；换项目清空选择，已绑定不显示“首次运行时新建”。独立 worktree 只在 Git 项目的新会话模式出现。
- 计划预览按服务器时区显示未来三次或校验错误；相关参数变更时更新，不随名称/指令重算。使用本地化的 12 小时时间菜单，截止日期手输 `YYYY-MM-DD`。客户端最小间隔检查用本地时区以控制计算量，提交以服务端为准。

### 会话来源

- 两种运行目标都在 prompt 前写 `pi-web:routine-run`（`routineId`、`runId`、`mode`、`name`）。若未产生用户消息，结束时写 `pi-web:routine-run-end` 作废，不能给用户之后发的话误标。`buildSessionContext` 给紧邻的用户消息副本附 `routineRun`，分页开头向前找标记；中间先有其他消息则不认。SSE 无自定义 entry 事件，wrapper 给紧邻 `message_start/end` 的用户事件做同样标记；若 `prompt_done`/`prompt_error` 先到，则清除待标记状态。
- 模型仍收到普通 user 消息；界面用 `TranscriptMarker` 显示任务名和时间，不显示普通气泡及编辑/Fork/复制操作。点标题打开任务，展开看当时实际指令（不是当前定义），搜索命中也展开。名称优先当前定义，其次运行标记，最后通用名称。
- 列表扫描和运行时共用 `foldRoutineMarks`，得出 `SessionInfo.routineId` 作为行尾时钟。`routineProjects` 随 `/api/agent/running` 返回：启用且有下次运行的任务在项目行显示时钟和名称，无计数，不进入“其他项目”或置顶汇总。
- 新会话运行且从未收到非 routine 用户消息时标 `routineRunOnly`：不参与普通侧栏项目列表、最近/默认项目选择或绑定对话下拉，可从历史、通知和任务标签进入。用户回复后成为普通会话；fork 和同会话目标照常列出。删任务只归档其 `routineRunOnly` 会话，不删 transcript。

开发时用临时 cwd 测试；即使 dev 不调度，立即运行也会在真实 `~/.pi/agent` 留下数据。
