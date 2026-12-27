# 03 · 星驰全量报错字典（92,700 条真实记录）

## 1. 状态码与错误类型总览

### HTTP 状态码分布
| HTTP status | 次数 | 说明 |
| --- | --- | --- |
| 200 | 80,157 | 正常成功（86.5%） |
| 499 | 2,459 | 客户端主动取消（多为超时或切号放弃；其中 2,407 次 `err_type=agent_canceled`） |
| 502 | 2,641 | 上游网关/网络中断（`unexpected EOF`、`tls: bad record MAC`、`Upstream service temporarily unavailable`、本地代理连接断开等） |
| 503 | 3,293 | 服务暂时不可用（星驰无可用号、上游过载、计费服务暂不可用、认证服务暂不可用等） |
| 429 | 1,212 | 限流（单 key 并发 10 满、用户级并发超限、上游 429、缓存命中率过低等） |
| 403 | 986 | 权限/客户端白名单拒绝（非官方客户端、无头模式、分组专属余额不足等） |
| 400 | 844 | 请求级硬错误（模型 100 轮墙、会话 100 次墙、回环 `loop detected`、chat/completions 停用等） |
| 504 | 698 | 网关超时（大量是外层代理 `no first token in 15s`） |
| 401 | 307 | 认证失败（绝大部分是 `USER_INACTIVE` 账号被封停） |
| 404 | 90 | 模型在该分组无可用号 / 路径不存在 |
| 0 / 402 / 529 | 7 / 1 / 5 | 少量未归类网络错误、计费扣费错误、过载 |

### `err_type` 分类分布（所有非 200）
`api_error` (2,743)、`permission_error` (1,079)、`upstream_error` (847)、`rate_limit_error` (422)、`invalid_request_error` (253)、`USER_INACTIVE` (256)、`billing_service_error` (123)、`gateway_concurrency_limit` (96)、`authentication_error` (47)、`API_KEY_AUTH_OVERLOADED` (27)、`billing_error` (13)、`overloaded_error` (11)、`GROUP_DELETED` (2)、`API_KEY_REQUIRED` (4)、`gateway_queue_full` (2) 等。

### `status` 与 `upstream_status` 不一致的重要含义
- 大量日志记录里 `status=499` 但 `upstream_status=200`（777 次）：说明上游已经接受请求开始处理，但**本地客户端在等到结果前主动断开取消了**（常见于用户手动 Esc、外层 15s/超时重试抢先取消）。
- 大量 `status=429` 但 `upstream_status=200`（45+96 次）：说明 HTTP 状态码 200 的流已经建立，但**流内第一帧就是 error 事件**（如 `gateway_concurrency_limit`）。做流式错误解析时必须检查 SSE 的 `error` / `response.failed` 事件，不能只看 HTTP 200。

---

## 2. 错误字典明细（按处理策略分类）

### A 类：账号已死 / 不可恢复（绝不再重试，绝不重登，绝不定时探活）
| 错误原文（去掉渠道前缀） | status / upstream_status / err_type | 次数 | P50 耗时 | 处理策略 |
| --- | --- | --- | --- | --- |
| `User account is not active` | `401` / `401` / `USER_INACTIVE` | 256 | 4.3s | **账号在星驰后台被停用（`users.status=disabled`）**。永久/长冷却（≥24h）移出调度池；不要触发重新登录；不要定时探活 |
| `User account is not active (account resting locally; switch to next account)` | `401` / `401` / `authentication_error` | 47 | 2.6s | 同上（外层中转拼接了本地冷却提示），直接切换下一个可用账号 |

### B 类：双 100 上限（模型轮次墙 vs 会话次数墙）
| 错误原文 | status / err_type | 次数 | P50 耗时 | 处理策略 |
| --- | --- | --- | --- | --- |
| `当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续...` | `400` / `invalid_request_error` 或无 type | 613（其中 43 次报 `已回复 105 轮`） | 15~32s | 触发模型侧历史压缩。**compact 请求自身必须先预打包历史**防止撞 105 轮。切勿不压缩直接重试 |
| `当前会话已达到 100 次请求上限，请新开一个会话后继续（Codex 输入 /new...）` | `400` | 46 | 61.8s | `/compact` **无效**！必须更换上游会话标识（换 `session_id` 或经 Sub2API 时换 `prompt_cache_key`），并同时压缩历史防止上下文超窗 |
| 回环 `loop detected: request looped back from upstream ext-channel#...` / `检测到循环：请求从上游 ... 回环` | `400` / `request_loop_detected` | 53（统计文案精确匹配）+ 46 条中英混合报错 | 0.3~9s | **不要原样重试**（会被会话粘性锁回原渠道）。换 `session_id` + `prompt_cache_key`、删除 `x-codex-turn-state` 后重试；若多次失败转为 503 让外层切换渠道，避免把 400 直接扔给 Codex 终止对话 |

### C 类：限流类（区分单 key 并发、账号并发、上游限速、缓存惩罚）
| 错误原文 | status / upstream_status / err_type | 次数 | P50 耗时 | 处理策略 |
| --- | --- | --- | --- | --- |
| `10 requests at once, all in use, and it is set to queue none; try again shortly` | `429` / 本地网关 / 无 type | 346 | **17ms** | 单 key 10 并发已满、不排队。**立刻换同池其它 key**（不要等这个 key），单 key 并发限到 6~8 |
| `Too many pending requests, please retry later` | `429` / `429` / `rate_limit_error` | 155 | 473ms | 网关 pending 队列满。退避 **2~5 秒**重试 |
| `Upstream rate limit exceeded, please retry later` | `429` / `429` / `rate_limit_error` | 266+35+17 | 41s（部分 473ms） | OpenAI 上游号池限速。可换号重试，恢复中位约 12s |
| `gateway_concurrency_limit: Concurrency limit exceeded for user` | `429` / `200` 或 `429` / `gateway_concurrency_limit` | 141+45 | **31~32s** | 星驰用户级并发配额满。**换同账号其它 key 无效**，只能换不同账号或降低全局并发 |
| `当前账号近期 GPT 缓存命中率过低（低于 55%），已暂停调度...` | `429` / `permission_error` | 232 | 5.8s | 账号被暂停调度，冷却中位 **770 秒**（长则数小时）。把该 key 放入至少 15~30 分钟冷却，期间换别的号；检查是否频繁改 session / 重打包破坏了缓存 |

### D 类：客户端与权限白名单（改请求体没用，别硬闯）
| 错误原文 | status / err_type | 次数 | P50 耗时 | 处理策略 |
| --- | --- | --- | --- | --- |
| `本站 OpenAI 模型仅支持最新交互式官方编程客户端使用（Codex Desktop/TUI/VSCode、Codex CLI >=0.150、...）` | `403` / `permission_error` | 796 | 10s | 客户端不被认可（无头 `codex exec`、版本 <0.150、UA 不对如 Go-http-client）。重试无意义，必须使用交互式官方 Codex |
| `本站仅支持编程客户端使用：... 脚本、SDK 直连和第三方聊天客户端暂不支持` | `403` / 无 type 或 `permission_error` | 104 | 0.26s / 7.5s | 识别为脚本/SDK 直连。**严禁用 Python/curl 脚本直连星驰** |
| `insufficient dedicated balance for this group` | `403` | 45 | 63s | 该分组的专属额度用尽。需要换分组（如普通组）或等额度刷新，重试同分组无效 |
| `insufficient balance`（相关 402/403） | `402` / `billing_error` | 1~73 | — | 额度不足类错误，停止对该账号该分组发请求 |

### E 类：协议、模型、上下文与分组配置错误（400 / 404，重试无意义需修正请求）
| 错误原文 | status / err_type | 次数 | 处理策略 |
| --- | --- | --- | --- |
| `本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API）...` | `400` | 27 | 改用 `/v1/responses` 接口 |
| `gpt-6.1-sol requires Responses for tool calls; this account only supports Chat Completions` | `400` | 41 | 带工具的请求必须走 Responses 协议 |
| `Model "gpt-6-astra" is not supported by any configured account in this group` | `404` | 71 | 当前分组没配这个模型（常见于旧别名 `gpt-6-astra`），映射到 `gpt-6.3-astra` 或换分组 |
| `GROUP_DELETED` | `err_type=GROUP_DELETED` | 2 | 星驰后台目标分组已被删除，需重新获取分组信息 |
| `API_KEY_REQUIRED` | `err_type=API_KEY_REQUIRED` | 4 | 请求未携带 key 或鉴权头丢失 |

### F 类：星驰内部服务暂时故障（可退避重试，不应封禁账号）
| 错误原文 | status / err_type | 次数 | P50 耗时 | 处理策略 |
| --- | --- | --- | --- | --- |
| `Billing service temporarily unavailable. Please retry later.` | `503` / `billing_service_error` | 105 + 17 | 3.3s | **星驰自己的计费服务（billing）抖动**，与账号无关！换不换号都可能遇到，退避 2~5s 后重试 |
| `API key authentication is temporarily unavailable` | `503` / `API_KEY_AUTH_OVERLOADED` | 22 | 1.5s | **星驰自己的 API key 鉴权服务过载**（Redis/DB 繁忙）。账号没封，退避 3~10s 重试 |
| `No available API key: no available API key` | `503` | 28 | 1.4s | 星驰当前分组没有可调度账号（号池临时抽干或全在冷却）。退避 10~30s 后重试或换分组 |

### G 类：瞬时网络/上游抖动（短耗时 503/502 重试收益最高）
| 错误原文 | status / upstream_status | 次数 | P50 耗时 | 处理策略 |
| --- | --- | --- | --- | --- |
| `Service temporarily unavailable` | `503` / `503` 或空 | 2145 + 365 + 202 + 299 + 63 | 5~11s（部分 0.2s） | 星驰最常见抖动。同会话换试第 2 次成功 338 次、第 3 次 41 次 → **值得做 2~3 次带抖动退避（0.5s~2s）的重试穿透** |
| `Upstream service temporarily unavailable` | `502` / `502` | 498+185+103+24 | 12~126s | 上游号池暂时不可用或响应慢断开。可重试 1~2 次，别无限重试 |
| `Upstream request failed` | `502` / `502` / `upstream_error` | 117+116+35+40 | 5~32s | 同上 |
| `Upstream response stream timed out` | `502` | 38 | 199s | 模型跑太久流超时。若上下文很大需精简后重试 |
| `Post "<url>" unexpected EOF` / `EOF` | `502`（本机或外层网关发起） | 585+240+19+91 | 5s ~ 92s | 连接被中途掐断（本机代理、VPN 或星驰反代断流）。若本机日志出现 `dial tcp 127.0.0.1:7890: connectex: No connection...`（80+43 次）说明**是你本机代理软件（如 Clash 端口 7890）没开或抖动**，跟星驰无关，直连或修代理即可 |
| `tls: bad record MAC` | `502` | 89 | 25s ~ 256s | TLS 层数据损坏（常见于中间代理/VPN 链路质量问题） |

### H 类：本地超时与取消（不是上游错误，是超时阈值太短惹的祸）
| 错误原文 | status / err_type | 次数 | P50 耗时 | 处理策略 |
| --- | --- | --- | --- | --- |
| `the agent canceled the request` | `499` / `agent_canceled` | 2,407 | 34.9s | 用户或上层客户端取消 |
| `no first token in 15s` | `504` / 无 type | 654 + 34 | **15.0s** | **外层网关设了 15 秒首字超时**！星驰 TTFT P50 就是 15.85s、P75 是 28.5s，意味着**超过一半的正常请求都会被 15s 超时砍掉**！必须把首字超时调到 **≥90 秒** |
| `magpie stopped waiting: its compaction summary had no answer in 4m0s` | `499` | 52 | 240s | Magpie 调其它模型做压缩摘要 4 分钟没返回。检查配置的兜底压缩模型是否也不可用 |