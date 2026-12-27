# 本地定制补丁说明（基于 2228293026/magpie-plugin-xingchi @ 20763ed）

本仓库是上游 `2228293026/magpie-plugin-xingchi`（提交 `20763ed`）的个人维护分支，
上游 MIT License 保持不变。补丁解决的是日常使用中暴露出的路由回环卡死、401 误标登录失效、
停用号串行拖慢整个请求的问题。

## 补丁内容

1. **回环（`request_loop_detected` / `loop detected`）逃逸**
   - 命中上游回环错误时重试派生新的 `session_id` / `prompt_cache_key`，并剥离 `x-codex-turn-state`，
     跳出上游外部渠道（如 `ext-channel#*`）的粘性坏节点；
   - 回环重试预算耗尽后不再返回会终止 Codex 回合的 400，而是返回可重试的 `503 server_is_overloaded`。
2. **`401 USER_INACTIVE` 本地短熔断（不探活）**
   - 上游返回 `USER_INACTIVE` 后，按凭据哈希做 90~110s 本地熔断（其它硬性 401 冷却 10 分钟），
     熔断期内直接 0ms 返回标准 401 交给宿主换号，到期或成功一次立即放行，**绝不主动向上游发探活请求**。
3. **防止 401 被喜鹊误标为 `lapsed`（登录失效）**
   - 非真正密钥失效的 401 响应统一附带 `x-magpie-sign-in: kept`，避免宿主触发 Turnstile 网页续期或把账号踢出候选池；
   - `usage` 查询遇到 `USER_INACTIVE` 时返回干净的状态说明（不带 `error`/`signIn`），用于清除已有的误标 `lapsed` 状态。
4. **签到/刷新会话返回 `signIn: "kept"`**
   - 面板会话刷新失败或签到异常时保留网关 API key 登录状态，不因面板网页会话过期而连带废掉 API key。

## 验证

- 使用 Bun 1.5.0 运行全部测试：**348 pass / 0 fail**。
- 注意：测试文件使用了 `bun:test` 与 `bun:` 模块，请使用 Bun 执行 `bun test`（Node 无法直接运行）。

## 安装与防覆盖

```sh
magpie plugin add github:daniei-chen/magpie-plugin-xingchi
```

安装后建议关闭该插件的自动更新（`autoUpdate: off`），避免被上游新版本覆盖补丁。