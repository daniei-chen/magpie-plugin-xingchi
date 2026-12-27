import { SseSplitter } from "./sse.mjs"
import { filterResponseHeaders } from "./codex-profile.mjs"
import {
  buildPassthroughErrorBody, CAPACITY_SHED_RETRY_AFTER_SEC, classifyStreamEvent, decidePreflightAction, extractFailureShape,
} from "./upstream-classify.mjs"

function jsonBuffer(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8")
}

export function makeCapacityShedFailover(bridgeCode, logCode, detailMessage = "") {
  const safeDetail = String(detailMessage || "")
    .replace(/[^a-zA-Z0-9_.-]/g, "_")
    .slice(0, 80)
  const msg = `server is overloaded, please retry later (${bridgeCode}${safeDetail ? ": " + safeDetail : ""})`
  return {
    kind: "failover",
    status: 503,
    bridgeCode,
    logCode,
    body: jsonBuffer({
      error: { message: msg, type: "server_error", code: "server_is_overloaded" },
    }),
    contentType: "application/json; charset=utf-8",
    retryAfterSec: CAPACITY_SHED_RETRY_AFTER_SEC,
  }
}

// Transient pre-output failures (TTFB timeout, preflight stall, premature EOF,
// connect error) are safe to replay only when isRetrySafe is true (no server-side
// side-effect tools). Returning a "retry" result with a capacity-shed fallback
// lets the bridge punch through upstream queue shedding on the same account
// before asking Sub2API to switch accounts cleanly.
function makePreOutputTransientOrFailover({ bridgeCode, logCode, isRetrySafe, cfg, delayMs = 500, retryKind = "transient" }) {
  const fallback = makeCapacityShedFailover(bridgeCode, logCode)
  if (!isRetrySafe) return { ...fallback, noRetry: true }
  return {
    kind: "retry",
    retryKind,
    delayMs,
    retryAfter: "",
    bridgeCode,
    logCode,
    fallback,
  }
}

function aggregateSseToNonStream(buf) {
  const text = buf.toString("utf8")
  let finalPayload = null
  let failurePayload = null
  for (const rawBlock of text.split(/\r?\n\r?\n/)) {
    const dataLines = rawBlock.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""))
    if (!dataLines.length) continue
    const data = dataLines.join("\n")
    if (!data || data.trim() === "[DONE]") continue
    try {
      const j = JSON.parse(data)
      if (j?.type === "response.completed" || j?.type === "response.done") {
        finalPayload = j.response || j
      } else if (j?.type === "response.failed" || j?.type === "error" || j?.error) {
        failurePayload = j
      }
    } catch {}
  }
  if (finalPayload) return { payload: finalPayload, failure: null }
  if (failurePayload) return { payload: null, failure: failurePayload }
  return { payload: null, failure: { error: { code: "upstream_premature_eof", message: "Upstream SSE ended without response.completed" } } }
}

async function readAllBounded(reader, maxBytes, ctrl, externalSignal) {
  const chunks = []
  let total = 0
  try {
    while (true) {
      if (externalSignal?.aborted) return { aborted: true, chunks }
      const res = await reader.read()
      if (externalSignal?.aborted) return { aborted: true, chunks }
      if (res.done) break
      if (res.value?.byteLength) {
        total += res.value.byteLength
        if (total > maxBytes) {
          ctrl.abort(new Error("upstream_body_too_large"))
          try { await reader.cancel() } catch {}
          return { overflow: true, chunks, total }
        }
        chunks.push(res.value)
      }
    }
    return { chunks, total, done: true }
  } catch (err) {
    return { error: err, chunks, total }
  }
}

function mapActionToResult(action, shape, rawBodyBuf, contentType, extraHeaders = {}, cfg = {}) {
  const baseMeta = {
    upstreamStatus: shape?.status || 503,
    upstreamCode: shape?.code || "",
    retryAfter: extraHeaders["retry-after"] || "",
  }
  if (action.action === "retry_loop") {
    return {
      ...baseMeta,
      kind: "retry",
      retryKind: "loop",
      delayMs: cfg.loopRetryDelayMs ?? 200,
      fallback: makeCapacityShedFailover("upstream_loop_exhausted", "loop_exhausted"),
    }
  }
  if (action.action === "retry_turn") {
    return { ...baseMeta, kind: "turn_limit", feedback: action.feedback }
  }
  if (action.action === "retry_ua") {
    return { ...baseMeta, kind: "retry_ua" }
  }
  if (action.action === "dead_key") {
    return {
      ...baseMeta,
      kind: "dead_key",
      reason: "dead_key",
      message: String(shape?.message || "").slice(0, 160),
    }
  }
  if (action.action === "cache_penalty") {
    return { ...baseMeta, kind: "cache_penalty", reason: "cache_low_cooldown" }
  }
  if (action.action === "balance_empty") {
    return { ...baseMeta, kind: "balance_empty", reason: "insufficient_balance" }
  }
  if (action.action === "retry_rate_limit") {
    const ra = parseRetryAfterSecondsSafe(extraHeaders["retry-after"])
    const built = buildPassthroughErrorBody("rate_limit", shape, extraHeaders)
    const fallbackBuilt = {
      kind: "rate_limit_switch",
      status: 429,
      body: jsonBuffer(built.obj),
      contentType: "application/json; charset=utf-8",
      headers: built.retryAfter ? { "retry-after": built.retryAfter } : {},
      logCode: "rate_limit_switch_key",
      bridgeCode: "upstream_rate_limit_switch_key",
      rateLimitSwitch: true,
    }
    // Failover mode or hard route-level limit without short Retry-After: switch
    // key immediately via a clean 429 (never wait 26s on one throttled key).
    if (cfg.rateLimitMode === "failover" || action.routeRateLimit) {
      return { ...baseMeta, kind: "rate_limit_switch", body: fallbackBuilt.body, headers: fallbackBuilt.headers, bridgeCode: fallbackBuilt.bridgeCode, logCode: fallbackBuilt.logCode, delayMs: 0 }
    }
    return {
      ...baseMeta,
      kind: "retry",
      retryKind: "rate_limit",
      delayMs: Array.isArray(cfg.rateLimitRetryDelaysMs) && cfg.rateLimitRetryDelaysMs.length
        ? cfg.rateLimitRetryDelaysMs[0]
        : (cfg.rateLimitRetryDelayMs ?? 1500),
      maxDelaySec: action.maxDelaySec,
      routeRateLimit: Boolean(action.routeRateLimit),
      fallback: fallbackBuilt,
    }
  }
  if (action.action === "failover_503") {
    return { ...baseMeta, ...makeCapacityShedFailover(action.bridgeCode, action.logCode) }
  }
  if (action.action === "retry_transient") {
    return {
      ...baseMeta,
      kind: "retry",
      retryKind: "transient",
      delayMs: Array.isArray(action.delaysMs) && action.delaysMs.length ? action.delaysMs[0] : (cfg.transientRetryDelaysMs?.[0] ?? 600),
      delaysMs: action.delaysMs,
      maxRetries: action.maxRetries,
      bridgeCode: action.bridgeCode || "upstream_transient_retry",
      logCode: action.logCode || "upstream_transient",
      fallback: makeCapacityShedFailover(action.bridgeCode || "upstream_transient_exhausted", action.logCode || "upstream_5xx"),
    }
  }

  const status = action.status && action.status >= 400 ? action.status : 502
  let body
  let outType = contentType || "application/json; charset=utf-8"
  const effectiveAction = action.sanitize === "turn_limit" && cfg.isCompaction
    ? { ...action, sanitize: "compact_turn_limit" }
    : action
  if (effectiveAction.sanitize) {
    const built = buildPassthroughErrorBody(effectiveAction.sanitize, { ...shape, isCompaction: Boolean(cfg.isCompaction) }, extraHeaders)
    body = jsonBuffer(built.obj)
    outType = "application/json; charset=utf-8"
    if (built.retryAfter) extraHeaders["retry-after"] = built.retryAfter
  } else {
    body = rawBodyBuf
  }
  if (!body) {
    const msg = shape?.message || "Upstream request failed"
    body = jsonBuffer({ error: { message: msg, type: "upstream_error", code: shape?.code || "upstream_error" } })
    outType = "application/json; charset=utf-8"
  }
  const filtered = {}
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (k.toLowerCase() === "retry-after") filtered["retry-after"] = v
  }
  return {
    ...baseMeta,
    kind: "passthrough",
    status: effectiveAction.sanitize === "turn_limit" ? 400 : status,
    body: Buffer.isBuffer(body) ? body : Buffer.from(String(body)),
    contentType: outType,
    headers: filtered,
    logCode: action.passthroughKind || shape?.code || `http_${status}`,
  }
}

function parseRetryAfterSecondsSafe(v) {
  if (v === undefined || v === null || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// Only server-executed tools have side effects on retry before any output is
// delivered. Codex function/custom/namespace tools are executed locally by the
// client AFTER it receives the tool call — replaying the upstream request before
// any byte is committed cannot double-execute them.
const SERVER_SIDE_TOOLS = new Set([
  "web_search", "web_search_preview", "web_search_preview_2025_03_11",
  "code_interpreter", "image_generation", "computer_use_preview", "computer_use",
  "file_search", "python", "browser", "tool_search",
])

export function hasSideEffectTools(parsedBody) {
  if (Array.isArray(parsedBody?.tools)) {
    const walk = (list) => {
      for (const t of list) {
        if (!t || typeof t !== "object") continue
        if (t.type && SERVER_SIDE_TOOLS.has(t.type)) return true
        if (Array.isArray(t.tools) && walk(t.tools)) return true
      }
      return false
    }
    if (walk(parsedBody.tools)) return true
  }
  if (parsedBody?.background === true) return true
  return false
}

export async function runUpstreamAttempt({
  url,
  headers,
  bodyText,
  isStream,
  isCompaction = false,
  externalSignal,
  fetchImpl = globalThis.fetch,
  cfg,
  ttfbBudgetMs,
  preflightBudgetMs = 60000,
  canPack = false,
  isRetrySafe = false,
  uaRetried = false,
  recoveryDeadlineMs = 0,
}) {
  const classifyOpts = { canPack, isRetrySafe, isCompaction, rateLimitMode: cfg.rateLimitMode || "balanced", uaRetried }
  const actionOpts = { ...cfg, isCompaction }
  const ctrl = new AbortController()
  let timedOutReason = ""
  const startMs = Date.now()

  const onExternalAbort = () => {
    try { ctrl.abort(externalSignal?.reason) } catch {}
  }
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort()
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true })
  }

  const hardLimitMs = isCompaction ? (cfg.compactAttemptTimeoutMs || 270000) : cfg.attemptTimeoutMs
  const remainingHardMs = () => {
    const hardLeft = hardLimitMs - (Date.now() - startMs)
    if (!recoveryDeadlineMs || isCompaction) return Math.max(0, hardLeft)
    return Math.max(0, Math.min(hardLeft, recoveryDeadlineMs - Date.now()))
  }
  let stageTimer
  const setStageDeadline = (stageName, budgetMs) => {
    clearTimeout(stageTimer)
    const cap = Math.min(budgetMs, remainingHardMs())
    stageTimer = setTimeout(() => {
      timedOutReason = stageName
      try { ctrl.abort(new DOMException(`${stageName} timeout`, "TimeoutError")) } catch {}
    }, Math.max(1, cap))
  }

  let reader = null
  let committed = false
  const commitKeepAbort = () => {
    committed = true
    if (externalSignal) {
      externalSignal.addEventListener("abort", () => {
        try { ctrl.abort(externalSignal.reason) } catch {}
      }, { once: true })
    }
  }
  const cancelReader = async () => {
    if (!committed) {
      try { ctrl.abort(new Error("preflight_done")) } catch {}
      if (reader) {
        try { await Promise.race([reader.cancel(), new Promise((r) => setTimeout(r, 50))]) } catch {}
      }
    }
  }

  try {
    setStageDeadline("ttfb", ttfbBudgetMs)
    let fetched
    try {
      fetched = await fetchImpl(url, {
        method: "POST",
        headers,
        body: bodyText,
        redirect: "manual",
        signal: ctrl.signal,
      })
    } catch (err) {
      clearTimeout(stageTimer)
      if (externalSignal?.aborted) return { kind: "client_aborted" }
      if (timedOutReason === "ttfb") {
        // TTFB timeout = HTTP headers never arrived; immediately shed with zero
        // penalty so sub2api switches to a different key right away.
        return makeCapacityShedFailover("upstream_slow_start", "ttfb_timeout")
      }
      const code = err?.cause?.code || err?.code || ""
      const msg = `${err?.message || ""}`.toLowerCase()
      const isTransport = ["ECONNRESET", "ECONNREFUSED", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code)
        || /socket hang up|connection reset|fetch failed|other side closed/.test(msg)
      if (isTransport && isRetrySafe) {
        return {
          kind: "retry",
          retryKind: "transport",
          delayMs: 600,
          bridgeCode: "upstream_connect_failed",
          fallback: makeCapacityShedFailover("upstream_connect_failed", `connect_${code || "error"}`),
        }
      }
      return makeCapacityShedFailover("upstream_connect_failed", `connect_${code || "error"}`)
    }

    if (fetched.status >= 300 && fetched.status < 400) {
      try { await fetched.body?.cancel() } catch {}
      return makeCapacityShedFailover("upstream_unexpected_redirect", `redirect_${fetched.status}`)
    }

    const contentType = fetched.headers.get("content-type") || ""
    const isSse = contentType.toLowerCase().includes("text/event-stream")
    const status = fetched.status
    const extraHeaders = {}
    const ra = fetched.headers.get("retry-after")
    if (ra) extraHeaders["retry-after"] = ra

    if (!fetched.body) {
      const shape = { status: status >= 400 ? status : 503, code: `http_${status}`, message: `Upstream HTTP ${status}`, type: "" }
      const action = decidePreflightAction(shape, classifyOpts)
      return mapActionToResult(action, shape, Buffer.alloc(0), contentType, extraHeaders, actionOpts)
    }

    reader = fetched.body.getReader()

    if (!isSse || status >= 400 || !isStream) {
      const maxBytes = status >= 400 || isStream ? cfg.maxErrorBytes : cfg.maxNonStreamResponseBytes
      const nsBudget = isCompaction
        ? Math.min(cfg.compactPreflightMs || 210000, cfg.compactAttemptTimeoutMs || 270000)
        : Math.min(cfg.nonStreamTimeoutMs, Math.max(ttfbBudgetMs * 1.5, 60000))
      setStageDeadline("nonstream", nsBudget)
      const readRes = await readAllBounded(reader, maxBytes, ctrl, externalSignal)
      clearTimeout(stageTimer)
      if (readRes.aborted || externalSignal?.aborted) return { kind: "client_aborted" }
      if (readRes.error && timedOutReason === "nonstream") {
        return makePreOutputTransientOrFailover({ bridgeCode: "upstream_preflight_stall", logCode: "nonstream_timeout", isRetrySafe, cfg, retryKind: "stall" })
      }
      if (readRes.error && status < 300) {
        // Connection dropped mid-body after 200 headers, before any output delivered to client.
        return makePreOutputTransientOrFailover({ bridgeCode: "upstream_stream_broken", logCode: "nonstream_body_broken", isRetrySafe, cfg, retryKind: "stall" })
      }
      const raw = Buffer.concat(readRes.chunks)
      const rawText = raw.toString("utf8")
      let parsed = null
      try { parsed = JSON.parse(rawText) } catch {}
      if (isSse && (!parsed || parsed.type === undefined) && status < 300) {
        const agg = aggregateSseToNonStream(raw)
        if (agg.payload) {
          parsed = agg.payload
          const shape = extractFailureShape(parsed, status)
          if (shape) {
            shape.retryAfterRaw = extraHeaders["retry-after"]
            const action = decidePreflightAction(shape, classifyOpts)
            return mapActionToResult(action, shape, undefined, "application/json", extraHeaders, actionOpts)
          }
          commitKeepAbort()
          return {
            kind: "commit_nonstream",
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
            body: jsonBuffer(parsed),
            contentType: "application/json; charset=utf-8",
            elapsedMs: Date.now() - startMs,
          }
        }
        const shape = extractFailureShape(agg.failure, 503, "response.failed") || { status: 503, code: "upstream_stream_error", message: "Upstream stream ended unexpectedly", type: "upstream_error" }
        shape.retryAfterRaw = extraHeaders["retry-after"]
        const action = decidePreflightAction(shape, classifyOpts)
        return mapActionToResult(action, shape, undefined, "application/json", extraHeaders, actionOpts)
      }

      if (status >= 200 && status < 300 && parsed && status !== 204) {
        const shape = extractFailureShape(parsed, status)
        if (shape) {
          shape.retryAfterRaw = extraHeaders["retry-after"]
          const action = decidePreflightAction(shape, classifyOpts)
          return mapActionToResult(action, shape, undefined, contentType, extraHeaders, actionOpts)
        }
        commitKeepAbort()
        return {
          kind: "commit_nonstream",
          status: 200,
          headers: filterResponseHeaders(fetched.headers),
          body: raw,
          contentType: contentType || "application/json; charset=utf-8",
          elapsedMs: Date.now() - startMs,
        }
      }

      const shape = extractFailureShape(parsed ?? rawText, status) || {
        status, code: `http_${status}`, type: "upstream_error", message: rawText.slice(0, 300),
      }
      if (readRes.overflow) {
        shape.status = 503
        shape.code = "upstream_error"
        shape.message = "Upstream non-stream response exceeded buffer limit"
        shape.type = "server_error"
      }
      shape.retryAfterRaw = extraHeaders["retry-after"]
      const action = decidePreflightAction(shape, classifyOpts)
      return mapActionToResult(action, shape, status >= 400 ? raw : undefined, contentType, extraHeaders, actionOpts)
    }

    const effPreflightMs = preflightBudgetMs > 0
      ? preflightBudgetMs
      : (isCompaction ? (cfg.compactPreflightMs || 210000) : Math.max(cfg.warmTtfbMs * 1.5, ttfbBudgetMs * 1.2))
    setStageDeadline("preflight", effPreflightMs)
    const preflightDeadline = Date.now() + effPreflightMs
    const splitter = new SseSplitter()
    const bufferedChunks = []
    let bufferedBytes = 0

    while (true) {
      const remain = Math.min(preflightDeadline - Date.now(), remainingHardMs())
      if (remain <= 0) {
        await cancelReader()
        return makePreOutputTransientOrFailover({ bridgeCode: "upstream_preflight_stall", logCode: "preflight_stall", isRetrySafe, cfg, retryKind: "stall" })
      }

      let timer
      let onAbort
      const stopPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), remain)
        onAbort = () => resolve({ aborted: true })
        ctrl.signal.addEventListener("abort", onAbort, { once: true })
      })

      let readRes
      try {
        readRes = await Promise.race([reader.read(), stopPromise])
      } finally {
        clearTimeout(timer)
        ctrl.signal.removeEventListener("abort", onAbort)
      }

      if (externalSignal?.aborted || readRes?.aborted) {
        await cancelReader()
        return { kind: "client_aborted" }
      }
      if (readRes?.timeout) {
        await cancelReader()
        return makePreOutputTransientOrFailover({ bridgeCode: "upstream_preflight_stall", logCode: "preflight_stall", isRetrySafe, cfg, retryKind: "stall" })
      }

      if (readRes.done) {
        const tailEvents = splitter.flush()
        for (const ev of tailEvents) {
          if (classifyStreamEvent(ev) === "failure_event") {
            const shape = extractFailureShape(ev.json ?? ev.data ?? {}, status, ev.type) || { status: 503, code: "upstream_stream_error", message: (ev.data || "").slice(0, 300), type: "" }
            shape.retryAfterRaw = extraHeaders["retry-after"]
            const action = decidePreflightAction(shape, classifyOpts)
            await cancelReader()
            return mapActionToResult(action, shape, undefined, contentType, extraHeaders, actionOpts)
          }
        }
        await cancelReader()
        return makePreOutputTransientOrFailover({ bridgeCode: "upstream_premature_eof", logCode: "premature_eof", isRetrySafe, cfg, retryKind: "stall" })
      }

      const chunk = readRes.value
      if (chunk && chunk.byteLength) {
        bufferedChunks.push(chunk)
        bufferedBytes += chunk.byteLength
      }
      const events = splitter.push(chunk || Buffer.alloc(0))
      for (const ev of events) {
        const cls = classifyStreamEvent(ev)
        if (cls === "failure_event") {
          const shape = extractFailureShape(ev.json ?? ev.data ?? {}, status, ev.type) || {
            status: 503, code: "upstream_stream_error", type: "upstream_error", message: (ev.data || "").slice(0, 300) || "Upstream stream reported an error",
          }
          shape.retryAfterRaw = extraHeaders["retry-after"]
          const action = decidePreflightAction(shape, classifyOpts)
          await cancelReader()
          return mapActionToResult(action, shape, undefined, contentType, extraHeaders, actionOpts)
        }
        if (cls === "real_output" || cls === "terminal_ok") {
          commitKeepAbort()
          return {
            kind: "commit_stream",
            status: status >= 200 && status < 300 ? status : 200,
            headers: filterResponseHeaders(fetched.headers),
            reader,
            bufferedChunks,
            ctrl,
            elapsedMs: Date.now() - startMs,
          }
        }
      }

      if (bufferedBytes > cfg.maxPreflightBytes) {
        const allText = Buffer.concat(bufferedChunks).toString("utf8")
        const lastBoundary = Math.max(allText.lastIndexOf("\n\n"), allText.lastIndexOf("\r\n\r\n"))
        if (lastBoundary === -1 || allText.length - lastBoundary > cfg.maxPreflightEventBytes) {
          await cancelReader()
          return makeCapacityShedFailover("upstream_preflight_oversize", "preflight_oversize")
        }
      }
    }
  } catch {
    clearTimeout(stageTimer)
    if (externalSignal?.aborted) return { kind: "client_aborted" }
    await cancelReader()
    if (timedOutReason === "preflight" || timedOutReason === "nonstream") {
      return makePreOutputTransientOrFailover({
        bridgeCode: "upstream_preflight_stall",
        logCode: timedOutReason === "preflight" ? "preflight_stall" : "nonstream_timeout",
        isRetrySafe,
        cfg,
        retryKind: "stall",
      })
    }
    if (timedOutReason === "ttfb") {
      return makeCapacityShedFailover("upstream_slow_start", "ttfb_timeout")
    }
    return makePreOutputTransientOrFailover({ bridgeCode: "upstream_stream_broken", logCode: "stream_preflight_exception", isRetrySafe, cfg, retryKind: "stall" })
  } finally {
    clearTimeout(stageTimer)
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort)
  }
}
