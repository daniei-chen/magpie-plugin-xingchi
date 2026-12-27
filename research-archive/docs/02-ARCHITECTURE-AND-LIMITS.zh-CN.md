# 02 · 星驰底层架构与已知规则全集

## 1. 底层就是 Sub2API 二开
星驰后台是基于 Sub2API 二次开发的（面板接口 `/api/v1/...`、OpenAI 兼容接口 `/v1/...`、Codex 专用路径 `/backend-api/codex/responses`）。
- **认证层**：
  - API key 请求走 `api_key_auth.go`：检查 API key 有效性后，检查 `apiKey.User.IsActive()`；若用户 `users.status != active` 直接返回 `401 {"code":"USER_INACTIVE","message":"User account is not active"}`。
  - 网页登录 JWT 走 `jwt_auth.go`：同样检查 `IsActive()`。**因此 `USER_INACTIVE` 是账号级封停，换 key、重新登录均无效。**
- **分组与专属余额**：
  - 星驰存在分组机制（如普通组 / 专属公益组），支持独立额度（报错 `insufficient dedicated balance for this group`）。
  - 支持锁定特定后端分组（在 Magpie 中通过 `xingchi-groups.json` 映射模型到目标分组 id，例如模型 `gpt-6.3-astra` 映射到某个公益分组）。
- **账号健康与惩罚**：
  - 站方对账号有本地/网关冷却（响应文案中曾见 `(account resting locally; switch to next account)`，这是外层代理如 Sub2API 或中转对账号做本地冷却时拼接的提示）。

## 2. 支持的模型与能力矩阵（实测）
| 模型 ID | 实测请求数 | 成功率 | 备注 |
| --- | --- | --- | --- |
| `gpt-6.1-sol` | 48,491 | **92.4%** | 最稳定主力模型之一；超模型轮次限制（100 轮）主要发生在它身上（613 次） |
| `gpt-6.3-astra` | 41,528 | **82.1%** | 主力模型；429（670 次）、503（2,212 次）、403（816 次）、401（307 次封禁）都集中在它身上 |
| `gpt-6-astra` | 1,717 | 72.6% | 旧命名；404 报错 `Model "gpt-6-astra" is not supported by any configured account in this group`（71 次）说明部分分组未配此别名 |
| `gpt-6.2-sol` | 394 | **0%**（360 次 503） | 该公益池基本不可用 |
| `claude-opus-5-5` | 162 | 1.9%（155 次 429） | 公益站名义列出但几乎全限流，不可用 |
| `gpt-6.2-astra`、`claude-fable-5-2`、`gpt-6-luna` | <40 | **0%** | 不可用 |

- **模型与上下文窗口（Sub2API `/backend-api/codex/models` 下发值）**：
  - `gpt-6.3-astra`：`context_window = 272,000`，`effective_context_window_percent = 95`。
    - Codex 内部硬阈值：硬上限 = `272000 * 0.95 = 258,400`；自动压缩目标 = `272000 * 0.90 = 244,800`。
    - **因此压缩信号 `total_tokens` 必须落在 `(244800, 258400)` 区间内**（例如 `252,001`）。如果设成 `258,401` 会**超出硬上限**导致压缩不生效或报错！
    - 注：部分插件元数据把 Astra 标称成 1,050,000，但超过 272k 会计费翻倍或触发上限。
  - `gpt-6.1-sol`：`context_window = 500,000`（硬上限 475,000，自动压缩目标 450,000，推荐信号 `465,001`）。
- **可用模型范围**：只有 GPT 文本编程模型（Sol / Astra 系列），**没有生图模型**（如 GPT-image 系列）。工具调用强制走 **`/v1/responses`**（`gpt-6.1-sol requires Responses for tool calls`），`/v1/chat/completions` 已停用。

## 3. 两道独立的 100 上限（实测数据）
| 维度 | 触发条件 | 报错原文（脱敏前缀） | 样本数 | 解法 |
| --- | --- | --- | --- | --- |
| **模型回复轮数** | 请求体 `input` 中模型输出条目（`assistant` / `reasoning` / `*_call` / `item_reference`）累计达到 100 | `当前会话模型已回复 100 轮，达到上限...` | 570 次（另有 **43 次**是 compact 请求自己报 `已回复 105 轮`） | `/compact` 可重置，但 compact 请求自身也必须把 `input` 打包到安全线以下 |
| **会话总请求数** | 同一上游 `session_id` 累计收到第 100 次请求 | `当前会话已达到 100 次请求上限，请新开一个会话后继续` | 46 次（精确全为 100） | **不能靠 `/compact`**（compact 也算 1 次且沿用旧 session），必须更换 `session_id`（经 Sub2API 链路即换 `prompt_cache_key`） |

## 4. 缓存命中率 55% 惩罚（最容易被误伤的一环）
- 报错：`429 当前账号近期 GPT 缓存命中率过低（低于 55%），已暂停调度；请使用支持会话缓存的官方最新 Codex / OpenCode / Claude Code 客户端...窗口期过后自动恢复`（`err_type: permission_error`）。
- **真实惩罚冷却时长（中位数 770 秒 ≈ 12.8 分钟，最长可达 11.6 小时）**：
  - P25 = 34 秒，P50 = 770 秒，P75 = 4,412 秒（73 分钟），P90 = 17,007 秒（4.7 小时），最大值 41,784 秒。
- **重大新发现（token 缓存比 vs 请求缓存比不一致）**：
  - 对 78,476 条 200 成功请求统计 `cache_read / (in + cache_read)`（按 token 体积计算的命中率）：
    - **P25 = 62.1%，P50（中位数）= 83.9%，P75 = 97.8%，P90 = 99.6%**。
    - 但 P10 只有 **5.8%**！
  - **结论**：很多账号明明平均 token 缓存比高达 80%+，却依然收到“低于 55%”惩罚。原因可能有两种：
    1. 星驰算的不是“token 体积加权命中率”，而是**命中缓存的请求次数占比**（即有多少比例的请求 `cache_read > 0`）。一旦发生换窗口、重开新世代、刚 compact 完或历史重打包，新窗口首几次请求 `cache_read = 0`，如果窗口内短对话/新窗口请求比例过高，按次数算的命中率就会跌破 55%。
    2. 历史重打包（`packResponsesHistory`）虽然逻辑无损，但**改写了 input 开头的字节序列**，第一次打包的那一轮请求 `cache_read` 必然归零！如果频繁打包、频繁改输入开头，就会把“未命中请求占比”推高。
- **实操建议**：减少不必要的打包/切会话频率；每次切换后保持连续多轮稳定追加历史，让前缀缓存连续命中。

## 5. `service_tier`（请求标称 vs 上游实际服务）差异巨大
全量交叉统计发现：
- **按客户端发出的 `tier_sent` 分**：
  - `ultrafast`：44,399 次，成功 **92.7%**（41,150），429 仅 **36 次**。
  - `priority`：44,046 次，成功 **81.8%**（36,029），429 有 **644 次**。
- **按上游返回的 `tier_served`（实际给的是哪档服务）分**：
  - `default`：**43,627 次，成功 43,618 次（99.98%！）**
  - `ultrafast`：11/11 成功
  - `priority`：153/158 成功
  - **`auto`：1,637 次，成功仅 501 次（30.6%）**，大量返回 429/503！
- **解释**：当请求没有明确指定服务层级（或落到 `auto`）时，上游可能把它分配到拥挤的共享池，表现极差；明确指定 `priority` / `ultrafast` 或上游稳定下发 `default` 时体验极好。
- **关于 `effort`**：
  - 实测 `effort=persistent` 共 27,061 次，成功 22,105 次（**81.7%**），星驰完全支持，**不要改写 `effort`**。
  - 注意 `effort=max` 但**没有带 `service_tier`** 时：204 次只有 9 次成功（4.4%）——不是 `max` 不行，而是没指定 `service_tier` 被扔进了拥堵池。

## 6. 并发与限速层级（三种不同的“限流”，千万别混为一谈）
| 限制类型 | 报错关键特征 | `err_type` / HTTP | 典型返回耗时 | 本质与对策 |
| --- | --- | --- | --- | --- |
| **单 API key 并发硬上限 = 10，队列 = 0** | `10 requests at once, all in use, and it is set to queue none` | `429`（网关本地生成，`upstream_status` 为空） | **17ms**（秒拒） | 单个星驰 key 同时只能跑 10 个请求，满了不排队。对策：单 key 并发控制在 **6~8**，满了立刻换其它 key，不要死磕 |
| **排队请求过多** | `Too many pending requests, please retry later` | `429 rate_limit_error` | 473ms | 网关层全局 pending 队列保护触发。对策：短暂退避（2~5s）后重试 |
| **星驰账户/用户级并发配额** | `gateway_concurrency_limit: Concurrency limit exceeded for user` | `429 gateway_concurrency_limit`（注意有些标 `upstream_status=200`，说明是流已建立后收到错误帧） | **32 秒** | 按**账号/用户**统计的并发数超限，**换同账号下的其它 API key 完全没用**，只能换别的星驰账号或降低并发 |
| **OpenAI 上游号池 RPM/TPM 限速** | `Upstream rate limit exceeded, please retry later` | `429 rate_limit_error`（`upstream_status=429`） | 41~64 秒 | 星驰后端的 ChatGPT 账号被 OpenAI 限速。恢复中位约 12 秒，可换账号重试 |

## 7. 客户端与客户端行为白名单（403 `client_not_allowed`）
星驰在入口处对客户端身份有严格审查（实测 796 次拒绝）：
- **官方文案 1（796 次）**：`本站 OpenAI 模型仅支持最新交互式官方编程客户端使用（Codex Desktop/TUI/VSCode、Codex CLI >=0.150、OpenCode >=2.0、DeepSeek Harness、ZCode、pi/omp、Cursor、Kilo/Cline/Roo、Trae、GitHub Copilot、Grok CLI ...）`（`permission_error`，P50 约 10 秒）。
- **官方文案 2（53+51 次）**：`本站仅支持编程客户端使用：Codex、Claude Code、OpenCode、ZCode、DeepSeek Harness、Hermes Agent、Minis、WorkBuddy、Cursor、pi/omp、Qoder、Kilo、Cline、Roo、Trae、GitHub Copilot、Grok CLI。脚本、SDK 直连和第三方聊天客户端暂不支持`。
- **实际执行情况**：
  - 403 `permission_error` 的报错文案里虽然**列出了** OpenCode、ZCode 等名字，但群公告和实际风控执行更严（比如某些版本/形态的 DeepSeek Harness、ZCode 会被禁或被视为低质流量）。
  - 非 Codex UA（如裸 `curl`、`Go-http-client/2.0`）或 SDK 直连会被直接 403 拒绝。
  - 常见官方 UA 参考：`codex_cli_rs/0.177.x` 或 `0.178.x`，并带 `originator: codex_cli_rs`。
  - 群规提示：“改请求头死罪封号”。即便技术上前端 UA 检查能过，后台行为审计依然会识别非官方流量。

## 8. 签到与抽奖机制（从插件源码与配置得知）
- 星驰面板提供签到与“转盘抽奖”（每周重置，重置时间为周一 `00:00:00+08:00`）。
- 插件本地状态文件记录每个账号的 `tickets`（抽奖券）、`retries`（重试次数）、`boxes`（盲盒）、`spent`（站内虚拟积分消耗，不是人民币）以及当前窗口文案（如 `本周已抽完（共 6 次）`）。
- **风险**：自动签到/定时抽奖属于固定时间间隔的面板请求，在账号已经异常或被盯上时，继续自动签到会留下“号还在机器操控”的记录。本次停用后已关闭 `pluginCheckins.xingchi`。