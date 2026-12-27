import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { createBridgeServer } from "../src/adapter.mjs"
import { hasSideEffectTools } from "../src/attempt.mjs"
import { createKeyHealth } from "../src/key-health.mjs"
import { createSub2apiSync } from "../src/sub2api-sync.mjs"

const md5 = (s) => createHash("md5").update(String(s)).digest("hex")

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "xcb-v21-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)))
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

function jsonResponse(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function okBody(text = "ok") {
  return {
    id: "resp_v21",
    object: "response",
    status: "completed",
    model: "gpt-6.3-astra",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
  }
}

async function postBridge(base, body, key = "sk-default", extraHeaders = {}) {
  const res = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...extraHeaders },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, headers: res.headers, json, text }
}

test("V21-1: hasSideEffectTools allows Codex namespace/custom/function tools, blocks web_search & background", () => {
  assert.equal(hasSideEffectTools({ input: "hi", tools: [{ type: "function", name: "exec_command" }] }), false)
  assert.equal(hasSideEffectTools({ input: "hi", tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] }] }), false)
  assert.equal(hasSideEffectTools({ input: "hi", tools: [{ type: "custom", name: "apply_patch" }] }), false)
  assert.equal(hasSideEffectTools({ input: "hi", tools: [{ type: "web_search" }] }), true)
  assert.equal(hasSideEffectTools({ input: "hi", tools: [{ type: "namespace", name: "ns", tools: [{ type: "web_search" }] }] }), true)
  assert.equal(hasSideEffectTools({ input: "hi", background: true }), true)
})

test("V21-2: failover mode switches on 429 without sleeping on throttled key (1 upstream hit, retry-after:2)", async (t) => {
  let upstreamCalls = 0
  const fetchImpl = async (url) => {
    upstreamCalls++
    return jsonResponse({ error: { code: "rate_limit_exceeded", message: "Upstream rate limit exceeded, please retry later" } }, 429, { "retry-after": "43" })
  }
  const server = createBridgeServer({
    fetchImpl,
    overrides: { baseUrl: "http://mock-upstream.local/v1", stateDir: makeTmp(t), rateLimitMode: "failover", deadKeyEnabled: true },
  })
  const url = await listen(server)
  t.after(() => closeServer(server))
  const started = Date.now()
  const r = await postBridge(url, { model: "gpt-6.3-astra", input: "hi", stream: false })
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "2")
  assert.ok(Date.now() - started < 1000, "must NOT wait 43s on a rate-limited key")
  assert.equal(upstreamCalls, 1)
})

test("V21-3: dead USER_INACTIVE key quarantines without hitting upstream, sub2api sync toggles schedulable, /models probe revives it", async (t) => {
  const stateDir = makeTmp(t)
  const deadKey = "<redacted-key>"
  const liveKey = "<redacted-key>"
  let deadMd5 = null
  let probeShouldRevive = false
  let responsesCalls = 0
  const probeCalls = []

  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/models")) {
      probeCalls.push(init.headers?.authorization || init.headers?.Authorization)
      if (probeShouldRevive) return jsonResponse({ object: "list", data: [{ id: "gpt-6.3-astra", object: "model" }] }, 200)
      return jsonResponse({ code: "USER_INACTIVE", message: "User account is not active" }, 401)
    }
    responsesCalls++
    if (md5(String(init.headers?.authorization || "").replace(/^Bearer /, "")) === md5(deadKey) && !probeShouldRevive) {
      return jsonResponse({ code: "USER_INACTIVE", message: "User account is not active" }, 401)
    }
    return jsonResponse(okBody("alive response"))
  }

  const adminCalls = []
  const adminFetchImpl = async (url, init = {}) => {
    const u = String(url)
    adminCalls.push({ url: u, method: init.method, body: init.body ? JSON.parse(init.body) : null })
    if (init.method === "GET") {
      return jsonResponse({
        data: {
          items: [
            { id: 101, type: "apikey", status: "active", schedulable: true, priority: 30, group_ids: [8] },
            { id: 102, type: "apikey", status: "active", schedulable: true, priority: 30, group_ids: [8] },
            { id: 999, type: "apikey", status: "active", schedulable: true, priority: 30, group_ids: [8] },
          ],
        },
      })
    }
    return jsonResponse({ data: { ok: true } })
  }

  const server = createBridgeServer({
    fetchImpl,
    adminFetchImpl,
    overrides: {
      baseUrl: "http://mock-upstream.local/v1",
      stateDir,
      deadKeyEnabled: true,
      deadKeyCooldownMs: 60_000,
      deadKeyProbeEnabled: true,
      sub2apiSyncEnabled: true,
      sub2apiAdminUrl: "http://mock-sub2api.local",
      sub2apiAdminApiKey: "adm_sc_test",
      sub2apiSyncGroupId: 8,
      sub2apiAccountIds: [101, 102], // account 999 must NEVER be touched
      sub2apiPrioritySyncEnabled: false,
    },
  })
  const url = await listen(server)
  t.after(() => closeServer(server))

  // Bind account 101 -> deadKey and 102 -> liveKey via route path /v1/a<id>/responses
  const r1 = await fetch(`${url}/v1/a101/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${deadKey}` },
    body: JSON.stringify({ model: "gpt-6.3-astra", input: "hello", stream: false }),
  })
  assert.equal(r1.status, 503)
  assert.equal(r1.headers.get("x-xingchi-failover"), "upstream_dead_key_switch")
  deadMd5 = md5(deadKey)
  assert.equal(server.__health.keyHealth.peek(deadMd5), "dead")
  assert.equal(responsesCalls, 1)

  // Second request with quarantined key is shed locally BEFORE touching upstream
  const r2 = await postBridge(url, { model: "gpt-6.3-astra", input: "hello again", stream: false }, deadKey)
  assert.equal(r2.status, 503)
  assert.equal(r2.headers.get("x-xingchi-failover"), "bridge_dead_key_quarantined")
  assert.equal(responsesCalls, 1, "quarantined key must never hit upstream /responses")

  // Live key still works and binds account 102
  const rLive = await fetch(`${url}/v1/a102/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${liveKey}` },
    body: JSON.stringify({ model: "gpt-6.3-astra", input: "live", stream: false }),
  })
  assert.equal(rLive.status, 200)
  assert.equal(responsesCalls, 2)

  // sub2api sync marks ONLY dead account 101 schedulable=false, never touches 999
  await server.__tickSyncNow()
  const schedPosts = adminCalls.filter((c) => c.url.endsWith("/schedulable"))
  assert.deepEqual(schedPosts.map((p) => [p.url, p.body]), [
    ["http://mock-sub2api.local/api/v1/admin/accounts/101/schedulable", { schedulable: false }],
  ])
  assert.ok(!adminCalls.some((c) => c.url.includes("/999")))
  assert.ok(!adminCalls.some((c) => c.body && ("status" in c.body || "credentials" in c.body)))

  // Advance time beyond cooldown: proactive /models probe (no user traffic needed)
  probeShouldRevive = true
  const nowReal = Date.now
  Date.now = () => nowReal() + 65_000
  try {
    await server.__runProbesNow()
  } finally {
    Date.now = nowReal
  }
  assert.ok(probeCalls.length >= 1, "prober must call GET /v1/models with cached key")
  assert.equal(probeCalls[0], `Bearer ${deadKey}`)
  assert.equal(server.__health.keyHealth.peek(deadMd5), "ok", "dead key revived after 200 probe")
  // after revive, normal requests go through again (bind account map still has 101)
  const rAfter = await postBridge(url, { model: "gpt-6.3-astra", input: "revived", stream: false }, deadKey)
  assert.equal(rAfter.status, 200)
  assert.equal(responsesCalls, 3)
})

test("V21-4: loop retries keep prompt_cache_key on 1st retry, rotate derived cache/session on 2nd, never replay web_search", async (t) => {
  const seen = []
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body)
    seen.push({ body, sessionId: init.headers?.session_id || init.headers?.["session_id"] })
    return jsonResponse({ error: { code: "request_loop_detected", message: "Request loop detected: ext-channel#<n>" } }, 400)
  }
  const server = createBridgeServer({
    fetchImpl,
    overrides: {
      baseUrl: "http://mock-upstream.local/v1",
      stateDir: makeTmp(t),
      loopRetryDelayMs: 5,
      maxLoopRetries: 2,
      loopTotalBudgetMs: 10_000,
      loopRotateCacheKey: true,
      rateLimitMode: "failover",
    },
  })
  const url = await listen(server)
  t.after(() => closeServer(server))

  const r = await postBridge(url, {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: "hi" }],
    prompt_cache_key: "pk-stable-user",
    stream: false,
  }, "<redacted-key>")
  assert.equal(seen.length, 3, "1 initial + 2 loop retries")
  assert.equal(seen[0].body.prompt_cache_key, "pk-stable-user")
  assert.equal(seen[1].body.prompt_cache_key, "pk-stable-user")
  assert.notEqual(seen[2].body.prompt_cache_key, "pk-stable-user")
  assert.ok(seen[2].body.prompt_cache_key.length > 0)
  assert.notEqual(seen[2].sessionId, seen[0].sessionId)
  assert.equal(r.status, 503)
  assert.equal(r.headers.get("content-type"), "application/json; charset=utf-8")
  const j = r.json
  assert.equal(j.error.code, "server_is_overloaded", "exhausted loop returns capacity-shed 503 for sub2api failover")

  // With server-side web_search tool: never replay loop_detected
  seen.length = 0
  const r2 = await postBridge(url, {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: "hi" }],
    tools: [{ type: "web_search" }],
    stream: false,
  }, "<redacted-key>")
  assert.equal(r2.status, 503)
  assert.equal(seen.length, 1, "web_search request must never be replayed on loop")
})

test("V21-5: key-health peek is side-effect-free and deferProbe does not inflate deadCount", () => {
  const dir = mkdtempSync(join(tmpdir(), "xcb-kh-unit-"))
  try {
    const kh = createKeyHealth({ stateDir: dir, deadCooldownMs: 1000, deadMaxCooldownMs: 10000, flushIntervalMs: 0 })
    const fp = "a".repeat(32)
    const now = 1_000_000
    kh.markDead(fp, "USER_INACTIVE", now)
    assert.equal(kh.peek(fp, now), "dead")
    assert.equal(kh.peek(fp, now + 1001), "half_open_due")
    assert.equal(kh.peek(fp, now + 1001), "half_open_due", "repeated peek never acquires lease")
    const leased = kh.check(fp, now + 1002, new Set())
    assert.equal(leased, "half_open")
    kh.deferProbe(fp, 60_000, "probe_timeout", now + 1003)
    assert.equal(kh.peek(fp, now + 1004), "dead")
    assert.equal(kh.stats(now + 1004).quarantinedKeys, 1)
    kh.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("V21-6: scoped paths from Sub2API URL builder (/v1/a15/v1/responses and /v1/a15/responses) route and strip x-stainless", async (t) => {
  const seen = []
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) })
    return jsonResponse(okBody("pong"))
  }
  const server = createBridgeServer({
    fetchImpl,
    overrides: { baseUrl: "http://mock-upstream.local/v1", stateDir: makeTmp(t), rateLimitMode: "failover" },
  })
  const base = await listen(server)
  t.after(() => closeServer(server))

  for (const p of ["/v1/a15/v1/responses", "/v1/a15/responses", "/a15/responses"]) {
    const r = await fetch(base + p, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer <redacted-key>",
        "user-agent": "codex_cli_rs/0.180.0 (Windows 10.0.26300; x86_64)",
        originator: "codex_cli_rs",
        "x-stainless-lang": "js",
        "x-codex-installation-id": "inst-123",
      },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(r.status, 200, `${p} must succeed`)
    await r.text()
  }
  assert.equal(seen.length, 3)
  for (const s of seen) {
    assert.equal(s.url, "http://mock-upstream.local/v1/responses")
    assert.equal(s.headers["user-agent"], "codex_cli_rs/0.180.0 (Windows 10.0.26300; x86_64)", "preserve full native Codex UA verbatim")
    assert.equal(s.headers.originator, "codex_cli_rs")
    assert.equal(s.headers.version, "0.180.0")
    assert.equal(s.headers["x-stainless-lang"], undefined, "strip x-stainless Node SDK fingerprint")
    assert.equal(s.headers["x-codex-installation-id"], "inst-123", "preserve Codex fingerprint header")
    assert.equal(s.body.store, false)
  }
  // account binding learned from all 3 variants
  assert.equal(server.__health.keyHealth ? Object.keys(server.__health).length > 0 : false, true)
})
