# 星驰（Xingchi）完整研究与工程存档（已脱敏）

> 本目录汇总了 2026-12-26 ~ 2026-12-27 期间关于星驰公益站的所有探测、统计、桥接实验、插件/中间件开发与故障复盘成果。
> **隐私声明**：本目录**不含**任何真实邮箱、账号密码、API key、Token、个人本地用户名/路径、服务器公网 IP、会话 ID、外部渠道域名或精确到秒的时间戳。所有账号统一以 `<账号A>`、`account-001` 等无哈希代号表示，映射关系已销毁、不可反推。

## 目录索引

### 深度文档（`docs/`）
1. **`01-SESSION-TIMELINE.zh-CN.md`** —— 从“Pro 模型被限制”到“星驰账号全被停用”的完整经过与因果链复盘（含诚实复盘哪些操作触发了上游风控）。
2. **`02-ARCHITECTURE-AND-LIMITS.zh-CN.md`** —— 星驰底层架构（Sub2API 同源）与全部已知规则：双 100 墙、55% 缓存命中率惩罚、并发与队列、客户端白名单、模型与上下文窗口、倍率与抽奖。
3. **`03-ERROR-CATALOG.zh-CN.md`** —— **全量报错字典**（92,700 条真实记录归类）：每个报错的 HTTP 状态、`upstream_status`、`err_type`、P50/P90 耗时、根因与正确处理姿势（重试/换号/冷却/绝不重试）。
4. **`04-SUB2API-AND-LOOP.zh-CN.md`** —— Sub2API 侧专题：为什么 Pro 会出现“模型限制”（429 触发模型级 `temp_unschedulable`）、`ext-channel` 回环（`request_loop_detected`）成因与治理、`prompt_cache_key` 与上游 `session_id` 的关系、`USER_INACTIVE` 封禁原理与内容审核自动封（默认阈值 10 次）。
5. **`05-LESSONS-AND-DOS-DONTS.zh-CN.md`** —— 血泪教训与“红线清单”（哪些行为会害号、哪些“优化”看似有用实则致命）。

### 数据与脚本（`data/`）
- `xingchi-deep-stats-redacted.json`：92,700 条记录的深度统计（HTTP 状态分布、上游真实状态分布、`err_type` 分布、端点分布、`tier_served` 对比、TTFT 分位、token 缓存率分位、按模型统计、TOP 60 错误模板含耗时与频次）。
- `xingchi-summary-findings-redacted.json`：早期汇总统计（延迟分位、双 100 墙细分、缓存惩罚冷却时长、并发限制、重试穿透成功率分布）。
- `xingchi-groups-redacted.json`：Magpie 锁定星驰特定分组的配置文件结构（`xingchi-groups.json` 脱敏示意）。
- `xingchi-lottery-window-redacted.json`：星驰转盘抽奖/签到窗口的状态结构（脱敏）。
- `analyze_xingchi_findings.cjs`、`extract_deep_stats.cjs`、`check_effort.cjs`：离线日志分析脚本（仅读取本地 Magpie `usage.jsonl` / `usage-archive/*.gz`，**绝不联网**）。

### 代码快照（`artifacts/`）
- `xingchi-bridge-v2.3.0/`：曾部署在 Sub2API 外侧的星驰桥接中间层完整源码与测试（Node.js，零第三方运行时依赖）。
  - **注意（为什么已停用拆除）**：该桥内置了 `dead_key_probe`（对死号定时探活）和 `priority-sync`（定时改 Sub2API 优先级），在长周期无人值守下产生了高频非业务请求，是本次风控诱因之一。若仅作参考，请先阅读 `docs/05-LESSONS-AND-DOS-DONTS.zh-CN.md`。
- `magpie-save-xingchi-100-v0.2.0/`：优化后的 Magpie 网关中间件（已更新到本机喜鹊，默认关闭）。
  - **保留原版内容，不修改 `effort` / `service_tier`**；只叠加无损历史打包、会话世代 `prompt_cache_key` 轮换、compact 防 105 轮/100 次卡死、按模型压缩信号映射、被动上限学习与状态文件自愈。
- `magpie-plugin-xingchi-local-patched/`：本机星驰插件打过补丁后的完整源码快照（与仓库主分支补丁一致）。