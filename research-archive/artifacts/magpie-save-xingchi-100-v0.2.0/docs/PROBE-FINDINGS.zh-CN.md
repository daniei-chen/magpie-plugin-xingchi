# 星驰（Xingchi / Sub2API 同源）全量探测与真实运行数据研究报告

> 数据窗口：**2026-11-16 17:48 ~ 2026-12-27 09:47**（本地 Magpie 网关 `usage.jsonl` + `usage-archive/*.gz` 与路由重试日志）
> 样本规模：**92,700 条星驰渠道真实请求记录**，其中 **80,157 条 HTTP 200**（整体 200 占比 86.5%）
> 说明：本报告所有结论均来自真实请求与失败记录离线统计，**不包含任何向星驰主动发送的探测请求**。账号标识已全部哈希脱敏。

---

## 一、响应延迟画像（200 成功样本，n = 80,157）

| 分位 | 总耗时 |
| --- | --- |
| P10 | 9.7 秒 |
| P25 | 14.4 秒 |
| **P50（中位数）** | **25.0 秒** |
| P75 | 45.9 秒 |
| P90 | 82.6 秒 |
| P95 | 120.5 秒（2 分钟） |
| P99 | 239.4 秒（4 分钟） |

**工程启示：**
- 星驰后端号池排队时间长，**客户端/网关首字超时绝不能设成 10~20 秒就切号**。之前出现 `15s 首字超时 → 504 → 跨号重试 → 全池并发打满 → 429` 正是超时过短引发的“重试风暴”。
- 建议客户端与网关总超时至少 **300s**，非流式请求尽量避免，首字超时（TTFB）建议 **90s~120s**。

---

## 二、两道独立的“100 上限”（本中间件 v0.2 的核心防护对象）

星驰网关层实际存在**两道完全不同维度**的上限，报错文案相近但恢复方式截然不同：

### 1. 模型回复轮次墙（按请求体 `input` 中的模型输出条目计数）
- **报错原文**：`400 当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续`
- **实测次数**：`modelTurnCap` 共 **613 次**（全部集中在 `gpt-6.1-sol` 的长会话）：
  - 报 **100 轮**：**570 次**
  - 报 **105 轮**：**43 次**（全部是 `/compact` 请求自身撞上的！因为 compact 请求把未压缩的完整历史放进 `input` 发给模型去总结，模型侧条目数已超 105）
- **恢复方式**：`/compact` 有效，但**前提是 compact 请求本身的 `input` 模型条目数必须压在 105 以内**。
- **v0.2 对策**：
  - 普通请求：模型条目达到 `modelTurnLimit`（默认 **85**）时，执行**无损历史打包**（早期历史封装为 JSON 引用放进首条 user 消息，保留原生 tool call/output 配对、compaction 块与未完成调用，按 `repackQuantum` 对齐边界防缓存每轮失效）。
  - compact 请求：不再跳过，模型条目达到 `compactPackTurns`（默认 **75**）时**预打包历史**，并把 compact 指令原样放在末尾，避免 105 轮卡死。

### 2. 会话总请求次数墙（按上游 `session_id` 累计请求次数）
- **报错原文**：`400 当前会话已达到 100 次请求上限，请新开一个会话后继续（Codex 输入 /new）`
- **实测次数**：**46 次**，且**全部精确等于 100**（`sessionReqCapN = { "100": 46 }`）。
- **关键发现（为什么不能靠 `/compact`）**：
  - 共涉及 5 个逻辑会话。撞限后的会话在 **2 分钟内 HTTP 200 成功次数为 0**。
  - 其中会话 `01a1fc13...` 在撞限后连续发了 **11 次请求**（跨 8 分钟，包含多次 compact 压缩尝试）**全部返回 400**。
  - **结论：`/compact` 不能重置这道墙！** 因为 compact 本身也消耗 1 次会话请求配额，且沿用同一个 `session_id`。
- **恢复方式**：必须换新的上游会话标识（`session_id`）。
- **v0.2 对策**：
  - 按**逻辑会话**（跨 window 累计）维护请求计数，到达 `sessionRequestLimit`（默认 **85**，远低于 100 硬顶）时整体轮换 `prompt_cache_key` 开启新“世代”。
  - 新生代的 key 由 `generationSessionKey(threadHash, generation)` **纯函数确定性生成**：同世代内任意请求（即使处在不同 VM 沙箱、无跨请求内存）算出的 key 都完全相同，保证 85 次请求内的前缀缓存命中。
  - compact 请求若发现当前世代计数已达 `sessionLimit - 2`，**自动把 compact 放到下一个新世代执行**，保证 compact 自身不会撞 100 次墙。

### 链路边界（已用真实 Magpie 宿主验证）
- 当链路为 **`Codex → Magpie（本中间件）→ Sub2API → 星驰`** 时：
  Sub2API 出站代码（`openai_gateway_forward.go` 中 `isolateOpenAIUpstreamSessionID`）会用 **`prompt_cache_key` 哈希派生**上游 `session_id` 和 `conversation_id` 请求头。因此**轮换 `prompt_cache_key` 即可 100% 重置星驰的 100 次会话墙**。
- 当链路为 **Magpie 直连星驰（不经 Sub2API）** 时：
  实测客户端携带 `session_id` HTTP 头时 Magpie 会**原样透传**该头（中间件无法改 HTTP header，只能改 body）。若星驰优先按 `session_id` 头计数，直连时换 `prompt_cache_key` 可能不改变上游 `session_id` 头。直连下“模型轮次历史打包”和“compact 防 105 轮”依然有效（因为按请求体 `input` 算）。

---

## 三、缓存命中率 55% 惩罚机制（为什么绝不能乱换 session）

- **报错原文**：`429 当前账号近期 GPT 缓存命中率过低（低于 55%），已暂停调度`
- **实测次数**：**232 次**。
- **惩罚时长（冷却窗口）** 分布极不均匀（可观测到恢复点的 18 次样本）：
  - P25：34 秒
  - **P50（中位数）：770 秒（约 12.8 分钟）**
  - P75：4,412 秒（约 73 分钟）
  - P90：17,007 秒（约 4.7 小时）
  - 最长：41,784 秒（约 11.6 小时）
- **注意**：部分样本在客户端侧显示命中率并未低于 55%（如 0.78、0.90 甚至更高）也被触发，说明星驰算的是**滑动窗口内上游缓存命中率或特定口径**，阈值警戒线应远比 55% 高（建议按 **≥75%** 自保）。
- **工程铁律**：
  - **禁止每次请求随机生成 `prompt_cache_key`**（这是缓存杀手）。
  - **禁止频繁重建归档边界**：历史打包必须按 `quantum`（默认 15）对齐切点，让连续多轮请求共用同一个归档字节序列，只有跨对齐位置才前移一次。
  - 世代轮换频率控制在约 **85 次请求才换 1 次**，其余时间 key 恒定。

---

## 四、并发、429、503 与客户端白名单限制

### 1. 上游单 key 并发上限 = 10，队列长度 = 0
- **报错**：`10 requests at once, all in use, and it is set to queue none`（**350 次**，全部指明上限数字 `10`）。
- 单账号并发达到 10 时**不排队，直接秒拒**。多账号桥接时，单号并发配置设为 10 是硬顶，考虑安全余量建议设为 **6~8**，重试退避避免同刻齐射。

### 2. 网关用户级并发限制
- **报错**：`gateway_concurrency_limit: Concurrency limit exceeded for user`（`Concurrency limit exceeded for user`）——**141 次**。
- 特征：通常要等约 **30 秒**才返回，属于星驰账户级/用户级并发配额，**换同账号下的其它 API key 无效**。只能降低同时运行的会话/子智能体总数，或跨账号池分摊。

### 3. 上游号池限速 429（`Upstream rate limit exceeded`）
- **实测 322 次**：发生时本地客户端并发中位数只有 **2**，说明这不是本地打爆，而是星驰后端 OpenAI 号池自身的 RPM/TPM 限额被其它用户挤占。
- 历史恢复时间中位约 **12 秒**左右（但单次请求在排队后报 429 可能耗时 60 秒以上才返回）。

### 4. 瞬时 503 `Service temporarily unavailable` 与重试穿透
- **实测 4,176 次 503**：其中大量在 **0.2~0.5 秒**内秒回（属于星驰边缘网关/号池瞬时抖动，不是模型真的跑了 60 秒才挂）。
- **重试穿透有效性**（基于 Magpie 路由 2,864 条多次尝试记录）：
  - 首次尝试即成功：**1,728 次**
  - 第 2 次尝试成功：**338 次**
  - 第 3 次尝试成功：**41 次**
  - 最终失败集中在 `429`（379 次）、`503`（146 次）、`499`（85 次，客户端主动取消）。
- **结论**：对**短耗时（<2s）返回的 503** 做 2~3 次带短抖动退避（如 1s、3s）的同渠道/换号重试收益明显；但对排队很久后的 503/429 不宜盲目高频穿透。

### 5. 客户端 / UA / 协议白名单（403 `client_not_allowed`）
- **实测 403 拒绝 796 次**：报错文案明确禁止：
  - `codex exec` 无头批处理、非交互式脚本调用
  - 过旧版本 Codex（低于 `0.150`）
  - 非白名单 Harness / 套壳客户端（群规明令禁 DSh、Orca、minis、opencode、pi、zcode 等）
  - 破坏缓存的客户端行为
  - 实测 `User-Agent: Go-http-client/2.0` 或裸 `curl` 请求也会被 403 `client_not_allowed` 拒绝。
- **安全底线**：必须保持官方 Codex CLI / Desktop 的真实请求特征（如 `originator: codex_cli_rs`、`User-Agent: codex_cli_rs/0.177.x+`），不要用脚本改头伪造——即使改 UA 能过第一道检查，行为特征（固定短测试 prompt、无工具循环、非流式脚本节奏）也会触发后台风控。

### 6. 协议限制
- `/v1/chat/completions` **已停用**（27 次报错）。
- 工具调用必须走 `/v1/responses`（50 次 `gpt-6.1-sol requires Responses for tool calls`）。

---

## 五、`service_tier` 与 `reasoning.effort` 的真实成功率（全量精确交叉统计）

> 口径说明：以每条请求的 `effort` 字段与 `tier_sent`（实际发出的 `service_tier`）分别独立统计，避免互相遮蔽。

### 按 `service_tier`（`tier_sent`）统计：

| `service_tier` | 请求数 | 200 成功 | 成功率 | 503 | 429 | 403 |
| --- | --- | --- | --- | --- | --- | --- |
| `ultrafast` | 44,399 | 41,150 | **92.7%** | 605 | **36** | 96 |
| `priority` | 44,046 | 36,029 | **81.8%** | 2,176 | **644** | 809 |
| 未指定 `(none)` | 4,255 | 2,978 | 70.0% | 512 | 532 | 81 |

**结论**：`service_tier = ultrafast` 不仅速度快，而且**整体成功率高出 10.9 个百分点，429 限速率只有 priority 的 1/18**（0.08% vs 1.46%）。若客户端支持配置 `service_tier`，在星驰上优先用 `ultrafast`。

### 按 `reasoning.effort` 统计（不分 `service_tier`）：

| `effort` | 请求数 | 200 成功 | 成功率 | 503 | 429 | 403 |
| --- | --- | --- | --- | --- | --- | --- |
| `max` | 44,942 | 41,160 | 91.6% | 680 | 170 | 80 |
| `persistent` | 27,061 | 22,105 | **81.7%** | 1,901 | 428 | 0 |
| `xhigh` | 19,815 | 16,656 | 84.1% | 684 | 235 | **822** |

细分交叉组合值得注意：
- `max + ultrafast`：40,016 次，成功 **36,954（92.4%）**，429 仅 36 次。
- `persistent + priority`：26,117 次，成功 **21,245（81.3%）**，`persistent + 无 tier` 也有 860/944（91.1%）成功 → **星驰支持 `persistent`，不要默认改写它**（本中间件完全不修改 `effort`）。
- `effort=max` 但**未带 `service_tier`**：204 次仅 **9 次成功（4.4%）**，其中 131 次 429、53 次 503 → 不带 tier 的 `max` 可能落到慢速高负载池。
- `xhigh + priority` 的 403 偏多（809 次），主要与非交互调用或账号状态异常混杂有关。

---

## 六、回环错误 `request_loop_detected` 的根因与治理

- **实测 53 次**，全部是 **HTTP 400**，Codex 遇到 400 会直接终止当前回合（不会像 503 那样自动重试）。
- **典型报错**：`检测到循环：请求从上游 ext-channel#<n>（<redacted>）回环`
- **来源渠道分布**：
  - `ext-channel#<n> (<redacted>)`：32 次
  - `ext-channel#<n> (<redacted>)`：11 次
  - `ext-channel#<n> (<redacted>)`：5 次（另有 `#21` 3 次）
  - `ext-channel#<n> (<redacted>)`：2 次
- **根因**：星驰后端本身也是 Sub2API，它配置了外部渠道（`ext-channel#...`）作为上游。当星驰的号池配额紧张或渠道配置互相转发时，请求被打到另一个 Sub2API 公益站，而对方又把请求转回星驰（或转回原入口），形成网关间循环。
- **为什么本地重试会放大**：
  - 星驰对带 `x-codex-turn-state` 或固定 `session_id` 的请求有**会话粘性路由**，如果原样重发同一个请求体/头，只会反复落回同一个出问题的外部渠道。
  - 循环返回的是 **HTTP 400**，网关/Magpie 默认对 400 不做跨号重试，直接把 400 抛给 Codex 结束回合。
- **治理方案（已在 `magpie-plugin-xingchi` 补丁与 Sub2API 侧实现）**：
  - 识别 `request_loop_detected` / `检测到循环` / `loop detected` 后，重试时**更换 `session_id` 头与 `prompt_cache_key`（新 UUID），并删除 `x-codex-turn-state` 头**，打断粘性路由，让请求落到健康渠道。
  - 若换 key 重试多次仍全部 loop，说明星驰后端大面积路由回环，此时应把错误**转换为可重试的 `503`（或触发客户端切换兜底渠道）**，而不是把 400 直接甩给 Codex 终止会话。
  - 如果你在自建 Sub2API 里接了多个公益站做上游，**务必配置渠道间防回环标记或拉黑已知回环外部渠道**。

---

## 七、`USER_INACTIVE`（账号全被禁用）到底是什么？

- **报错**：`401 Unauthorized: ... (HTTP 401, USER_INACTIVE)` 或 `{"code":"USER_INACTIVE","message":"User account is not active"}`。
- **本质（Sub2API 源码铁证）**：
  - 星驰后台就是 Sub2API。在 `api_key_auth.go`（约 162 行）与 `jwt_auth.go`（约 84 行）中，只要 `!user.IsActive()`（数据库 `users.status` 为 `disabled`），无论是 **API key 请求还是网页登录 JWT** 访问 `/api/v1/auth/me` 都会直接返回 `401 USER_INACTIVE`。
  - 因此这**不是 API key 过期、不是本地“登录失效（lapsed）”、也不是本地 Sub2API 封的**，而是**星驰服务端把该用户账号状态设为了停用**。重新登录（重登）无效。
- **Sub2API 把用户置为 `disabled` 的两个代码路径**：
  1. **管理员后台手动禁用**（`UserService.UpdateStatus`）。
  2. **内容审核自动封禁**（`content_moderation.go` 的 `applyFlaggedAccountSideEffects`）：
     - 默认 `AutoBanEnabled = true`，默认 **`BanThreshold = 10`**（在违规时间窗口内累计命中审核次数达到阈值即自动封禁）。
     - 审核默认调外部 Moderation API 检测 `harassment / hate / illicit / self-harm / sexual / violence` 等类别。
     - 自动封禁时会调用 `sendAccountDisabledEmail` 向注册邮箱发送 **`[站点名] 账户已被禁用 / Account Disabled`** 主题邮件；Sub2API 后台有 `content_moderation_logs` 表，解封需管理员执行 `UnbanUser`。
- **处置注意**：
  - 不要在 Magpie 里把 `USER_INACTIVE` 误判为 token 过期而反复触发网页登录续期（既无用又增加风控特征），应标记 `x-magpie-sign-in: kept` 并对该 key 做本地长冷却/停调。
  - **禁止用脚本定时去探活死号**（例如每 15~45 秒请求一次 `/v1/models` 看解封没有）——这会产生大量无业务价值的机器流量，且违反对方客户端白名单规则。
  - 查询封号原因最安全的方式是**查看注册邮箱（含垃圾邮件）是否收到 `账户已被禁用 / Account Disabled` 邮件**，或检查本地 `content_moderation_logs`（如果你有后台权限）。

---

## 八、Sub2API 侧“Pro 模型被限制”的独立原因（与星驰无关）

你在本地/服务器 Sub2API 上看到的 Pro 模型被临时限制（例如 `gpt-6.3-astra`、`gpt-6.2-sol`），日志铁证如下：
- Pro 分组（`group_id=2`）当时 `pool=1`（池内只有 1 个号）。
- 上游返回单次 **HTTP 429** 后，命中了你手动配置的**模型级临时不可调度规则**（`account_model_temp_unschedulable`，冷却 **10 分钟**）。
- 调度器报错：`no available OpenAI ... supporting model: ... (pool=1, filtered: model_rate_limited=1, model_rate_limited_reasons=temp_unschedulable:1)`。
- 源码确认：显式配置的 `temp_unschedulable` 规则**不受 `pool_mode`（单号池模式）豁免保护**。
- **解决办法**：把单号 Pro 池的 429 规则改为“只锁账号/短时间（如 30~60 秒）冷却”或放宽模型级冷却时间，或给 Pro 池增加可用号。这不是 OpenAI 封了 Pro 的模型权限。

---

## 九、避坑清单（哪些行为高危、哪些做法无效）

| 做法 | 风险/效果 | 结论 |
| --- | --- | --- |
| 用 Python/curl 脚本带 `aff-test-*` 固定短 prompt 直连测缓存亲和/重试穿透 | 典型“脚本测站”特征，极易触发行为风控或账号停用 | **严禁** |
| 死号每 15~45 秒定时请求 `/v1/models` 探活 | 数千次无意义机器请求，且带非完整官方客户端指纹 | **严禁**（改用被动冷却） |
| 每次请求都换 `session_id` / `prompt_cache_key` | 直接打崩缓存命中率，触发 55% 低命中 429 惩罚（冷却可达数小时） | **严禁**（必须按世代稳定） |
| 指望 `/compact` 解开 `已达到 100 次请求上限` | compact 自己也计入请求数且用旧 session，实测连试 11 次全 400 | **无效**（必须轮换会话 key） |
| compact 请求原样携带 100+ 轮历史不预打包 | compact 自身撞 `已回复 105 轮`，直接死锁 | **严禁**（必须预打包防 105 轮） |
| 把 compact 指令一起塞进归档 JSON 里 | Magpie 的 `compact: true` 规则和星驰 compact 识别失效，走普通高价模型还不压缩 | **严禁**（compact 指令必须原生保留在末尾） |
| 10s~15s 首字超时就跨号重试 | 星驰 P50 响应就要 25s，会造成重试风暴瞬间打满 10 并发 | **避免**（首字超时 ≥90s） |
| 长链路多次重试保留旧 `x-codex-turn-state` | 被粘性路由锁死在同一坏渠道，反复 loop | **剥离 turn-state 并换 session** |