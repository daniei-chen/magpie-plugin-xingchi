import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { classifyStreamEvent, decidePreflightAction, extractFailureShape, planTurnLimitLearning } from "../src/upstream-classify.mjs"
import { createPoolStats } from "../src/pool-stats.mjs"
import { createConfig } from "../src/config.mjs"

test("config defaults are production-safe and clamps out-of-range values", () => {
  const c = createConfig({})
  assert.equal(c.baseUrl, "https://api.xingchiapi.com/v1")
  assert.equal(c.presetModelTurns, 100)
  assert.ok(c.coldTtfbMs < c.hotTtfbMs)
  assert.equal(c.turnLimitCacheEnabled, true)
  const bad = createConfig({ XINGCHI_COLD_TTFB_MS: "abc", XINGCHI_PRESET_MODEL_TURNS: "-5", XINGCHI_MAX_IN_FLIGHT: "999999" })
  assert.equal(bad.coldTtfbMs, c.coldTtfbMs)
  assert.equal(bad.presetModelTurns, c.presetModelTurns)
  assert.equal(bad.maxInFlight, c.maxInFlight)
})

test("extractFailureShape classifies auth/billing/loop/rate/permanent accurately", () => {
  const auth = extractFailureShape({ error: { code: "api_key_auth_overloaded", message: "API key authentication is temporarily unavailable" } }, 503)
  assert.equal(decidePreflightAction(auth).bridgeCode, "upstream_auth_overloaded")

  const bill = extractFailureShape({ error: { code: "billing_service_error", message: "Billing service temporarily unavailable" } }, 503)
  assert.equal(decidePreflightAction(bill).bridgeCode, "upstream_billing_unavailable")

  const rl = extractFailureShape({ detail: "Rate limit exceeded", error: { code: "route_rate_limit_exceeded", message: "Rate limit exceeded" } }, 429)
  assert.equal(decidePreflightAction(rl).action, "retry_rate_limit")
  assert.equal(decidePreflightAction(rl, { rateLimitMode: "failover" }).action, "passthrough")
  assert.equal(decidePreflightAction(rl, { rateLimitMode: "retry" }).action, "retry_rate_limit")
  assert.equal(decidePreflightAction(rl, { rateLimitMode: "failover" }).status, 429)

  const clientRej = extractFailureShape({ error: { code: "client_not_allowed", message: "仅支持最新交互式官方编程客户端" } }, 403)
  assert.equal(decidePreflightAction(clientRej, { uaRetried: false }).action, "retry_ua")
  // After UA fallback also fails, never leak raw 403 to Sub2API (avoids
  // upstream_disable / temp_unsched rules) — emit capacity-shed 503 to switch keys.
  assert.equal(decidePreflightAction(clientRej, { uaRetried: true }).action, "failover_503")

  const nonInteractive = extractFailureShape({ error: { code: "client_not_allowed", message: "不支持无头批处理（codex exec）" } }, 403)
  assert.equal(decidePreflightAction(nonInteractive).action, "passthrough")
  assert.equal(decidePreflightAction(nonInteractive).status, 400)

  const turn = extractFailureShape({ error: { code: "session_turn_limit_exceeded", message: "当前会话已满 20 轮对话" } }, 400)
  assert.equal(decidePreflightAction(turn, { canPack: true }).action, "retry_turn")
  // If packing is NOT possible, turn limit falls through as 400, never retried
  assert.equal(decidePreflightAction(turn, { canPack: false }).action, "passthrough")

  const loop = extractFailureShape({ error: { code: "loop_detected", message: "loop detected" } }, 502)
  assert.equal(decidePreflightAction(loop, { isRetrySafe: true }).action, "retry_loop")
  assert.equal(decidePreflightAction(loop, { isRetrySafe: false }).action, "failover_503")
})

test("planTurnLimitLearning backs off model limits conservatively", () => {
  const p1 = planTurnLimitLearning({ metric: "model", limit: 100 }, 130)
  assert.deepEqual(p1, { metric: "model", limit: 95 })
  const p2 = planTurnLimitLearning({ metric: "model", rejectedAt: 105 }, 110)
  assert.equal(p2.metric, "model")
  assert.ok(p2.limit < 110 && p2.limit > 40)
  assert.equal(planTurnLimitLearning({ metric: "model", limit: 100 }, 50), null, "Do not pack if already under limit")
  const p3 = planTurnLimitLearning({ metric: "user", limit: 20 }, 100)
  assert.deepEqual(p3, { metric: "user", limit: 20 })
})

test("classifyStreamEvent buffers prelude, commits on real delta/tool/response.completed", () => {
  const mk = (type, extra = {}) => ({ type, json: { type, ...extra }, data: JSON.stringify({ type, ...extra }) })
  assert.equal(classifyStreamEvent(mk("response.created")), "prelude")
  assert.equal(classifyStreamEvent(mk("response.in_progress")), "prelude")
  assert.equal(classifyStreamEvent(mk("response.output_item.added", { item: { type: "message", content: [] } })), "prelude")
  assert.equal(classifyStreamEvent(mk("response.content_part.added", { part: { type: "output_text", text: "" } })), "prelude")
  assert.equal(classifyStreamEvent(mk("response.reasoning_summary_text.delta", { delta: "思考中" })), "real_output")
  assert.equal(classifyStreamEvent(mk("response.output_text.delta", { delta: "Hi" })), "real_output")
  assert.equal(classifyStreamEvent(mk("response.function_call_arguments.delta", { delta: "{\"a\":" })), "real_output")
  assert.equal(classifyStreamEvent(mk("response.output_item.added", { item: { type: "function_call", name: "bash" } })), "prelude", "empty function_call arguments stay prelude (matches sub2api firstOutputStage)")
  assert.equal(classifyStreamEvent(mk("response.output_item.added", { item: { type: "function_call", name: "bash", arguments: "{\"cmd\"" } })), "real_output")
  assert.equal(classifyStreamEvent(mk("response.completed")), "terminal_ok")
})

test("pool-stats tracks md5 only, computes hot/warm/cold temperature and priority scores", () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-stats-test-"))
  try {
    const ps = createPoolStats(dir, { flushIntervalMs: 0 })
    const fp1 = "a".repeat(32)
    const fp2 = "b".repeat(32)
    assert.equal(ps.temperature(fp1).tier, "cold")
    ps.startAttempt(fp1)
    ps.recordCommit(fp1, 4500)
    assert.equal(ps.temperature(fp1).tier, "hot")
    ps.recordPreflightFailure(fp1, "rate_limit", 429)
    // 429 only sets lastRateLimitAt, does NOT make key cold!
    assert.equal(ps.temperature(fp1).tier, "hot")
    ps.recordPreflightFailure(fp2, "upstream_5xx", 503)
    const rank = ps.ranking()
    assert.ok(rank[0].score >= rank[1].score)
    ps.flushSync()
    const ps2 = createPoolStats(dir, { flushIntervalMs: 0 })
    assert.equal(ps2.get(fp1).ok, 1)
    assert.equal(ps2.temperature(fp1).tier, "hot")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
