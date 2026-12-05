# 生图

Pi Web 支持从输入栏「+ → 生成图片」直接生成，也支持让模型调用 `generate_image`。结果写到当前工作目录的 `.pi/generated-images/`；结果卡可改图、引用或下载，改图另存新文件。

## 开关、连接和配置

- 在「设置 → 生图」设置全局默认或当前项目覆盖项；「本项目」设置页也有开关。覆盖项按项目根目录存入 `~/.pi/agent/images/settings.json` 的 `projects`，由 `lib/project-feature-switch.ts` 与子代理、生图、定时任务三项功能共用。关闭项目生图会隐藏输入栏入口，阻止工具注册，并在执行层拒绝工具调用和直接生成。切换后，已有会话须 `/reload` 才会更新模型的工具集；输入栏入口在关闭设置后更新。
- 全局或当前项目任一开启，设置页就列出内置和自定义连接。未登录的连接仍可见，但不能启用，也不能选作默认连接。首次开启全局或为项目开启生图时，若没有已启用的连接，会自动启用已登录的内置连接。弹窗只列当前项目允许使用、已启用且有凭证的连接；各连接独立开关，例如关闭 Grok Imagine 不会关闭 Relay Grok。
- 默认关闭。仅在 `images/settings.json` 尚不存在时才回退到旧的 `~/.pi/agent/images.json`：视为已开启，非内置标识的连接在首次保存时迁入 `custom`。一旦有新设置文件，就不再读取旧文件。首次写项目覆盖也会先保留旧配置的有效状态。
- 内置模型和能力由代码定义；设置文件保存全局 `enabled`、`default`、各 `connections.<id>.enabled`、可选的 `connections.<id>.label`，以及带 `enabled` 的 `custom` 条目和项目覆盖。内置连接也可改名；结果卡简称使用连接的 `label`。
- 认证复用 Pi 的 `getProviderAuth()`；生图代码不直接读 `auth.json`、刷新 OAuth 或保存另一份密钥。

Pi Web 保留 `generate_image` 这个工具名。无论生图是否开启，`reservePiWebImageTool()` 都会移除包扩展的同名工具（包括 `pi-antigravity` 的），但保留其服务商与其他工具。子代理不注册 `generate_image`；旁聊的只读守卫拒绝执行这个工具。普通会话中，「仅聊天」预设没有模型工具，但仍可从输入栏直接生成。

## 内置和自定义连接

| 连接 | 服务商 | 模型 |
|---|---|---|
| ChatGPT Flare | `openai-codex` | `gpt-image-2.6-flare` |
| ChatGPT Sunburst | `openai-codex` | `gpt-image-2.6-sunburst` |
| Grok Imagine | `xai` | `grok-imagine-image-2.0` |
| Banana 2 | `antigravity` | `gemini-3.1-flash-image` |

比例统一为 `auto / 1:1 / 16:9 / 9:16 / 4:3 / 3:4 / 3:2 / 2:3`。卡片显示实际像素，接近标准比例时才显示该比例标签，不把请求值当结果。各上游请求不同：

- **ChatGPT** 发送 `auto` 或像素尺寸：`1024x1024`、`1536x864`、`864x1536`、`1024x768`、`768x1024`、`1536x1024`、`1024x1536`（按上面的比例顺序）。
- **xAI** 发送所选 `resolution`、`quality` 和 `aspect_ratio`；`aspect_ratio: "auto"` 只发送给文生图，改图时省略这个自动值。内置连接的质量可选 `low`、`medium`，默认 `medium`。改图单张用 `image`，多张用 `images`。
- **Banana 2** 发送 `aspectRatio`（`auto` 时省略），分辨率映射为 `1K` 或 `2K`。

在「生图」页添加自定义连接，选择 `models.json` 中已有的服务商，再用预设填入模型或手填。密钥和 `baseUrl` 仍在「模型」页管理。普通自定义服务商按模型名选择请求格式：`grok-imagine*` 用 xAI，`gemini-*` 用 Gemini（`{baseUrl}/models/{model}:streamGenerateContent?alt=sse`，`x-goog-api-key`，`baseUrl` 填到 `v1beta`，请求体不包 Antigravity 的项目外壳），其余用 OpenAI Images。

## 使用和选路

- **输入栏直出**：在 `+` 附件菜单选「生成图片」，填写提示词并选择连接声明的比例、分辨率或质量；不用调用聊天模型。生成中可取消（`abort_image_generation`）。弹窗明确选定的连接必须支持所填参数，不换连接重试。
- **改图**：可粘贴、拖入或选择参考图；输入栏已有附件也可带入，生成成功后移除已用附件。改图弹窗只列声明 `editing` 的连接。最多五张参考图，按发送顺序编号，可拖拽或用 `Alt+←/→` 调序。结果卡只在原连接仍可用且支持改图时提供「改图」，并固定结果为第 1 张，其余图可重排；「引用」把图片加到输入栏。直接生成时新附的参考图先写入 `.pi/generated-images/` 再发送。
- **模型工具**：参数为 `prompt`、`reference_images`、`connection`、`size`；分辨率和质量沿用连接默认值。`reference_images` 必填：`[]` 明确表示文生图，否则按顺序填 1–5 个工作目录内的路径或 `attachment:N`。后者从本分支的第一张用户附件开始编号，不会随新图加入而移动。工具结果和直接生成的会话消息附带长边至多 512 像素、至多 64 KiB 的预览供模型查看；不支持图片的模型不接收它，界面也不重复渲染。

模型工具的 `connection` 必填，通常传 `"default"`；只有用户点名时才传连接标识，作为优先项而非硬限制。执行时即时读取设置，顺序为指定的优先项、默认连接、其余内置和自定义连接。缺凭证、不支持改图，或上游凭证失效、配额不足、限流时尝试下一条；普通错误、超时或取消不回退。自动选路用当前连接自己的默认值替代它未声明的参数，不因比例、分辨率或质量换路；所有已启用连接均未声明的值才报错。
