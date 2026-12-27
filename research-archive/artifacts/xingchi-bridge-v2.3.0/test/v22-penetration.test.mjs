import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBridgeServer } from "../src/adapter.mjs"
import { buildUpstreamHeaders, finalizeSessionId, rotateCacheAffinity } from "../src/codex-profile.mjs"

async function startMock(handler) {
  const calls = []
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body = {}
      try { body = JSON.parse(raw) } catch {}
      const call = { method: req.method, url: req.url, headers: req.headers, body, raw }
      calls.push(call)
      handler(call, res, calls.length)
    })
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    calls,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r) }),
  }
}

async function startBridge(overrides = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "xc-bridge-v22-"))
  const server = createBridgeServer({
    overrides: {
      stateDir,
      turnLimitCacheEnabled: false,
      sub2apiSyncEnabled: false,
      deadKeyProbeEnabled: false,
      flushIntervalMs: 50,
      compactionGuardEnabled: false,
      perKeyMaxInFlight: 4,
      ...overrides,
    },
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  }
}

async function postJson(base, body, headers = {}) {
  const res = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer <redacted-key>", "user-agent": "codex_cli_rs/0.180.0 (Windows 10.0.22631; x86_64)", ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, headers: res.headers, text, json }
}

function okJson() {
  return JSON.stringify({
    id: "resp_test_v22", object: "response", status: "completed", model: "gpt-6.3-astra",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] }],
    usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
  })
}

test("V22-1: balanced mode punches through fast pre-queue 503s on the same key (Magpie tries-style penetration)", async (t) => {
  let n = 0
  const mock = await startMock((call, res) => {
    n++
    if (n <= 3) {
      res.writeHead(503, { "content-type": "application/json" })
      res.end('{"error":{"message":"Service temporarily unavailable","type":"api_error"}}')
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(okJson())
  })
  const b = await startBridge({ baseUrl: mock.url, transientRetryDelaysMs: [10, 15, 20] })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 200)
  assert.equal(n, 4, "must retry fast 503s on same key and succeed on 4th attempt")
  assert.equal(b.server ? r.json.usage.total_tokens : 0, 15)
})

test("V22-2: balanced mode retries ordinary 429 once quickly then switches via clean 429 on persistent limit", async (t) => {
  let n = 0
  const mock = await startMock((call, res) => {
    n++
    if (n === 1) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" })
      res.end('{"error":{"code":"rate_limit_exceeded","message":"Upstream rate limit exceeded, please retry later"}}')
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(okJson())
  })
  const b = await startBridge({ baseUrl: mock.url, rateLimitRetryDelaysMs: [20] })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 200, "transient 429 should recover on same key before falling back to key rotation")
  assert.equal(n, 2)

  // Route-level hard rate limit (route_rate_limit_exceeded) switches immediately without sleeping.
  const mock2 = await startMock((call, res) => {
    res.writeHead(429, { "content-type": "application/json" })
    res.end('{"detail":"Rate limit exceeded","error":{"code":"route_rate_limit_exceeded","message":"Rate limit exceeded"}}')
  })
  const b2 = await startBridge({ baseUrl: mock2.url })
  t.after(async () => { await b2.close(); await mock2.close() })
  const r2 = await postJson(b2.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r2.status, 429)
  assert.equal(r2.headers.get("retry-after"), "2")
  assert.equal(mock2.calls.length, 1, "route rate limit must switch key immediately, never sleep on throttled key")
})

test("V22-3: /compact requests pre-pack >100 model-turn history before hitting upstream (prevents compact dead-end)", async (t) => {
  let n = 0
  const mock = await startMock((call, res) => {
    n++
    const body = call.body
    // Count un-archived model items in native input
    const nativeModels = Array.isArray(body.input) ? body.input.filter((i) => i?.role === "assistant" || i?.type === "reasoning").length : 0
    if (nativeModels > 95) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end('{"error":{"code":"session_turn_limit_exceeded","message":"模型已回复 120 轮，超过 100 轮上限"}}')
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(okJson())
  })
  const b = await startBridge({ baseUrl: mock.url, presetModelTurns: 100 })
  t.after(async () => { await b.close(); await mock.close() })
  const input = []
  for (let i = 0; i < 115; i++) {
    input.push({ type: "message", role: "user", content: [{ type: "input_text", text: `user ${i}` }] })
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: `assistant ${i}` }] })
  }
  input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize." }] })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input, stream: false, prompt_cache_key: "compact-test-thread" })
  assert.equal(r.status, 200, "compact request must succeed without dead-ending on 100-turn wall")
  assert.ok(mock.calls.length <= 2, `compact should be pre-packed proactively, got ${mock.calls.length} upstream calls`)
  assert.ok(mock.calls[0].url.endsWith("/responses"))
})

test("V22-4: unresolvable turn limit on normal turn returns context_length_exceeded so Codex triggers native compaction", async (t) => {
  const mock = await startMock((call, res) => {
    res.writeHead(400, { "content-type": "application/json" })
    res.end('{"error":{"code":"session_turn_limit_exceeded","message":"当前会话已满 100 轮对话"}}')
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 400)
  assert.equal(r.json.error.code, "context_length_exceeded")
  assert.ok(!r.json.error.message.includes("server_is_overloaded"))
})

test("V22-5: upstream 401/403/404 never leak to Sub2API (no permanent account disable / model cooldown)", async (t) => {
  for (const [status, code, msg] of [
    [401, "invalid_api_key", "Incorrect API key provided"],
    [403, "forbidden", "Access forbidden by upstream"],
    [404, "model_not_found", 'Model "gpt-6.3-astra" is not supported by any configured accounts'],
  ]) {
    const mock = await startMock((call, res) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { code, message: msg } }))
    })
    const b = await startBridge({ baseUrl: mock.url })
    await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
    // Second request proves we can still handle traffic cleanly
    const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
    assert.ok([429, 503].includes(r.status), `${status} must become bridge failover status, got ${r.status}`)
    assert.notEqual(r.status, 401)
    assert.notEqual(r.status, 403)
    assert.notEqual(r.status, 404)
    await b.close()
    await mock.close()
  }
})

test("V22-6: half-open probe lease is released on non-success branches (no 2-minute phantom lease lock)", async (t) => {
  const mock = await startMock((call, res) => {
    res.writeHead(503, { "content-type": "application/json" })
    res.end('{"error":{"message":"Service temporarily unavailable","type":"api_error"}}')
  })
  const b = await startBridge({ baseUrl: mock.url, deadKeyCooldownMs: 200, transientRetryDelaysMs: [5] })
  t.after(async () => { await b.close(); await mock.close() })
  const md5 = "0".repeat(32) // replaced by real md5 of <redacted-key> below
  const crypto = await import("node:crypto")
  const realMd5 = crypto.createHash("md5").update("<redacted-key>").digest("hex")
  b.server.__health.keyHealth.markDead(realMd5, "USER_INACTIVE")
  await new Promise((r) => setTimeout(r, 260)) // let cooldown expire -> half_open_due
  // First request claims half_open lease and fails with 503 -> must release lease
  const r1 = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r1.status, 503)
  // Verify the half-open lease's cooldown deadline is short (not a fresh 10min dead penalty)
  const snapNow = b.server.__health.keyHealth.snapshot(Date.now())
  assert.ok(snapNow[realMd5].deadUntil - Date.now() < 20000, "half-open failure must not apply a full 10-minute dead cooldown")
})

test("V22-7: stream ending without response.completed emits response.failed instead of hanging/disconnecting", async (t) => {
  const mock = await startMock((call, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write('event: response.created\ndata: {"type":"response.created"}\n\n')
    res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n')
    // Abrupt EOF without response.completed
    res.end()
  })
  const b = await startBridge({ baseUrl: mock.url })
  t.after(async () => { await b.close(); await mock.close() })
  const r = await postJson(b.url, { model: "gpt-6.3-astra", input: "hi", stream: true })
  assert.equal(r.status, 200)
  assert.ok(r.text.includes('"partial"'))
  assert.ok(r.text.includes('"response.failed"'), "must synthesize response.failed on premature EOF")
})

test("V22-8: engine fingerprint headers present and never leak internal bridge state headers", () => {
  const headers = buildUpstreamHeaders({
    "user-agent": "codex_cli_rs/0.180.0 (Windows 10.0.22631; x86_64)",
    "x-stainless-lang": "js",
    "x-api-key": "sk-leak",
  }, { apiKey: "<redacted-key>", model: "gpt-6.3-astra" })
  finalizeSessionId(headers, { prompt_cache_key: "sess-abc" }, {})
  assert.ok(headers["x-codex-installation-id"], "installation-id fingerprint present")
  assert.ok(headers["x-codex-window-id"], "window-id fingerprint present")
  assert.equal(headers["x-stainless-lang"], undefined)
  for (const k of Object.keys(headers)) {
    assert.ok(!k.startsWith("x-xingchi-"), `no private x-xingchi-* header may be sent upstream: ${k}`)
  }
  const beforeSid = headers.session_id
  rotateCacheAffinity(headers, { prompt_cache_key: "sess-abc" }, 2)
  finalizeSessionId(headers, { prompt_cache_key: "rotated" }, {})
  assert.notEqual(headers["x-codex-window-id"], undefined)
  assert.ok(headers["x-codex-installation-id"])
})

test("V22-9: operator manually re-enabling a bridge-disabled account clears local quarantine instead of fighting the admin", async (t) => {
  const { createSub2apiSync } = await import("../src/sub2api-sync.mjs")
  const stateDir = mkdtempSync(join(tmpdir(), "xc-sync-ovr-"))
  // Pre-populate sync-managed.json as if bridge disabled account 15
  const { writeFileSync } = await import("node:fs")
  writeFileSync(join(stateDir, "sync-managed.json"), JSON.stringify({ version: 1, disabledIds: [15] }))

  const cleared = []
  const keyHealth = {
    peek: () => "dead",
    snapshot: () => ({}),
    markSuccess: (md5) => cleared.push(md5),
  }
  const posts = []
  const mockFetch = async (url, init = {}) => {
    if (init.method === "POST") posts.push(JSON.parse(init.body))
    const body = { data: { items: [{ id: 15, type: "apikey", status: "active", schedulable: true, group_ids: [8], priority: 30 }] } }
    return { status: 200, ok: true, text: async () => JSON.stringify(body) }
  }
  const sync = createSub2apiSync({
    cfg: { stateDir, sub2apiAdminUrl: "http://mock", sub2apiAdminApiKey: "k", sub2apiSyncGroupId: 8, sub2apiAccountIds: [15] },
    poolStats: { ranking: () => [] },
    keyHealth,
    getAccountMd5Map: () => ({ 15: "a".repeat(32) }),
    fetchImpl: mockFetch,
    log: () => {},
  })
  await sync.tickNow()
  assert.deepEqual(cleared, ["a".repeat(32)], "local quarantine cleared on operator manual enable")
  assert.equal(posts.length, 0, "bridge must NOT immediately re-disable an account the operator just enabled")
})
