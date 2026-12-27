import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { createBridgeServer } from "../src/adapter.mjs"

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "xcb-e2e-"))
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve))
}

function sseBlock(obj, eventName) {
  const type = eventName || obj?.type || "message"
  return `event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`
}

function makeInputWithModelTurns(n, users = 1) {
  const items = [{ role: "user", content: [{ type: "input_text", text: "Task start" }] }]
  const perUser = Math.max(1, Math.floor(n / users))
  for (let u = 0; u < users; u++) {
    if (u > 0) items.push({ role: "user", content: [{ type: "input_text", text: `User turn ${u}` }] })
    for (let i = 0; i < perUser; i++) {
      const id = `call_${u}_${i}`
      items.push({ type: "reasoning", id: `rs_${u}_${i}` })
      items.push({ type: "function_call", call_id: id, name: "bash", arguments: "{}" })
      items.push({ type: "function_call_output", call_id: id, output: "out" })
    }
  }
  items.push({ role: "user", content: [{ type: "input_text", text: "CURRENT_TASK continue" }] })
  return items
}

test("E2E bridge against simulated strict Xingchi gateway (zero external network)", async (t) => {
  const calls = []
  let handler = null

  function defaultSuccessStream(res) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    res.write(sseBlock({ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }))
    setTimeout(() => {
      res.write(sseBlock({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } }))
      res.write(sseBlock({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Thinking..." }))
      setTimeout(() => {
        res.write(sseBlock({ type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1", role: "assistant", content: [] } }))
        res.write(sseBlock({ type: "response.content_part.added", item_id: "msg_1", output_index: 1, content_index: 0, part: { type: "output_text", text: "" } }))
        res.write(sseBlock({ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "Hello" }))
        res.write(sseBlock({ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: " world" }))
        res.end(sseBlock({
          type: "response.completed",
          response: {
            id: "resp_1", status: "completed", model: "gpt-6.3-astra", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello world" }] }],
            usage: { input_tokens: 1234, output_tokens: 56, total_tokens: 1290, input_tokens_details: { cached_tokens: 1100 } },
          },
        }))
      }, 15)
    }, 15)
  }

  const upstream = http.createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const entry = { url: req.url, method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : null }
    calls.push(entry)
    if (req.url === "/v1/models" || req.url === "/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-6.3-astra" }, { id: "gpt-6.1-sol" }] }))
      return
    }
    if (handler) {
      handler(req, res, entry)
      return
    }
    defaultSuccessStream(res)
  })

  const upstreamPort = await listen(upstream)
  const stateDir = makeTempDir()
  const bridge = createBridgeServer({
    overrides: {
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      stateDir,
      coldTtfbMs: 250,
      warmTtfbMs: 400,
      hotTtfbMs: 600,
      preflightBudgetMs: 500,
      maxRecoveryBudgetMs: 2000,
      maxInFlight: 3,
    },
    flushIntervalMs: 0,
  })
  const bridgePort = await listen(bridge)

  t.after(async () => {
    await closeServer(bridge)
    await closeServer(upstream)
    rmSync(stateDir, { recursive: true, force: true })
  })

  async function post(path, body, headers = {}) {
    return fetch(`http://127.0.0.1:${bridgePort}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer sk-key-A", "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  }

  await t.test("1. normal Codex stream: exact usage preserved, full SSE arrives, headers normalized, same key used", async () => {
    handler = null
    calls.length = 0
    const r = await post("/v1/responses", {
      model: "gpt-6.3-astra", stream: true, prompt_cache_key: "pc-cache-1",
      previous_response_id: "resp_prev", store: true,
      input: [{ role: "user", content: "hi" }],
    }, { "user-agent": "Go-http-client/2.0", "x-sub2api-test": "x", "x-codex-turn-metadata": '{"turn":1}' })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get("content-type").includes("text/event-stream"), true)
    assert.equal(calls.length, 1)
    const c = calls[0]
    assert.equal(c.headers.authorization, "Bearer sk-key-A")
    assert.match(c.headers["user-agent"], /^codex_cli_rs\/0\.180\.0/)
    assert.equal(c.headers.originator, "codex_cli_rs")
    assert.ok(c.headers.session_id)
    assert.equal(c.headers["x-sub2api-test"], undefined)
    assert.equal(c.headers["x-codex-turn-metadata"], '{"turn":1}')
    assert.equal(c.body.previous_response_id, undefined)
    assert.equal(c.body.store, false)
    assert.equal(c.body.prompt_cache_key, "pc-cache-1")
    const text = await r.text()
    assert.match(text, /"total_tokens":1290/)
    assert.match(text, /"cached_tokens":1100/)
    assert.match(text, /Hello/)
    assert.match(text, /response\.completed/)
  })

  await t.test("2. compliant high-version Codex UA is preserved verbatim", async () => {
    handler = null
    calls.length = 0
    const ua = "codex_cli_rs/0.188.5 (Windows 10.0.26100; x86_64) WindowsTerminal"
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "ping" }, { "user-agent": ua })
    assert.equal(r.status, 200)
    assert.equal(calls[0].headers["user-agent"], ua)
    await r.text()
  })

  await t.test("3. 429 route JSON and SSE switch key via clean 429 Retry-After:2 and no local same-key retry", async () => {
    for (const asSse of [false, true]) {
      calls.length = 0
      handler = (req, res) => {
        if (asSse) {
          res.writeHead(429, { "content-type": "text/event-stream", "retry-after": "17" })
          res.end('event: error\ndata: {"type":"error","error":{"code":"route_rate_limit_exceeded","message":"Rate limit exceeded"}}\n\n')
        } else {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "17" })
          res.end('{"detail":"Rate limit exceeded","error":{"code":"route_rate_limit_exceeded","message":"Rate limit exceeded"}}')
        }
      }
      const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
      assert.equal(r.status, 429)
      assert.equal(r.headers.get("retry-after"), "2")
      assert.equal(calls.length, 1)
      await r.text()
    }
  })

  await t.test("4. HTTP 503 auth overloaded & billing error are fast-failed (no local retry)", async () => {
    calls.length = 0
    handler = (req, res) => {
      res.writeHead(503, { "content-type": "application/json" })
      res.end('{"error":{"code":"API_KEY_AUTH_OVERLOADED","message":"API key authentication is temporarily unavailable"}}')
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 503)
    await r.text()
    assert.equal(calls.length, 1)
  })

  await t.test("5. CRITICAL: HTTP 200 SSE response.failed billing_service_error converts to 503 for sub2api failover", async () => {
    calls.length = 0
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sseBlock({ type: "response.created", response: { id: "resp_bad", status: "in_progress" } }))
      setTimeout(() => {
        res.end(sseBlock({ type: "response.failed", response: { id: "resp_bad", status: "failed", error: { code: "billing_service_error", type: "billing_service_error", message: "Billing service temporarily unavailable. Please retry later." } } }))
      }, 10)
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 503)
    const j = await r.json()
    assert.equal(j.error.code, "server_is_overloaded"); assert.equal(r.headers.get("x-xingchi-failover"), "upstream_billing_unavailable")
    assert.equal(calls.length, 1)
  })

  await t.test("6. HTTP 200 SSE response.failed with api_key_auth_overloaded converts to 503", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(sseBlock({ type: "response.failed", response: { status: "failed", error: { code: "api_key_auth_overloaded", message: "API key authentication is temporarily unavailable" } } }))
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 503)
    assert.equal((await r.json()).error.code, "server_is_overloaded"); assert.equal(r.headers.get("x-xingchi-failover"), "upstream_auth_overloaded")
  })

  await t.test("7. HTTP 200 SSE with rate limit response.failed converts to 429 (not 200)", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(sseBlock({ type: "response.failed", response: { status: "failed", error: { code: "route_rate_limit_exceeded", message: "Rate limit exceeded" } } }))
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 429)
    await r.text()
  })

  await t.test("8. Unknown error inside HTTP 200 SSE converts to 503 (never leaks HTTP 200 failure)", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(sseBlock({ type: "response.failed", response: { status: "failed", error: { code: "weird_internal_xyz", message: "something exploded inside node" } } }))
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 503)
    await r.text()
  })

  await t.test("9. Premature EOF (response.created then socket closes) -> 503", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(sseBlock({ type: "response.created", response: { id: "r", status: "in_progress" } }))
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 503)
    assert.equal((await r.json()).error.code, "server_is_overloaded"); assert.equal(r.headers.get("x-xingchi-failover"), "upstream_premature_eof")
  })

  await t.test("10. Pre-output SSE stall -> 503 within budget", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sseBlock({ type: "response.created", response: { id: "r", status: "in_progress" } }))
    }
    const t0 = Date.now()
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    const dt = Date.now() - t0
    assert.equal(r.status, 503)
    assert.equal((await r.json()).error.code, "server_is_overloaded"); assert.equal(r.headers.get("x-xingchi-failover"), "upstream_preflight_stall")
    assert.ok(dt < 2000, `stalled failover took ${dt}ms`)
  })

  await t.test("11. TTFB timeout -> 503 quickly with no local retry", async () => {
    calls.length = 0
    handler = (req, res) => {
      const timer = setTimeout(() => { try { res.end() } catch {} }, 5000)
      req.on("close", () => clearTimeout(timer))
    }
    const t0 = Date.now()
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    const dt = Date.now() - t0
    assert.equal(r.status, 503)
    assert.equal((await r.json()).error.code, "server_is_overloaded"); assert.equal(r.headers.get("x-xingchi-failover"), "upstream_slow_start")
    assert.ok(dt < 1200, `TTFB abort took ${dt}ms`)
    assert.equal(calls.length, 1)
  })

  await t.test("12. Explicit non-interactive rejection -> clean 400 non-interactive (no key churn, no identity bypass)", async () => {
    calls.length = 0
    handler = (req, res) => {
      res.writeHead(403, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { code: "client_not_allowed", message: "本站 OpenAI 模型仅支持最新交互式官方编程客户端使用，不支持无头批处理（codex exec / Batch / SDK）" } }))
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 400)
    const j = await r.json()
    assert.equal(j.error.code, "non_interactive_client")
    assert.equal(calls.length, 1)
  })

  await t.test("13. User 400 invalid_request passes original status & body through", async () => {
    calls.length = 0
    handler = (req, res) => {
      res.writeHead(400, { "content-type": "application/json" })
      res.end('{"error":{"code":"invalid_request_error","message":"Unsupported parameter: foo"}}')
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 400)
    const j = await r.json()
    assert.equal(j.error.message, "Unsupported parameter: foo")
    assert.equal(calls.length, 1)
  })

  await t.test("14. loop_detected 502 retries on SAME key (never switches key) and recovers", async () => {
    calls.length = 0
    handler = (req, res) => {
      if (calls.length < 3) {
        res.writeHead(502, { "content-type": "application/json" })
        res.end('{"error":{"code":"loop_detected","message":"loop detected"}}')
        return
      }
      defaultSuccessStream(res)
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" }, { authorization: "Bearer <redacted-key>" })
    assert.equal(r.status, 200)
    assert.equal(calls.length, 3)
    assert.ok(calls.every((c) => c.headers.authorization === "Bearer <redacted-key>"))
    assert.match(await r.text(), /response\.completed/)
  })

  await t.test("15. Turn limit 400 learns limit & repacks same key; unresolved turn limit never loops", async () => {
    calls.length = 0
    handler = (req, res, entry) => {
      const u = entry.body.input.filter((i) => i.role === "user").length
      if (u > 18) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end('{"error":{"code":"session_turn_limit_exceeded","message":"当前会话已满 20 轮对话，请新开一个会话继续"}}')
        return
      }
      defaultSuccessStream(res)
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: makeInputWithModelTurns(10, 30) }, { authorization: "Bearer turn-test-user-sk" })
    assert.equal(r.status, 200)
    assert.equal(calls.length, 2)
    assert.ok(calls[1].body.input.filter((i) => i.role === "user").length <= 20)
    await r.text()

    calls.length = 0
    handler = (req, res) => {
      res.writeHead(400, { "content-type": "application/json" })
      res.end('{"error":{"code":"session_turn_limit_exceeded","message":"轮数上限为 1 轮"}}')
    }
    const r2 = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: makeInputWithModelTurns(2, 10) }, { authorization: "Bearer turn-test-impossible" })
    assert.equal(r2.status, 400)
    assert.ok(calls.length <= 2, `Must not loop on impossible turn limit (got ${calls.length})`)
    await r2.text()
  })

  await t.test("16. Non-stream responses (stream:false) work and preserve exact usage", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "resp_ns", object: "response", status: "completed", model: "gpt-6.3-astra", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "NonStreamOK" }] }], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } }))
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: false, input: "hi" })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.usage.total_tokens, 60)
  })

  await t.test("17. /v1/models works and uses Codex UA", async () => {
    calls.length = 0
    handler = null
    const r = await fetch(`http://127.0.0.1:${bridgePort}/v1/models`, { headers: { authorization: "Bearer sk-models" } })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.data[0].id, "gpt-6.3-astra")
    assert.match(calls[0].headers["user-agent"], /^codex_cli_rs\//)
  })

  await t.test("18. Client abort during preflight cancels upstream and does not retry", async () => {
    calls.length = 0
    let upstreamClosed = false
    handler = (req, res) => {
      res.on("close", () => { upstreamClosed = true })
    }
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 60)
    await fetch(`http://127.0.0.1:${bridgePort}/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer <redacted-key>", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: "hi" }),
      signal: ctrl.signal,
    }).catch(() => "aborted")
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(upstreamClosed, true)
    assert.equal(calls.length, 1)
  })

  await t.test("19. Max in-flight guard returns 429 when overloaded", async () => {
    const bridgeSmall = createBridgeServer({
      overrides: { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, stateDir: makeTempDir(), maxInFlight: 1, coldTtfbMs: 500 },
      flushIntervalMs: 0,
    })
    const pSmall = await listen(bridgeSmall)
    try {
      handler = (req, res) => { setTimeout(() => defaultSuccessStream(res), 150) }
      const slow = fetch(`http://127.0.0.1:${pSmall}/v1/responses`, {
        method: "POST", headers: { authorization: "Bearer sk-a", "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.3-astra", input: "a" }),
      })
      await new Promise((r) => setTimeout(r, 40))
      const second = await fetch(`http://127.0.0.1:${pSmall}/v1/responses`, {
        method: "POST", headers: { authorization: "Bearer sk-b", "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.3-astra", input: "b" }),
      })
      assert.equal(second.status, 429)
      assert.equal(second.headers.get("x-xingchi-bridge-overload"), "1")
      await second.text()
      await (await slow).text()
      handler = null
    } finally {
      await closeServer(bridgeSmall)
    }
  })

  await t.test("20. Malformed JSON / missing input / missing auth rejected locally", async () => {
    calls.length = 0
    handler = null
    const r1 = await post("/v1/responses", "{not json")
    assert.equal(r1.status, 400)
    await r1.text()
    const r2 = await post("/v1/responses", { model: "gpt-6.3-astra" })
    assert.equal(r2.status, 400)
    await r2.text()
    const r3 = await fetch(`http://127.0.0.1:${bridgePort}/v1/responses`, { method: "POST", body: '{"input":"hi"}' })
    assert.equal(r3.status, 401)
    await r3.text()
    assert.equal(calls.length, 0)
  })

  await t.test("21. Late stream error AFTER real output is forwarded verbatim (never replayed)", async () => {
    calls.length = 0
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sseBlock({ type: "response.created", response: { id: "r", status: "in_progress" } }))
      setTimeout(() => {
        res.write(sseBlock({ type: "response.output_text.delta", item_id: "m1", delta: "partial text" }))
        res.end(sseBlock({ type: "response.failed", response: { status: "failed", error: { code: "upstream_error", message: "dropped after token" } } }))
      }, 10)
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 200)
    const txt = await r.text()
    assert.match(txt, /partial text/)
    assert.match(txt, /response\.failed/)
    assert.equal(calls.length, 1)
  })

  await t.test("22. HTTP 503 with SSE content-type is NEVER committed as 200", async () => {
    handler = (req, res) => {
      res.writeHead(503, { "content-type": "text/event-stream" })
      res.end(sseBlock({ type: "response.failed", response: { status: "failed", error: { code: "upstream_overloaded", message: "overloaded" } } }))
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 503)
    await r.text()
  })

  await t.test("23. SSE byte-by-byte trickle (1 byte per write) arrives intact and complete", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      const payload = sseBlock({ type: "response.output_text.delta", item_id: "m", delta: "逐字节测试🚀abc" }) +
        sseBlock({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } })
      const buf = Buffer.from(payload, "utf8")
      let i = 0
      const tick = () => {
        if (i >= buf.length) { res.end(); return }
        res.write(buf.subarray(i, Math.min(buf.length, i + 8)))
        i += 8
        setTimeout(tick, 1)
      }
      tick()
    }
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 200)
    const txt = await r.text()
    assert.match(txt, /逐字节测试🚀abc/)
    assert.match(txt, /"total_tokens":18/)
  })

  await t.test("23b. Half-written SSE frame that stalls mid-frame is aborted at budget (no partial leak)", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write('data: {"type":"response.output_text.delta","delta":"incomplete-no-blan')
      // Never send closing line / blank line!
    }
    const t0 = Date.now()
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" }, { authorization: "Bearer <redacted-key>" })
    const dt = Date.now() - t0
    assert.equal(r.status, 503)
    assert.ok(dt < 2000)
    await r.text()
  })

  await t.test("24. Tool call stream commits cleanly and never retries on preflight loop", async () => {
    calls.length = 0
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sseBlock({ type: "response.created", response: { id: "r", status: "in_progress" } }))
      res.write(sseBlock({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" } }))
      res.write(sseBlock({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: '{"path":"/tmp/a.txt"}' }))
      res.end(sseBlock({ type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"/tmp/a.txt"}' }], usage: { input_tokens: 200, output_tokens: 30, total_tokens: 230 } } }))
    }
    const r = await post("/v1/responses", {
      model: "gpt-6.3-astra", stream: true, input: "read file",
      tools: [{ type: "function", name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    })
    assert.equal(r.status, 200)
    assert.match(await r.text(), /call_1/)
    assert.equal(calls.length, 1)
  })

  await t.test("25. Client abort AFTER commit stops upstream immediately (saves tokens)", async () => {
    calls.length = 0
    let upstreamClosedAfterCommit = false
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sseBlock({ type: "response.output_text.delta", item_id: "m1", delta: "First part" }))
      res.on("close", () => { upstreamClosedAfterCommit = true })
      // Never finish; keep socket open
    }
    const ctrl = new AbortController()
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" })
    assert.equal(r.status, 200)
    const reader = r.body.getReader()
    await reader.read()
    ctrl.abort()
    // Our post() helper doesn't pass signal, so cancel via reader.cancel() instead:
    await reader.cancel()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(upstreamClosedAfterCommit, true, "Upstream connection must close when downstream reader cancels")
  })

  await t.test("26. Native Codex headers pass through while Node SDK X-Stainless-* and hop-by-hop are stripped", async () => {
    handler = null
    calls.length = 0
    const r = await post("/v1/responses", { model: "gpt-6.3-astra", stream: true, input: "hi" }, {
      "user-agent": "codex_cli_rs/0.180.0",
      "x-codex-installation-id": "inst-test",
      "x-stainless-lang": "js",
      "x-stainless-runtime": "node",
      connection: "close",
      "x-forwarded-proto": "https",
    })
    assert.equal(r.status, 200)
    await r.text()
    assert.equal(calls[0].headers["x-codex-installation-id"], "inst-test")
    assert.equal(calls[0].headers["x-stainless-lang"], undefined)
    assert.equal(calls[0].headers["x-stainless-runtime"], undefined)
    assert.equal(calls[0].headers["x-forwarded-proto"], undefined)
  })
})
