import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { createBridgeServer } from "../src/adapter.mjs"
import { createKeyHealth } from "../src/key-health.mjs"
import { decidePreflightAction, extractFailureShape, buildCapacityShedBody } from "../src/upstream-classify.mjs"
import { normalizeResponsesObject } from "../src/normalize.mjs"

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "xcb-v23-"))
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve))
}

async function startHarness({ mockHandler, overrides = {} }) {
  const calls = []
  const upstream = http.createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : null
    calls.push({ url: req.url, headers: req.headers, body })
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-6.3-astra" }] }))
      return
    }
    await mockHandler(req, res, body, calls.length)
  })
  const upstreamPort = await listen(upstream)
  const stateDir = makeTempDir()
  const bridge = createBridgeServer({
    overrides: {
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      stateDir,
      sub2apiSyncEnabled: false,
      deadKeyProbeEnabled: false,
      coldTtfbMs: 2000,
      warmTtfbMs: 2000,
      hotTtfbMs: 2000,
      preflightBudgetMs: 300,
      maxRecoveryBudgetMs: 3000,
      transientRetryDelaysMs: [30, 50, 80],
      maxTransientRetries: 3,
      maxStallRetries: 1,
      streamIdleTimeoutMs: 400,
      ...overrides,
    },
  })
  const bridgePort = await listen(bridge)
  return {
    calls,
    bridge,
    url: `http://127.0.0.1:${bridgePort}`,
    async close() {
      await closeServer(bridge)
      await closeServer(upstream)
      rmSync(stateDir, { recursive: true, force: true })
    },
  }
}

async function post(url, body, headers = {}) {
  const r = await fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer <redacted-key>",
      "content-type": "application/json",
      "user-agent": "codex_cli_rs/0.180.0",
      originator: "codex_cli_rs",
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const text = await r.text()
  return { status: r.status, headers: r.headers, text, json: (() => { try { return JSON.parse(text) } catch { return null } })() }
}

function sse(obj, eventName) {
  const t = eventName || obj.type || "message"
  return `event: ${t}\ndata: ${JSON.stringify(obj)}\n\n`
}

function respondOkStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream" })
  res.write(sse({ type: "response.created", response: { id: "r1", status: "in_progress" } }))
  res.write(sse({ type: "response.output_text.delta", delta: "ok" }))
  res.end(sse({ type: "response.completed", response: { id: "r1", status: "completed", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } }))
}

// 1:1 mirror of Sub2API v0.2.28 service/openai_gateway_upstream_errors.go
function simulateSub2ApiFailoverOnBridgeResponse(status, headersObj, bodyBuf) {
  const headers = new Map(Object.entries(headersObj).map(([k, v]) => [k.toLowerCase(), String(v)]))
  const text = bodyBuf.toString("utf8")
  let json = null
  try { json = JSON.parse(text) } catch {}
  const upstreamMsg = String(json?.error?.message || json?.message || "")
  const lowerMsg = upstreamMsg.toLowerCase()
  const isShedMsg = lowerMsg.includes("server is overloaded") || lowerMsg.includes("servers are overloaded")
  const code = String(json?.error?.code || "")
  const requestScopedCapacity = code === "server_is_overloaded" || code === "slow_down" || isShedMsg || (!json && isShedMsg)

  const raRaw = headers.get("retry-after") || json?.error?.headers?.["retry-after"] || ""
  const raSec = Number(raRaw)
  const upstreamRetryAfter = Number.isFinite(raSec) && raSec > 0 ? raSec : 0
  const capacitySameAccountRetry = requestScopedCapacity && (upstreamRetryAfter <= 0 || upstreamRetryAfter <= 8)
  const poolModeRetryable = false
  const retryableOnSameAccount = poolModeRetryable || capacitySameAccountRetry
  const accountPenalized = !requestScopedCapacity
  return {
    requestScopedCapacity,
    retryableOnSameAccount,
    accountPenalized,
    finalCodexErrorCode: requestScopedCapacity ? "server_error" : "upstream_error",
  }
}

test("V23-1: bridge failover_503 responses are zero-penalty, non-sticky capacity sheds (Sub2API contract simulation)", async (t) => {
  const h = await startHarness({
    overrides: { maxTransientRetries: 2, transientRetryDelaysMs: [20, 30], maxRecoveryBudgetMs: 5000, nonStreamTimeoutMs: 2000 },
    mockHandler: (req, res) => {
      res.writeHead(503, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "Service temporarily unavailable", type: "api_error" } }))
    },
  })
  t.after(h.close)
  const r = await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 503)
  const sim = simulateSub2ApiFailoverOnBridgeResponse(r.status, Object.fromEntries(r.headers), Buffer.from(r.text))
  assert.equal(sim.requestScopedCapacity, true)
  assert.equal(sim.accountPenalized, false)
  assert.equal(sim.retryableOnSameAccount, false, "Retry-After: 9 must disable same-account retry so Sub2API switches immediately")
  assert.equal(sim.finalCodexErrorCode, "server_error")
  assert.ok(h.calls.length >= 3, `bridge should punch through upstream 503s on same key before shedding (got ${h.calls.length})`)

  for (const code of ["upstream_client_check_failed", "upstream_model_channel_unavailable"]) {
    const body = JSON.stringify(buildCapacityShedBody(code))
    const s = simulateSub2ApiFailoverOnBridgeResponse(503, { "retry-after": "9" }, Buffer.from(body))
    assert.equal(s.accountPenalized, false)
    assert.equal(s.retryableOnSameAccount, false)
  }
})

test("V23-2: side-effect tools (web_search) never replayed on pre-output 503, shed cleanly instead", async (t) => {
  const h = await startHarness({
    mockHandler: (req, res) => {
      res.writeHead(503, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "Service temporarily unavailable", type: "api_error" } }))
    },
  })
  t.after(h.close)
  const r = await post(h.url, { model: "gpt-6.3-astra", input: "search", stream: false, tools: [{ type: "web_search" }] })
  assert.equal(r.status, 503)
  assert.equal(h.calls.length, 1)
  const sim = simulateSub2ApiFailoverOnBridgeResponse(r.status, Object.fromEntries(r.headers), Buffer.from(r.text))
  assert.equal(sim.accountPenalized, false)
  assert.equal(sim.retryableOnSameAccount, false)
})

test("V23-3: upstream access forbidden (HTTP 403 or 502 body) is treated as channel fault, not key ban", async (t) => {
  let mode = "recover"
  const h = await startHarness({
    mockHandler: (req, res, body, n) => {
      if (mode === "recover" && n <= 2) {
        res.writeHead(403, { "content-type": "application/json" })
        res.end(JSON.stringify({ code: "upstream_error", message: "Upstream access forbidden, please contact support" }))
        return
      }
      if (mode === "persist") {
        res.writeHead(502, { "content-type": "application/json" })
        res.end(JSON.stringify({ code: "upstream_error", message: "Upstream access forbidden, please contact support" }))
        return
      }
      respondOkStream(res)
    },
  })
  t.after(h.close)

  const r1 = await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r1.status, 200, "Upstream access forbidden should retry briefly and recover on another channel")
  assert.equal(h.calls.length, 3)

  mode = "persist"
  const beforeCalls = h.calls.length
  const r2 = await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r2.status, 503, "exhausted channel forbidden must NOT leak 403 to Sub2API")
  assert.ok(h.calls.length - beforeCalls >= 2, "should attempt same-key transient retries before giving up")
  const sim = simulateSub2ApiFailoverOnBridgeResponse(r2.status, Object.fromEntries(r2.headers), Buffer.from(r2.text))
  assert.equal(sim.accountPenalized, false)
  assert.equal(sim.retryableOnSameAccount, false)
})

test("V23-4: key-health releaseHalfOpenLease shrinks zombie lease without shortening real bans or clear successes", () => {
  const dir = makeTempDir()
  try {
    const kh = createKeyHealth({ stateDir: dir, deadCooldownMs: 600_000, deadMaxCooldownMs: 1_800_000, flushIntervalMs: 0 })
    const fp = "b".repeat(32)
    const t0 = 1_000_000
    kh.markDead(fp, "USER_INACTIVE", t0)
    const probes = new Set()
    assert.equal(kh.check(fp, t0 + 601_000, probes), "half_open")
    kh.releaseHalfOpenLease(fp, probes, t0 + 602_000, 15_000)
    assert.equal(probes.size, 0)
    assert.equal(kh.peek(fp, t0 + 602_100), "dead")
    assert.equal(kh.peek(fp, t0 + 602_000 + 15_100), "half_open_due")

    kh.check(fp, t0 + 602_000 + 16_000, probes)
    kh.markDead(fp, "USER_INACTIVE", t0 + 602_010)
    kh.releaseHalfOpenLease(fp, probes, t0 + 602_011, 15_000)
    const snap = kh.snapshot(t0 + 602_012)
    assert.ok(snap[fp].deadUntil - (t0 + 602_012) >= 599_000, "real dead-key cooldown must not be shortened")
    kh.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("V23-5: half-open failure over HTTP releases zombie 120s lease down to <=15s so key can be retried soon", async (t) => {
  const crypto = await import("node:crypto")
  const realMd5 = crypto.createHash("md5").update("<redacted-key>").digest("hex")
  const h = await startHarness({
    overrides: { maxTransientRetries: 0, maxStallRetries: 0, deadKeyCooldownMs: 100, deadKeyMaxCooldownMs: 1000 },
    mockHandler: (req, res) => {
      res.writeHead(503, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "Service temporarily unavailable" } }))
    },
  })
  t.after(h.close)
  h.bridge.__health.keyHealth.markDead(realMd5, "USER_INACTIVE")
  await new Promise((r) => setTimeout(r, 180))
  assert.equal(h.bridge.__health.keyHealth.peek(realMd5), "half_open_due")

  await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  const after = h.bridge.__health.keyHealth.snapshot(Date.now())
  assert.ok(after[realMd5].deadUntil - Date.now() <= 16_000, `expected <=16s bounded quarantine, got ${after[realMd5].deadUntil - Date.now()}ms`)
  assert.ok(after[realMd5].deadUntil - Date.now() >= 10_000)
})

test("V23-6: preflight stall triggers same-key redraw with affinity rotation while keeping installation-id stable", async (t) => {
  const h = await startHarness({
    overrides: { preflightBudgetMs: 120, maxStallRetries: 2, maxRecoveryBudgetMs: 5000 },
    mockHandler: (req, res, body, n) => {
      if (n <= 2) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(sse({ type: "response.created", response: { id: "r" + n, status: "in_progress" } }))
        setTimeout(() => { try { res.destroy() } catch {} }, 600)
        return
      }
      respondOkStream(res)
    },
  })
  t.after(h.close)
  const r = await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: true, prompt_cache_key: "session-stable-1" })
  assert.equal(r.status, 200)
  assert.equal(h.calls.length, 3)
  assert.equal(h.calls[0].body.prompt_cache_key, "session-stable-1")
  assert.notEqual(h.calls[1].body.prompt_cache_key, "session-stable-1")
  assert.equal(h.calls[0].headers["x-codex-installation-id"], h.calls[1].headers["x-codex-installation-id"])
  assert.equal(h.calls[0].headers["x-codex-installation-id"], h.calls[2].headers["x-codex-installation-id"])
  for (const c of h.calls) {
    assert.match(c.headers["user-agent"], /^codex_cli_rs\//)
    assert.equal(c.headers.originator, "codex_cli_rs")
    assert.equal(c.headers["x-stainless-lang"], undefined)
  }
})

test("V23-7: response.completed split across arbitrary TCP chunk boundaries is detected (no duplicate failure)", async (t) => {
  const completed = sse({
    type: "response.completed",
    response: { id: "r1", status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
  })
  const prefix = sse({ type: "response.output_text.delta", delta: "Hello" })
  const full = prefix + completed
  const h = await startHarness({
    mockHandler: (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      let i = 0
      const step = () => {
        if (i >= full.length) { res.end(); return }
        res.write(full.slice(i, i + 7))
        i += 7
        setTimeout(step, 1)
      }
      step()
    },
  })
  t.after(h.close)
  const r = await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: true })
  assert.equal(r.status, 200)
  assert.ok(r.text.includes('"response.completed"'))
  assert.ok(!r.text.includes('"response.failed"'))
  assert.ok(r.text.includes('"Hello"'))
})

test("V23-8: stream idle timeout emits standard server_error capacity response.failed plus [DONE] and is penalty-free", async (t) => {
  const h = await startHarness({
    overrides: { streamIdleTimeoutMs: 300 },
    mockHandler: (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sse({ type: "response.output_text.delta", delta: "partial" }))
    },
  })
  t.after(h.close)
  const r = await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: true })
  assert.equal(r.status, 200)
  assert.ok(r.text.includes('"partial"'))
  assert.ok(r.text.includes('"response.failed"'))
  assert.ok(r.text.includes("data: [DONE]"), "idle-timeout recovery must terminate SSE with [DONE]")
  assert.ok(!r.text.includes("upstream_idle_timeout"), "non-standard error code must not be sent")
  assert.ok(!r.text.includes('"code":"server_is_overloaded"'), "stream failed frame must use server_error code")
  assert.ok(/server is overloaded/i.test(r.text), "message includes capacity-shed marker so Sub2API exempts account health")
})

test("V23-9: stream failure event from upstream is not duplicated by bridge terminal guard", async (t) => {
  const h = await startHarness({
    mockHandler: (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sse({ type: "response.output_text.delta", delta: "part" }))
      res.end(sse({ type: "response.failed", response: { status: "failed", error: { code: "rate_limit_exceeded", message: "Upstream rate limit exceeded" } } }))
    },
  })
  t.after(h.close)
  const r = await post(h.url, { model: "gpt-6.3-astra", input: "hi", stream: true })
  assert.equal(r.status, 200)
  const matches = r.text.match(/"type":"response.failed"/g) || []
  assert.equal(matches.length, 1)
  assert.ok(r.text.includes("rate_limit_exceeded"))
})

test("V23-10: normalizeResponsesObject handles compaction system/developer hoist safely and native service_tier", () => {
  const out = normalizeResponsesObject({
    model: "gpt-6.3-astra",
    service_tier: "auto",
    input: [
      { role: "system", content: [{ type: "input_text", text: "SYS" }] },
      { role: "developer", content: "DEV" },
      { role: "user", content: [{ type: "input_text", text: "compress this" }] },
    ],
  }, { isCompaction: true })
  assert.equal(out.service_tier, undefined)
  assert.equal(out.instructions, "SYS\n\nDEV")
  assert.equal(out.input.length, 1)
  assert.equal(out.input[0].role, "user")

  const out2 = normalizeResponsesObject({
    model: "gpt-6.3-astra",
    service_tier: "priority",
    input: [{ role: "developer", content: "ONLY DEV" }],
  }, {})
  assert.equal(out2.service_tier, "priority")
  assert.equal(out2.instructions, "ONLY DEV")
  assert.ok(Array.isArray(out2.input) && out2.input.length >= 1 && out2.input[0].role === "user")

  const out3 = normalizeResponsesObject({ model: "gpt-6.3-astra", input: "hi" }, { defaultServiceTier: "" })
  assert.equal("service_tier" in out3, false)
})

test("V23-11: non-interactive and turn-limit signals remain clean 400 context signals without account penalty", () => {
  const ni = extractFailureShape({ error: { code: "client_not_allowed", message: "不支持无头批处理 codex exec" } }, 403)
  const a1 = decidePreflightAction(ni, { isRetrySafe: true })
  assert.equal(a1.action, "passthrough")
  assert.equal(a1.status, 400)

  const turn = extractFailureShape({ error: { code: "session_turn_limit_exceeded", message: "已达到 100 次请求上限" } }, 400)
  const a2 = decidePreflightAction(turn, { isRetrySafe: true, isCompaction: true })
  assert.ok(["retry_turn", "passthrough"].includes(a2.action))
})
