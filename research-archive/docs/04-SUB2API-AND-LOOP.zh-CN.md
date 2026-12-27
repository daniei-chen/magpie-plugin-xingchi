# 04 · Sub2API 侧机制与星驰链路的耦合专题

## 1. Pro 模型限制的根因（`temp_unschedulable` 规则）
在 Sub2API 中，账号收到 429 时的处理有两层：
- 默认池级限速（`ratelimit_service.go`）：在 `pool_mode`（单账号池模式）下，部分限流不会把号彻底锁死。
- **显式模型级临时不可调度规则**（表 `account_model_temp_unschedulable`）：
  - 如果管理员在后台给账号配置了“模型 X 触发 429 后冷却 N 分钟”的规则，触发后会写入一条 `model_rate_limited`（`reasons=temp_unschedulable`）记录。
  - **该显式规则不受 `pool_mode` 豁免**（源码 `ratelimit_service.go` 约 2669 行）。
  - 当 Pro 分组 `pool=1`（只有 1 个可用号）时，这条模型级冷却直接让调度器报：
    `no available ... supporting model: <model> (pool=1, filtered: model_rate_limited=1, model_rate_limited_reasons=temp_unschedulable:1)`。
- **调优建议**：
  - 单号池 Pro 不要配 10 分钟的模型级 429 锁定；改为 30~60 秒的短冷却，或允许“模型级限流时仍放行同池唯一账号”。
  - 或在 Sub2API 中清理已生效的 `temp_unschedulable` 记录（或调用管理接口重置账号状态）。

## 2. `prompt_cache_key` 与上游 `session_id` 的映射关系（源码级）
- 在 Sub2API 的 OpenAI 网关转发逻辑（`openai_gateway_forward.go` 约 1660 行，`isolateOpenAIUpstreamSessionID`）中：
  - 只要请求体里有非空的 `prompt_cache_key`（包括 compact 分支），Sub2API 就会**用它哈希派生出新的 `session_id` 和 `conversation_id` HTTP 头**发给上游。
- **推论**：
  - 链路为 `Codex → Magpie（中间件）→ Sub2API → 星驰` 时，在 Magpie 中间件里修改请求体 `body.prompt_cache_key`，Sub2API 就会生成全新的上游 `session_id`，**能够真正重置星驰的“会话 100 次请求上限”**。
  - 如果绕过 Sub2API 直连星驰（`Codex → Magpie → 星驰`），经真实 Magpie 宿主验证：客户端传来的 `session_id` HTTP 头会被 Magpie **原样透传**（而 Magpie 中间件只能改 body，改不了 HTTP header）。如果星驰优先读 `session_id` 头，直连时改 `prompt_cache_key` 就不足以换会话。
  - 另外，Sub2API 的渠道粘性调度也会看 `prompt_cache_key` / `session_id`：换 key 不仅换会话计数，还会改变 Sub2API 把请求分给哪个渠道/账号的决策。

## 3. 外部渠道回环（`request_loop_detected` / `检测到循环`）
- **现象**：`检测到循环：请求从上游 ext-channel#XX（某域名）回环（HTTP 400，request_loop_detected，request id ...）`。
- **发生位置**：这个 400 **不是你本地 Sub2API 产生的，而是星驰（或它的上游中转站）返回的**。星驰本身是 Sub2API，它在配置上游时除了直连 OpenAI，还配置了一些外部 Sub2API 公益站作为渠道（在日志里表现为 `ext-channel#17`、`ext-channel#19`、`ext-channel#39`、`ext-channel#21`、`ext-channel#25`）。
- **成环过程**：
  `你的客户端 → 星驰 A → 星驰配置的外部公益站 B → 公益站 B 又调回星驰（或另一个互为上游的中转站）→ Sub2API 检测到请求来源标识/链路重复 → 返回 400 request_loop_detected`。
- **为什么重试没用反而更糟**：
  1. Codex 客户端收到 `400` 默认**直接终止回合**（因为 400 通常代表参数错误，不像 429/503 会自动重试）。
  2. 如果不换会话 key，粘性路由会把重试继续送到同一个坏外部渠道 `ext-channel#XX`。
  3. 上游返回的 `x-codex-turn-state` 头会把后续请求绑定到上一次的坏路由状态。
- **有效治理（已在星驰插件补丁实现）**：
  - 捕获错误体中包含 `request_loop_detected`、`loop detected`、`回环`、`检测到循环` 的响应。
  - 重试前：生成新的 UUID 写入 `session_id` / `session-id` 头、`body.prompt_cache_key`、`body.client_metadata.thread_id`（仅当原字段存在或为会话标识时）；**删除 `x-codex-turn-state` 头**。
  - 最多尝试 2~3 次不同新 key；若仍然回环（说明上游大面积回环），**返回 HTTP 503（`server_is_overloaded`）** 给上层网关，触发跨渠道切换，而不是把 400 抛给 Codex。

## 4. `USER_INACTIVE` 封禁机制与内容审核自动封（Sub2API 源码级）
Sub2API 将普通用户 `Status` 置为 `StatusDisabled` 只有两条路径：

1. **管理员手动封禁**：后台用户管理调用 `UserService.UpdateStatus`。
2. **内容审核自动封禁**（`content_moderation.go` 的 `applyFlaggedAccountSideEffects`）：
   - 配置项：`AutoBanEnabled`（默认 `true`）、`BanThreshold`（**默认 `10`**）、`ViolationWindowHours`（违规统计窗口小时数）。
   - 当账号在窗口期内累计被内容审核判定违规的次数 `count >= BanThreshold` 时，自动把 `users.status` 改为 `disabled`。
   - 审核检测项走外部 Moderation 接口：`harassment`、`hate`、`illicit`、`self-harm`、`sexual`、`violence` 等类别。
   - 触发后 Sub2API 会执行 `sendAccountDisabledEmail` 给账号注册邮箱发邮件，主题形如 **`[站点名] 账户已被禁用` / `Account Disabled`**；同时在数据库 `content_moderation_logs` 表记录命中的类别。
   - 解封方式：管理员在后台调用 `UnbanUser`（“内容审核 → 解封用户”）。

**如何在不发任何请求、不惊动站方的情况下判断自己是不是被内容审核自动封的？**
- **查每个小号的注册邮箱（包括垃圾邮件文件夹）**：看封禁当天是否收到 `账户已被禁用` / `Account Disabled` 邮件。
  - 收到了 → 大概率是内容审核 `BanThreshold=10` 自动封的（检查那段时间是不是跑了特殊提示词/越狱/安全类测试，或上游注入文本触发了审核）。
  - 没收到 → 大概率是站方管理员根据后台风控日志（脚本 UA、非官方客户端、异常并发、探活流量）手动批量禁用，或者是站方上游账号池连坐后的主动停号。

## 5. 为什么不建议在 Sub2API 内部魔改代码来挂星驰插件？
- Sub2API 是编译型 Go 程序，官方更新直接替换二进制/镜像。在 Sub2API 源码里加“星驰专用插件”会导致**一键更新覆盖、升级冲突或每次都要手动合并源码**。
- 而 Magpie（喜鹊）的中间件是独立的 JS 沙箱插件（`.middleware.js` + `.hooks.js`），与 Sub2API 进程完全解耦：
  - 挂在 Magpie 里既能被 Magpie 的路由统计、账号轮换、分组识别到，又不会碰 Sub2API 的一行代码。
  - 若需要 Sub2API 感知，只需把 Magpie 或星驰桥作为 Sub2API 的一个普通 OpenAI 渠道接入即可。