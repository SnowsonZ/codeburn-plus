# Gemini App 的 token 消耗数据

核对于 2026-12-10，范围是 Gemini 网页、手机及 macOS App 的聊天用量。

**Gemini App 能读到账户的算力额度百分比和重置时间。就每轮输入、输出、思考、缓存和工具调用的真实 token 数，目前没有找到公开的查询或导出入口。** Google 将 App 额度定义为按算力计量，模型、提示词复杂度、使用的功能和对话长度都会影响消耗，公开文档未给出与 token 的换算关系。[Gemini Apps 用量说明](https://support.google.com/gemini/answer/16275805?gl=US&hl=en) · [Google 计量变更公告](https://blog.google/products-and-platforms/products/google-one/google-ai-subscriptions/)

## 读取 Gemini App 额度

- **手动查看。** 网页左下角「设置 → 用量限额」，也可直接打开 [Gemini 用量页](https://gemini.google.com/usage)。手机 App 走「菜单 → 设置 → 用量限制」。本机已登录的网页实测显示「当前用量」「每周限额」，两项各有已用百分比和重置提示。工作或学校账号也有官方入口，具体窗口和功能上限随许可证而异。[个人账号帮助](https://support.google.com/gemini/answer/16275805?gl=US&hl=en) · [工作或学校账号帮助](https://support.google.com/gemini/answer/14620100?hl=en) · [Workspace 额度说明](https://knowledge.workspace.google.com/admin/generative-ai/workspace-with-gemini/about-ai-usage-limits)
- **macOS 现成工具。** CodexBar 可在「Settings → Providers → Gemini → Usage source」选择「Gemini app」，也可以用 `codexbar usage --provider gemini --source web --json` 读取。该命令来自项目当前文档，本次实测的是 Gemini 网页和原始响应。Gemini CLI 和 Antigravity 的额度有各自的数据源。[CodexBar Gemini 数据源文档](https://github.com/steipete/CodexBar/blob/main/docs/gemini.md) · [合并记录及公开实测](https://github.com/steipete/CodexBar/pull/4535)
- **自行采集。** 可以在已登录的浏览器读取用量页，或参照页面的内部 GraphQL 持久化查询 `UsagePageQuery`。本机使用浏览器现有会话请求该查询，返回 HTTP 200。两项分别为 `GXU_FIVE_HOURLY` 和 `GXU_WEEKLY`，包含 `percentageUsed`（0–1 的已用比例）和 `gxu.windowRefreshesAt`，用量对象里未见 token 计数字段。接口未公开承诺稳定性，查询签名和响应结构曾更新。若要监控，按窗口保存采集时间、已用比例和重置时间，采集失败时显示数据不可用或标记最后成功时间。[CodexBar 当前协议与解析说明](https://github.com/steipete/CodexBar/blob/main/docs/gemini.md) · [浏览器内采集实现](https://github.com/lobner/gemini-usage/blob/main/extension/gemini.js)

Google One 的 AI credits 活动是额外点数的流水，可看时间、产品和点数增减。Workspace 管理员的报表则有消息数、活跃天数、达到上限的天数，Admin SDK 可读取使用事件。两边的公开字段均无逐轮 token 拆分。[Google One 点数说明](https://support.google.com/googleone/answer/16287445?hl=en) · [Workspace 管理报表](https://knowledge.workspace.google.com/admin/generative-ai/review-gemini-usage-in-your-organization) · [Admin SDK 字段](https://developers.google.com/workspace/admin/reports/v1/appendix/activity/gemini-in-workspace-apps)

## 统计历史聊天或记录真实 token

- **历史聊天可估计可见文本量。** Google Takeout 里先取消全选，再选「My Activity → All activity data included → Gemini Apps」，可导出活动中保留的聊天、生成媒体和上传内容。顶层名为「Gemini」的选项用于 Gems 数据。Google 未承诺归档里有 token 计数，开源解析器使用的是时间、聊天链接和可见消息等字段。可以在本地按模型适用的 tokenizer 估算每轮用户正文和回复正文。模型不明时标注所用 tokenizer。系统提示、实际带入的历史、工具中间结果、隐藏思考、缓存和多模态处理无法从可见文字重建。[Google Takeout 官方步骤](https://support.google.com/gemini/answer/16920332?hl=en) · [Gemini 活动归档解析源码](https://github.com/NinZine/chat-converter/blob/master/gemini_parser.py)
- **App 生成响应缺乏可依赖的 token 字段。** 一个开源项目记录了 2026-10-20 的完整网页 `StreamGenerate` 响应样本，未见 token 字段。该项目代理输出中的 `usage` 或 `usageMetadata` 通常来自本地估算。这个样本只覆盖一次网页生成，手机生成、其他模型和功能未在本次逐一实测。[公开抓包观察](https://github.com/ntthanh2603/gemini-web-to-api/issues/102) · [代理的计数说明](https://github.com/ntthanh2603/gemini-web-to-api#token-usage-reporting)
- **未来请求需要真实 token 时，使用 Gemini API 并保存返回字段。** `generateContent` 返回 `usageMetadata`，包括 `promptTokenCount`、`candidatesTokenCount`、`thoughtsTokenCount`、`cachedContentTokenCount`、`toolUsePromptTokenCount` 和 `totalTokenCount` 等。Interactions API 在 `usage` 返回相应统计。预先调用 `countTokens` 只算传入内容的输入 token。AI Studio 的用量页也只统计 API 项目请求，这条路线无法回补已有的 App 聊天消耗。[Gemini API token 指南](https://aistudio.google.com/docs/tokens) · [GenerateContentResponse 定义](https://aistudio.google.com/api-reference/generate-content#Resource:GenerateContentResponse) · [API 用量面板说明](https://aistudio.google.com/docs/billing#monitor-usage)
