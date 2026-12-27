import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createBridgeServer } from "../src/adapter.mjs"
import { createContextGuard, windowIdentity } from "../src/context-guard.mjs"

const SENSITIVE_RE = /cyber_policy|deactivated_workspace|account_disabled|not allowed|insufficient dedicated balance|client_not_allowed|loop detected|ext-channel/i

function makeSseResponse(events) {
  const lines = []
  for (const ev of events) {
    if (ev.raw !== undefined) lines.push(`data: ${ev.raw}\n\n`)
    else lines.push(`${ev.event ? `event: ${ev.event}\n` : ""}data: ${JSON.stringify(ev.data)}\n\n`)
  }
  return Buffer.from(lines.join(""), "utf8")
}

async function startMockUpstream(handler) {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString("utf8")
    let body = null
    try { body = JSON.parse(raw) } catch {}
    const call = { url: req.url, headers: req.headers, body, raw, n: calls.length + 1 }
    calls.push(call)
    await handler(call, res)
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise((r) => server.close(r)),
  }
}

function respondOk(res, text = "OK", usageExtra = {}) {
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({
    id: "resp_ok",
    object: "response",
    status: "completed",
    model: "gpt-6.3-astra",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    output_text: text,
    usage: {
      input_tokens: 1200,
      output_tokens: 80,
      total_tokens: 1280,
      input_tokens_details: { cached_tokens: 900 },
      output_tokens_details: { reasoning_tokens: 30 },
      ...usageExtra,
    },
  }))
}

async function startBridge(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "xcb-real-"))
  const server = createBridgeServer({
    flushIntervalMs: 0,
    overrides: {
      stateDir: dir,
      coldTtfbMs: 1500,
      warmTtfbMs: 1500,
      hotTtfbMs: 1500,
      loopRetryDelayMs: 20,
      rateLimitRetryDelayMs: 40,
      rateLimitRetryDelaysMs: [40, 80, 120],
      maxRecoveryBudgetMs: 3000,
      perKeyQueueWaitMs: 50,
      compactionGuardEnabled: false,
      ...overrides,
    },
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((r) => server.close(r))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function postJson(url, body, extraHeaders = {}) {
  return fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer <redacted-key>",
      "content-type": "application/json",
      "user-agent": "codex_cli_rs/0.180.0",
      originator: "codex_cli_rs",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  })
}

test("R1: top-level bare loop_detected HTTP 400 retries same key with backoff, exhausts to 503 capacity-shed", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ code: "request_loop_detected", message: "loop detected: request looped back from upstream ext-channel#<n>(<domain>)" }))
  })
  const b = await startBridge({ baseUrl: mock.url, maxLoopRetries: 2 })
  t.after(async () => { await b.close(); await mock.close() })

  const r2 = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi again", stream: false })
  assert.equal(r2.status, 503)
  const j = await r2.json()
  assert.equal(j.error.code, "server_is_overloaded")
  assert.equal(r2.headers.get("x-xingchi-failover"), "upstream_loop_exhausted")
  assert.ok(!SENSITIVE_RE.test(JSON.stringify(j)), "no loop keywords leak to sub2api")
  assert.equal(mock.calls.length, 3, "initial + 2 loop retries on same key, no infinite storm")
  assert.equal(new Set(mock.calls.map((c) => c.headers.authorization)).size, 1)
})

test("R2: HTTP 200 application/json bare gateway_concurrency_limit becomes 503 capacity-shed (never 200 or 429)", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ code: "gateway_concurrency_limit", message: "Concurrency limit exceeded for user, please retry later (429: you can retry your request)" }))
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 503)
  assert.equal(r.headers.get("x-xingchi-failover"), "upstream_concurrency_limit")
  const j = await r.json()
  assert.equal(j.error.code, "server_is_overloaded")
  assert.ok(!SENSITIVE_RE.test(JSON.stringify(j)))
})

test("R3: HTTP 200 SSE empty prelude then failure (response.failed 503, bare billing JSON frame) never commits 200", async (t) => {
  const mode = { kind: "sse_failed" }
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r", status: "in_progress" } })}\n\n`)
    res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", summary: [] } })}\n\n`)
    res.write(`event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", content_index: 0, part: { type: "output_text", text: "" } })}\n\n`)
    await new Promise((r) => setTimeout(r, 30))
    if (mode.kind === "sse_failed") {
      res.end(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "r", status: "failed", error: { code: "server_error", message: "Service temporarily unavailable" } } })}\n\n`)
    } else {
      res.end(`data: {"code":"billing_service_error","message":"Billing service temporarily unavailable. Please retry later."}\n\n`)
    }
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })

  const r1 = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: true })
  assert.equal(r1.status, 503)
  assert.equal((await r1.json()).error.code, "server_is_overloaded")

  mode.kind = "bare_billing"
  const r2 = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: true })
  assert.equal(r2.status, 503)
  assert.equal((await r2.json()).error.code, "server_is_overloaded")
})

test("R4: upstream 401/402/403/balance errors never poison sub2api account state or leak trigger words", async (t) => {
  const cases = [
    { status: 401, code: "invalid_api_key", message: "Incorrect API key provided" },
    { status: 402, code: "insufficient_quota", message: "insufficient dedicated balance for this group" },
    { status: 403, code: "account_disabled", message: "account deactivated_workspace disabled" },
    { status: 403, code: "cyber_policy", message: "cyber_policy violation deactivated_workspace" },
    { status: 403, message: "insufficient dedicated balance for this group" },
  ]
  const state = { i: 0 }
  const mock = await startMockUpstream(async (call, res) => {
    const c = cases[state.i % cases.length]
    state.i++
    res.writeHead(c.status, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: c }))
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  for (let i = 0; i < cases.length; i++) {
    const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
    const text = await r.text()
    assert.equal(r.status, 503, `case ${i} must return 503 failover`)
    const j = JSON.parse(text)
    assert.equal(j.error.code, "server_is_overloaded")
    assert.ok(!SENSITIVE_RE.test(text), `case ${i} leaked sensitive trigger words: ${text}`)
  }
})

test("R5: Upstream rate limit exceeded (HTTP 429) waits briefly and retries same key once; continuous 429s return clean 429", async (t) => {
  const state = { failCount: 99, calls: 0 }
  const mock = await startMockUpstream(async (call, res) => {
    state.calls++
    if (state.calls <= state.failCount) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "2" })
      res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Upstream rate limit exceeded, please retry later" } }))
      return
    }
    respondOk(res, "recovered")
  })
  const b = await startBridge({ baseUrl: mock.url, rateLimitMode: "retry", routeRateLimitMaxRetries: 1, maxRateLimitRetries: 1, rateLimitRetryDelayMs: 40 })
  t.after(async () => { await b.close(); await mock.close() })

  state.failCount = 1
  state.calls = 0
  const r1 = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r1.status, 200)
  assert.equal((await r1.json()).output_text, "recovered")
  assert.equal(state.calls, 2, "1 short-wait retry recovers transient OpenAI RPM limit")

  state.failCount = 99
  state.calls = 0
  const r2 = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi2", stream: false })
  assert.equal(r2.status, 429)
  assert.equal(r2.headers.get("retry-after"), "2")
  const j2 = await r2.json()
  assert.equal(j2.error.code, "rate_limit_exceeded")
  assert.ok(!SENSITIVE_RE.test(JSON.stringify(j2)))
})

test("R6: route_rate_limit_exceeded 429 with Retry-After: 17 sheds via clean 429 Retry-After:2 (no same-key retry, triggers sub2api switch)", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "17" })
    res.end(JSON.stringify({ error: { code: "route_rate_limit_exceeded", message: "Rate limit exceeded for route, please retry later" } }))
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "2")
  assert.equal(mock.calls.length, 1, "route-level 429 must NOT retry same key locally")
})

test("R7: cache-hit-ratio <55% penalty switches key via clean 429 without retrying and soft-cools the penalized key", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(429, { "content-type": "application/json" })
    res.end(JSON.stringify({ code: "rate_limit_exceeded", message: "当前账号近期 GPT 缓存命中率过低（低于 55%），已暂停调度；窗口期过后自动恢复" }))
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 429)
  const j = await r.json()
  assert.equal(j.error.code, "rate_limit_exceeded")
  assert.equal(r.headers.get("x-xingchi-failover"), "cache_low_switch_key")
  assert.equal(r.headers.get("retry-after"), "2")
  assert.equal(mock.calls.length, 1)
})

test("R8: model alias mapping, service_tier filtering, ultra->max, and stable session_id across calls", async (t) => {
  const mock = await startMockUpstream(async (call, res) => respondOk(res))
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })

  await postJson(b.url, {
    model: "xingchi/gpt-6.3-astra",
    input: "hi",
    stream: false,
    service_tier: "auto",
    prompt_cache_key: "thread-alpha-123",
    reasoning: { effort: "ultra" },
  })
  assert.equal(mock.calls[0].body.model, "gpt-6.3-astra")
  assert.equal("service_tier" in mock.calls[0].body, false, "service_tier=auto stripped")
  assert.equal(mock.calls[0].body.reasoning.effort, "max")

  await postJson(b.url, {
    model: "gpt-6-astra",
    input: "hi",
    stream: false,
    service_tier: "priority",
    prompt_cache_key: "thread-alpha-123",
  }, { "x-codex-window-id": "win-1" })
  assert.equal(mock.calls[1].body.model, "gpt-6.3-astra")
  assert.equal(mock.calls[1].body.service_tier, "priority")
  assert.ok(mock.calls[1].headers["session_id"], "session_id header derived")
  assert.equal(mock.calls[0].headers.session_id, mock.calls[1].headers.session_id)
  assert.equal(mock.calls[1].headers["x-codex-window-id"], "win-1")
  assert.equal(mock.calls[1].body.prompt_cache_key, "thread-alpha-123", "prompt_cache_key preserved verbatim")

  await postJson(b.url, { model: "gpt-6.2-sol", input: "hi", stream: false })
  assert.equal(mock.calls[2].body.model, "gpt-6.1-sol")
})

test("R9: context guard triggers once at threshold, never mutates billed input/output/cached tokens, resets on window change", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    const isCompact = call.url.endsWith("/compact") || JSON.stringify(call.body.input).includes("CONTEXT CHECKPOINT COMPACTION")
    if (isCompact) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        id: "cmp_1", object: "response", status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Summary" }] }],
        usage: { input_tokens: 20000, output_tokens: 500, total_tokens: 20500 },
      }))
      return
    }
    respondOk(res)
  })
  const b = await startBridge({
    baseUrl: mock.url,
    compactionGuardEnabled: true,
    compactionRoundLimit: 3,
    compactionSignalTokens: 428451,
    compactionModels: ["gpt-6.3-astra"],
  })
  t.after(async () => { await b.close(); await mock.close() })

  const baseReq = () => ({
    model: "gpt-6.3-astra",
    input: [
      { role: "user", content: [{ type: "input_text", text: "first question" }] },
    ],
    prompt_cache_key: "guard-thread-1",
    client_metadata: { "x-codex-window-id": "w-1" },
    stream: false,
  })

  const u1 = await (await postJson(b.url, baseReq())).json()
  const u2 = await (await postJson(b.url, baseReq())).json()
  assert.equal(u1.usage.total_tokens, 1280, `u1 should not signal: ${JSON.stringify(u1.usage)}`)
  assert.equal(u2.usage.total_tokens, 1280, `u2 should not signal: ${JSON.stringify(u2.usage)}`)

  const r3 = await postJson(b.url, baseReq())
  assert.equal(r3.headers.get("x-xingchi-context-signal"), "compaction")
  const u3 = (await r3.json()).usage
  assert.equal(u3.total_tokens, 428451)
  assert.equal(u3.input_tokens, 1200)
  assert.equal(u3.output_tokens, 80)
  assert.equal(u3.input_tokens_details.cached_tokens, 900)
  assert.equal(u3.output_tokens_details.reasoning_tokens, undefined)

  const nextWin = baseReq()
  nextWin.prompt_cache_key = "guard-thread-1-w2"
  nextWin.client_metadata["x-codex-window-id"] = "w-2"
  const r4 = await postJson(b.url, nextWin)
  assert.equal(r4.headers.get("x-xingchi-context-signal"), null)
  assert.equal((await r4.json()).usage.total_tokens, 1280)

  const r5 = await postJson(b.url, baseReq())
  assert.equal(r5.headers.get("x-xingchi-context-signal"), null, "edge-triggered once per window, never repeats on every turn")

  const rc = await fetch(`${b.url}/v1/responses/compact`, {
    method: "POST",
    headers: { authorization: "Bearer <redacted-key>", "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.3-astra",
      input: [{ role: "user", content: [{ type: "input_text", text: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize." }] }],
      prompt_cache_key: "guard-thread-1",
      stream: false,
    }),
  })
  assert.equal(rc.status, 200)
  const cj = await rc.json()
  assert.equal(cj.usage.total_tokens, 20500)
  const lastCall = mock.calls[mock.calls.length - 1]
  assert.equal(lastCall.url, "/v1/responses/compact")
  assert.equal(lastCall.headers.accept, "application/json")
})

test("R10: streaming signal transformer handles chunked response.completed frames losslessly", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    const full = makeSseResponse([
      { event: "response.created", data: { type: "response.created", response: { id: "r1", status: "in_progress" } } },
      { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Hello 世界 🚀" } },
      {
        event: "response.completed",
        data: {
          type: "response.completed",
          response: {
            id: "r1", status: "completed",
            usage: { input_tokens: 5000, output_tokens: 200, total_tokens: 5200, input_tokens_details: { cached_tokens: 4000 }, output_tokens_details: { reasoning_tokens: 100 } },
          },
        },
      },
    ]).toString("utf8")
    const bytes = Buffer.from(full, "utf8")
    for (let i = 0; i < bytes.length; i += 7) {
      res.write(bytes.subarray(i, Math.min(bytes.length, i + 7)))
      await new Promise((r) => setTimeout(r, 2))
    }
    res.end()
  })
  const b = await startBridge({
    baseUrl: mock.url,
    compactionGuardEnabled: true,
    compactionRoundLimit: 2,
    compactionSignalTokens: 428451,
    compactionModels: ["gpt-6.3-astra"],
  })
  t.after(async () => { await b.close(); await mock.close() })

  const reqBody = (n) => ({
    model: "gpt-6.3-astra",
    input: [
      { role: "user", content: [{ type: "input_text", text: `turn ${n}` }] },
    ],
    prompt_cache_key: "stream-guard-thread",
    client_metadata: { "x-codex-window-id": "sw-1" },
    stream: true,
  })

  const r1 = await postJson(b.url, reqBody(1))
  assert.equal(r1.status, 200)
  assert.ok((await r1.text()).includes('"total_tokens":5200'))

  const r2 = await postJson(b.url, reqBody(2))
  assert.equal(r2.status, 200)
  assert.equal(r2.headers.get("x-xingchi-context-signal"), "compaction")
  const text2 = await r2.text()
  assert.ok(text2.includes("Hello 世界 🚀"), "UTF8 multi-byte text survived arbitrary chunk splitting")
  const completedLine = text2.split("\n").find((l) => l.startsWith("data:") && l.includes("response.completed"))
  const parsed = JSON.parse(completedLine.slice(5).trim())
  assert.equal(parsed.response.usage.total_tokens, 428451)
  assert.equal(parsed.response.usage.input_tokens, 5000)
  assert.equal(parsed.response.usage.output_tokens, 200)
  assert.equal(parsed.response.usage.input_tokens_details.cached_tokens, 4000)
  assert.equal(parsed.response.usage.output_tokens_details.reasoning_tokens, undefined)
})

test("R11: turn limit on compaction packs history while preserving final COMPACTION_PROMPT verbatim", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    const users = call.body.input.filter((i) => i.role === "user")
    const models = call.body.input.filter((i) => i.role === "assistant" || i.type === "reasoning")
    if (models.length >= 100 || users.length > 95) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({
        error: {
          code: "session_turn_limit_exceeded",
          message: "当前会话模型已回复 105 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续。",
        },
      }))
      return
    }
    respondOk(res, "compaction summary generated")
  })
  const b = await startBridge({ baseUrl: mock.url, presetModelTurns: 0 })
  t.after(async () => { await b.close(); await mock.close() })

  const input = []
  for (let i = 0; i < 95; i++) {
    input.push({ role: "user", content: [{ type: "input_text", text: `User task ${i}` }] })
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: `Assistant reply ${i}` }] })
  }
  const compactPrompt = "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize the conversation so far."
  input.push({ role: "user", content: [{ type: "input_text", text: compactPrompt }] })

  const r = await postJson(b.url, { model: "gpt-6.3-astra", input, stream: false })
  const rawText = await r.text()
  assert.equal(r.status, 200, `expected packing retry to succeed, got ${r.status}: ${rawText.slice(0, 300)}`)
  assert.equal(JSON.parse(rawText).output_text, "compaction summary generated")
  assert.ok(mock.calls.length >= 2, "must have retried with packed history")
  const lastInput = mock.calls[mock.calls.length - 1].body.input
  const lastUser = [...lastInput].reverse().find((i) => i.role === "user")
  const texts = Array.isArray(lastUser.content) ? lastUser.content.map((p) => p.text || "").join("\n") : String(lastUser.content)
  assert.ok(texts.includes(compactPrompt), "final compaction prompt survived packing")
})

test("R12: session 100-request hard cap is NOT retried and returns context_length_exceeded so Codex auto-compacts (bound to session, switching keys hits same cap)", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { code: "session_request_limit", message: "当前会话已达到 100 次请求上限，请新开一个会话后继续（Codex 输入 /new）。This session has reached the limit of 100 requests." } }))
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 400)
  const j = await r.json()
  assert.equal(j.error.code, "context_length_exceeded")
  assert.equal(mock.calls.length, 1)
})

test("R13: per-key concurrency gate sheds excess load with 503 (bridge_key_slot_busy) instead of queueing into Xingchi 30s wall", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    await new Promise((r) => setTimeout(r, 250))
    respondOk(res)
  })
  const b = await startBridge({ baseUrl: mock.url, perKeyMaxInFlight: 1, perKeyQueueWaitMs: 40 })
  t.after(async () => { await b.close(); await mock.close() })

  const p1 = postJson(b.url, { model: "gpt-6.3-astra", input: "slow1", stream: false })
  await new Promise((r) => setTimeout(r, 30))
  const r2 = await postJson(b.url, { model: "gpt-6.3-astra", input: "slow2", stream: false })
  assert.equal(r2.status, 503)
  assert.equal(r2.headers.get("x-xingchi-failover"), "bridge_key_slot_busy")
  const r1 = await p1
  assert.equal(r1.status, 200)
  assert.equal(mock.calls.length, 1, "shed request never hit upstream")
})

test("R14: context guard unit — windowIdentity ignores API key so cross-key failover keeps round count", () => {
  const body = { model: "gpt-6.3-astra", prompt_cache_key: "pk-1", input: [{ role: "user", content: "a" }] }
  assert.equal(windowIdentity(body, "gpt-6.3-astra", "keyA"), windowIdentity(body, "gpt-6.3-astra", "keyB"))

  const dir = mkdtempSync(join(tmpdir(), "xcb-guard-unit-"))
  try {
    const guard = createContextGuard({ stateDir: dir, flushIntervalMs: 0 })
    let triggeredCount = 0
    for (let i = 0; i < 6; i++) {
      const st = guard.observeRequest(body, "gpt-6.3-astra", `key-${i}`, "/v1/responses", 3)
      if (guard.shouldSignal(st, 3)) triggeredCount++
    }
    assert.equal(triggeredCount, 1, "exactly one compaction signal across 6 requests and 6 key switches")
    guard.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R15: per-model compaction signal thresholds exceed Codex auto-compact limits without touching billed tokens", async (t) => {
  const mock = await startMockUpstream(async (call, res) => respondOk(res))
  const b = await startBridge({
    baseUrl: mock.url,
    compactionGuardEnabled: true,
    compactionRoundLimit: 1,
    compactionModels: ["gpt-6.3-astra", "gpt-6.1-sol"],
  })
  t.after(async () => { await b.close(); await mock.close() })

  const ra = await postJson(b.url, { model: "gpt-6.3-astra", input: "a", stream: false, prompt_cache_key: "pa" })
  const ua = (await ra.json()).usage
  assert.equal(ua.total_tokens, 252001, "astra signal 252001 is strictly between 0.90*272000=244800 and 0.95*272000=258400")
  assert.ok(ua.total_tokens > 272000 * 0.90 && ua.total_tokens < 272000 * 0.95)
  assert.equal(ua.input_tokens, 1200)
  assert.equal(ua.output_tokens, 80)

  const rs = await postJson(b.url, { model: "gpt-6.1-sol", input: "s", stream: false, prompt_cache_key: "ps" })
  const us = (await rs.json()).usage
  assert.equal(us.total_tokens, 465001, "sol signal 465001 is strictly between 0.90*500000=450000 and 0.95*500000=475000")
  assert.ok(us.total_tokens > 500000 * 0.90 && us.total_tokens < 500000 * 0.95)
  assert.equal(us.input_tokens, 1200)
  assert.equal(us.output_tokens, 80)
})

test("R16: '10 requests at once ... queue none' converts to 503 capacity-shed (switch key) instead of 429", async (t) => {
  const mock = await startMockUpstream(async (call, res) => {
    res.writeHead(429, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "10 requests at once is its limit, all in use, and it is set to queue none; try again shortly" } }))
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 503)
  assert.equal(r.headers.get("x-xingchi-failover"), "upstream_key_slots_full")
  assert.equal((await r.json()).error.code, "server_is_overloaded")
  assert.equal(mock.calls.length, 1)
})

test("R17: progressive same-key backoff for Upstream rate limit exceeded uses 3-step schedule and recovers", async (t) => {
  const state = { calls: 0 }
  const mock = await startMockUpstream(async (call, res) => {
    state.calls++
    if (state.calls <= 2) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Upstream rate limit exceeded, please retry later" } }))
      return
    }
    respondOk(res, "after 2 backoffs")
  })
  const b = await startBridge({ baseUrl: mock.url, rateLimitMode: "retry", maxRateLimitRetries: 3, rateLimitRetryDelaysMs: [30, 60, 120] })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).output_text, "after 2 backoffs")
  assert.equal(state.calls, 3)
})
