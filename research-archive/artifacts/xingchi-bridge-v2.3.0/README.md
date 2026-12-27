# xingchi-bridge v2.3.0 (Sub2API 外挂桥)

独立 Docker 容器运行的星驰（Xingchi）公益站桥接层。
**完全不修改 Sub2API 源码、镜像、二进制或内部插件**，不影响控制台左上角“检查更新 / 一键升级”。

## 架构定位

```
Codex CLI / Desktop (原生 Codex 请求)
    -> Sub2API (鉴权 / 选号 / 并发 / 计费 usage_logs / 统计)
        -> xingchi-bridge 容器 (http://xingchi-bridge:18790/v1/a<accountId>)
            -> https://api.xingchiapi.com/v1 (原生 Codex UA + originator: codex_cli_rs + /responses)
```

- **原生转发，不伪装非 Codex 流量**：强制规范化 `User-Agent`（默认 `codex_cli_rs/0.180.0`）与 `originator: codex_cli_rs`，只走上游 `/responses`。
- **完整统计与计费**：保留上游真实 `input_tokens`、`output_tokens`、`cached_tokens`，Sub2API 按真实 token 记账。
  压缩保护只写 `usage.total_tokens`（Sub2API 的 `UsageLog.TotalTokens()` 只用 `input+output+cache` 字段计算，绝不把 `total_tokens` 计入账单）。

## 核心能力

1. **死号自动隔离 + 主动探活自愈（USER_INACTIVE 等）**
   - 上游返回 `USER_INACTIVE` / `User account is not active` / `invalid_api_key` / 未绑分组 403 时，立即隔离该 key（默认 10 分钟起步，指数退避上限 30 分钟）。
   - 通过受限管理密钥（`accounts.read` + `accounts.status`，仅分组 8 的 apikey 账号）调用 `POST /api/v1/admin/accounts/:id/schedulable` 将其移出 Sub2API 调度池；恢复后自动置回 `true`。
   - **绝不覆盖人工操作**：桥只把自己改 `false` 的账号（记录在 `/data/sync-managed.json`）改回 `true`，管理员在后台手动停用的账号不会被桥强行打开。
   - **主动探活**：隔离到期后由桥主动发只读 `GET /v1/models`（零 token 消耗）探活，200 立即复活，401 继续冷却，超时只顺延 60s 不升级退避次数。

2. **429 / 503 智能穿透 + 无冷却切号（`rateLimitMode: "balanced"`）**
   - **前排队列瞬时 503 穿透 + 预检停滞重抽**（基于本地 2235 条喜鹊星驰路由真实分布校准：成功重抽 P50=2 次、P90=4 次，首 token 超 15s 重抽）：
     - 桥在单 key 上对秒回 5xx/503 做渐进退避穿透重试（默认最多 10 次，退避 0.3s~3.0s），复刻并超越喜鹊 `tries` 穿透机制。
     - 已连上但长时间不出首 token（`preflight stall`）或首 token 前流被秒断（`premature EOF`）时，桥会在预算内自动重抽最多 2 次，并派生轮换 `prompt_cache_key` 脱离拥堵上游渠道（保持机器级 `x-codex-installation-id` 不变，完全符合官方 Codex 特征）。
     - TTFB（HTTP 响应头 20s/25s/35s）超时不原地死等，立即触发无惩罚换号；预检预算 28s、总恢复预算 105s（与 Codex 客户端流超时窗口对齐）。若所有可用 key 都抽完仍拥堵，桥返回三重免疫的容量卸载信号，Sub2API 下发 `server_error`，Codex 自动按内置退避策略开启新一轮多号重抽，全程不触发任何账号/模型限制。
   - **429 精准分流**：`route_rate_limit_exceeded`（硬限流）立即返回干净 `HTTP 429` + `Retry-After: 2` 让 Sub2API 换号；普通 429（`Upstream rate limit exceeded`）在 balanced 模式下先短重试 1 次再切号。全程不触发 `model_transient_state` 或模型限制。
   - **三重零冷却跨号切换协议（Sub2API `v0.2.28` 源码级验证）**：
     - 桥在需要换号时返回 `HTTP 503` + `Retry-After: 9` + 正文含 `server is overloaded`（`code: server_is_overloaded`）。
     - Sub2API `handleOpenAIAccountUpstreamError` 命中 `RequestScopedTransient=true` 直接 `return false` → **不触发 `model_transient` 模型冷却、不触发 `temp_unschedulable` 模型限制规则、不触发 `apikey_health_breaker` 健康熔断**。
     - `Retry-After: 9` 大于 Sub2API 的 `8s` 同号重试上限 → `RetryableOnSameAccount=false` → **Sub2API 绝不在单号上空转，立即切到下一个可用账号**。
     - 若所有账号都试完仍失败，Sub2API 最终下发给 Codex 的是 `error.code: "server_error"`（Codex 内置退避重试会重新开启一轮多号选号），**绝不会下发致命的 `server_is_overloaded` 导致会话直接终止**。
   - **`Upstream access forbidden`（渠道级故障）不误封 key**：星驰返回 403 或 502 且文案含 `Upstream access forbidden` 时，属于上游 ext-channel 渠道故障而非本 key 被封，桥先做 2 次短退避同号穿透，耗尽后返回无冷却 503 让 Sub2API 换号，绝不向 Sub2API 泄漏原始 403。
   - 绝不向上游/Sub2API 泄漏原始 401 / 403 / 404 / `model_not_found`（避免触发永久拉黑 `upstream_disable` 或模型冷却），非交互式批处理拒绝转为干净 400 `non_interactive_client`。
   - 桥内流式并发槽持有至整条 SSE 流结束，严格对齐星驰“10 requests at once”计数口径；单号并发闸默认 `perKeyMaxInFlight=4`（配合 Sub2API 账号 `concurrency=4`）。

3. **回环 `request_loop_detected` / `loop_detected` 逃逸**
   - 第 1 次回环重试保留原 `prompt_cache_key` 与 `session_id`（保护缓存命中）；
   - 第 2 次重试自动派生新的 `prompt_cache_key` 与 `session_id` 脱离星驰外部渠道（如 `ext-channel#<n>`）的缓存/会话粘性坏节点；
   - 总回环预算 10s、最多 2 次，耗尽后返回干净 capacity-shed 503 让 Sub2API 换号。
   - 带 `web_search` 等服务端托管工具或 `background:true` 的请求**绝不重放**；Codex 本地 `function`/`custom`/`namespace` 工具在交付首字节前重放完全安全。

4. **轮次与上下文压缩保护（Save Xingchi 100 思路原生内置）**
   - **普通对话与 compact 请求统一历史打包**：星驰单模型回复轮数硬上限（默认 100 轮）触发前自动无损打包历史（compact 请求同样预打包，并在撞限时激进压扁到 50 模型条目重试），避免会话压缩本身撞 100 轮墙导致死锁。学到的阈值持久化到 `/data/turn-limits.json`。
   - **主动触发 Codex 原生压缩续命**：会话 100 次请求硬上限（`session_request_limit`）或彻底无法打包的轮数上限，在非 compact 请求中返回 Sub2API 会原样保留的 `400 context_length_exceeded`——Codex 收到该 code 会**自动执行原生 `/compact` 压缩历史后继续会话**，无需人工干预。仅当 `/compact` 本身也撞死上限时才返回明确 `/new` 提示。
   - 上下文压缩信号（`compactionGuard`）默认第 90 个模型回复轮触发一次，按模型真实窗口精确设置 `total_tokens` 信号：
     - `gpt-6.3-astra`：Sub2API 下发窗口 `272000`（95% 硬顶 `258400`、90% 压缩线 `244800`）→ 信号 **`252001`**；
     - `gpt-6.1-sol`：Sub2API 下发窗口 `500000`（95% 硬顶 `475000`、90% 压缩线 `450000`）→ 信号 **`465001`**。
     - 若客户端走其他渠道改变了模型窗口，可通过环境变量 `XINGCHI_COMPACTION_MODEL_SIGNALS_JSON` 覆盖。

5. **Codex 指纹与 UA 自适应**：补齐 `x-codex-installation-id`、`x-codex-window-id` 稳定 UUID 与 `originator: codex_cli_rs`，满足 `codex_cli_only` 引擎指纹硬门（`missing_engine_fingerprint`）；若上游提示 UA 版本不支持，自动回退最低合规 Codex UA 重试一次。流式响应若在未收到 `response.completed` 前意外断开，桥主动补发标准 `response.failed` 事件，避免客户端 `stream disconnected before completion` 裸断流。

## 运维命令

```bash
# 健康检查与状态
curl -s http://127.0.0.1:<port>/healthz
curl -s http://127.0.0.1:<port>/bridge/stats
curl -s http://127.0.0.1:<port>/bridge/rankings

# 重建（不影响 Sub2API 容器）
cd /opt/xingchi-bridge/app
docker compose -p app up -d --build xingchi-bridge
```

## 回滚方法（秒级）

只需把 Sub2API 分组 8 中账号的 `base_url` 从 `http://xingchi-bridge:18790/v1/a<id>` 改回 `https://api.xingchiapi.com/v1`（或原直连地址），桥即完全脱离流量；或执行：
`cd /opt/xingchi-bridge/backup-app-v2.0.0-<ts> && docker compose -p app up -d --build`。
