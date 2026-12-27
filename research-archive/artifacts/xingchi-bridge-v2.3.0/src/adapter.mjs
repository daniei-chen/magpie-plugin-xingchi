import http from "node:http"
import { URL, pathToFileURL } from "node:url"
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs"
import { join } from "node:path"

import { packResponsesHistory, countResponsesModelTurns } from "../vendor/history.mjs"
import { createTurnLimitCache, turnLimitScope } from "../vendor/turn-limits.mjs"
import { createConfig, compactionSignalForWindow } from "./config.mjs"
import { buildUpstreamHeaders, finalizeSessionId, rotateCacheAffinity, deriveSessionId } from "./codex-profile.mjs"
import { normalizeResponsesBody, isClaudeModel, resolveModelName } from "./normalize.mjs"
import { createPoolStats, keyMd5 } from "./pool-stats.mjs"
import { createKeyHealth } from "./key-health.mjs"
import { createSub2apiSync } from "./sub2api-sync.mjs"
import { classifyStreamEvent, planTurnLimitLearning } from "./upstream-classify.mjs"
import { SseSplitter } from "./sse.mjs"
import { hasSideEffectTools, runUpstreamAttempt } from "./attempt.mjs"
import {
  createContextGuard, applyNonStreamSignal, createSignalSseTransformer, isCompactionRequest,
} from "./context-guard.mjs"

export { hasCurrentCodexUserAgent } from "./codex-profile.mjs"

const BRIDGE_VERSION = "2.3.0"
const CAPACITY_SHED_BODY = (bridgeCode) => ({
  error: {
    message: `server is overloaded, please retry later (${bridgeCode})`,
    type: "server_error",
    code: "server_is_overloaded",
  },
})
// Contract with Sub2API (service/openai_gateway_upstream_errors.go):
// - body message includes "server is overloaded" -> RequestScopedTransient=true,
//   so handleOpenAIAccountUpstreamError returns false WITHOUT any account/model
//   penalty (no model_transient cooldown, no rate-limit timestamp, no model rule).
// - Retry-After >= 9s (> Sub2API's 8s same-account cap) -> RetryableOnSameAccount=false,
//   so Sub2API immediately switches to the next account instead of spinning.
// - On failover exhaustion Sub2API responds with error type "server_error", which
//   Codex retries with normal backoff (unlike fatal server_is_overloaded code).
const CAPACITY_SHED_RETRY_AFTER_SEC = "9"
const STREAM_FAILED_CAPACITY_EVENT = `event: response.failed\ndata: ${JSON.stringify({
  type: "response.failed",
  response: {
    status: "failed",
    error: {
      code: "server_error",
      type: "server_error",
      message: "Server is overloaded, stream ended before completion, please retry later",
      headers: { "retry-after": CAPACITY_SHED_RETRY_AFTER_SEC },
    },
  },
})}\n\ndata: [DONE]\n\n`
const STREAM_FAILED_IDLE_EVENT = `event: response.failed\ndata: ${JSON.stringify({
  type: "response.failed",
  response: {
    status: "failed",
    error: {
      code: "server_error",
      type: "server_error",
      message: "Server is overloaded: upstream stream idle timeout before completion, please retry later",
      headers: { "retry-after": CAPACITY_SHED_RETRY_AFTER_SEC },
    },
  },
})}\n\ndata: [DONE]\n\n`

const RL_SWITCH_BODY = {
  error: {
    message: "Upstream rate limit exceeded, please retry later",
    type: "rate_limit_error",
    code: "rate_limit_exceeded",
  },
}

function jsonResponse(res, status, obj, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8")
  if (!res.writableEnded && !res.destroyed) {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": payload.byteLength,
      "cache-control": "no-store",
      ...extraHeaders,
    })
    res.end(payload)
  }
}

function sendBuffer(res, status, buf, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buf.byteLength,
    "cache-control": "no-store",
    "x-xingchi-bridge": BRIDGE_VERSION,
    ...extraHeaders,
  })
  res.end(buf)
}

function sendFailover(res, bridgeCode, extraHeaders = {}) {
  jsonResponse(res, 503, CAPACITY_SHED_BODY(bridgeCode), {
    "x-xingchi-bridge": BRIDGE_VERSION,
    "x-xingchi-failover": bridgeCode,
    ...extraHeaders,
    "retry-after": CAPACITY_SHED_RETRY_AFTER_SEC,
  })
}

function errorObj(message, type = "invalid_request_error", code) {
  return { error: { message, type, ...(code ? { code } : {}) } }
}

function extractApiKey(req) {
  const auth = String(req.headers.authorization || "").trim()
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim()
  if (auth && !auth.includes(" ")) return auth
  const xKey = String(req.headers["x-api-key"] || req.headers["api-key"] || "").trim()
  return xKey
}

async function readRequestBody(req, maxBytes) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      const err = new Error("Request body exceeds size limit")
      err.statusCode = 413
      throw err
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    const onAbort = () => done()
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function createKeyConcurrencyGate(maxPerKey, defaultQueueWaitMs) {
  const active = new Map()
  const waiters = new Map()

  function makeRelease(fp) {
    let released = false
    return () => {
      if (released) return
      released = true
      const now = active.get(fp) || 0
      if (now <= 1) active.delete(fp)
      else active.set(fp, now - 1)
      const q = waiters.get(fp)
      if (q && q.length) {
        const next = q.shift()
        if (!q.length) waiters.delete(fp)
        next.grant()
      }
    }
  }

  function acquire(fp, signal, queueWaitMs = defaultQueueWaitMs) {
    const cur = active.get(fp) || 0
    if (cur < maxPerKey) {
      active.set(fp, cur + 1)
      return Promise.resolve(makeRelease(fp))
    }
    if (queueWaitMs <= 0) return Promise.resolve(null)
    return new Promise((resolve) => {
      const item = { grant: null }
      const finish = (fn) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        fn()
      }
      const removeFromQueue = () => {
        const q = waiters.get(fp) || []
        const idx = q.indexOf(item)
        if (idx !== -1) q.splice(idx, 1)
      }
      const onAbort = () => {
        removeFromQueue()
        finish(() => resolve(null))
      }
      const timer = setTimeout(() => {
        removeFromQueue()
        finish(() => resolve(null))
      }, queueWaitMs)
      item.grant = () => {
        finish(() => {
          active.set(fp, (active.get(fp) || 0) + 1)
          resolve(makeRelease(fp))
        })
      }
      if (!waiters.has(fp)) waiters.set(fp, [])
      waiters.get(fp).push(item)
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }
    })
  }

  return {
    acquire,
    current(fp) { return active.get(fp) || 0 },
  }
}

export function createBridgeServer(options = {}) {
  const cfg = { ...createConfig(options.env || process.env), ...(options.overrides || {}) }
  const fetchImpl = options.fetchImpl || globalThis.fetch
  try { mkdirSync(cfg.stateDir, { recursive: true }) } catch {}

  const turnLimits = cfg.turnLimitCacheEnabled === false ? null : createTurnLimitCache(cfg.stateDir)
  const poolStats = createPoolStats(cfg.stateDir, { flushIntervalMs: options.flushIntervalMs ?? 5000 })
  const contextGuard = createContextGuard({
    stateDir: cfg.stateDir,
    maxWindows: cfg.compactionMaxWindows || 1024,
    flushIntervalMs: options.flushIntervalMs ?? 5000,
  })
  const keyHealth = createKeyHealth({
    stateDir: cfg.stateDir,
    deadCooldownMs: cfg.deadKeyCooldownMs,
    deadMaxCooldownMs: cfg.deadKeyMaxCooldownMs,
    flushIntervalMs: options.flushIntervalMs ?? 5000,
  })
  const keyGate = createKeyConcurrencyGate(cfg.perKeyMaxInFlight || 6, cfg.perKeyQueueWaitMs ?? 1500)
  const halfOpenProbes = new Set()
  // In-memory + private (0600) key cache for proactive /v1/models half-open
  // probing. Quarantined accounts get schedulable=false in Sub2API, so they stop
  // receiving user traffic; without an active prober they could never be revived.
  const probeCacheFile = join(cfg.stateDir, "probe-keys.json")
  const plainKeysByMd5 = {}
  try {
    const loaded = JSON.parse(readFileSync(probeCacheFile, "utf8"))
    if (loaded && typeof loaded.keys === "object" && loaded.keys) {
      for (const [md5, k] of Object.entries(loaded.keys)) {
        if (/^[a-f0-9]{32}$/.test(md5) && typeof k === "string" && k.length >= 8 && k.length <= 512) {
          plainKeysByMd5[md5] = k
        }
      }
    }
  } catch {}
  let persistProbeKeysTimer = null
  let probeTimer = null
  let probeStopped = false
  let probeRunning = false
  const PROBE_UA_RE = /USER_INACTIVE|User account is not active|invalid_api_key|Incorrect API key|not assigned to any group|not bound to.*group/i

  function rememberPlainKey(md5, apiKey) {
    if (plainKeysByMd5[md5] === apiKey) return
    plainKeysByMd5[md5] = apiKey
    clearTimeout(persistProbeKeysTimer)
    persistProbeKeysTimer = setTimeout(() => {
      try {
        const tmp = `${probeCacheFile}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify({ version: 1, keys: plainKeysByMd5 }), { mode: 0o600 })
        renameSync(tmp, probeCacheFile)
        try { chmodSync(probeCacheFile, 0o600) } catch {}
      } catch {}
    }, 300)
    persistProbeKeysTimer.unref?.()
  }

  async function runDeadKeyProbes() {
    if (probeStopped || probeRunning || !cfg.deadKeyEnabled || !cfg.deadKeyProbeEnabled) return
    probeRunning = true
    try {
      const now = Date.now()
      // Only probe keys that are currently "due" for half-open (not leased).
      const healthSnap = keyHealth.snapshot(now)
      for (const [md5, info] of Object.entries(healthSnap)) {
        if (probeStopped) break
        if (info.state !== "half_open_due") continue
        if (halfOpenProbes.has(md5)) continue
        const plainKey = plainKeysByMd5[md5]
        if (!plainKey) continue
        const st = keyHealth.check(md5, now, halfOpenProbes)
        if (st !== "half_open") continue
        stats.halfOpenProbes++
        let outcome = "probe_error"
        try {
          const ctrl = new AbortController()
          const t = setTimeout(() => ctrl.abort(), 10000)
          let res
          try {
            res = await fetchImpl(`${cfg.baseUrl}/models`, {
              method: "GET",
              headers: {
                authorization: `Bearer ${plainKey}`,
                accept: "application/json",
                "user-agent": cfg.codexUa,
                originator: "codex_cli_rs",
              },
              redirect: "manual",
              signal: ctrl.signal,
            })
          } finally {
            clearTimeout(t)
          }
          const text = await res.text()
          if (res.status === 200) {
            outcome = "alive"
            keyHealth.clearDead(md5)
            poolStats.recordCommit(md5, 0)
            // Small negative ttft indicates probe; lastSuccessAt refreshes warmth.
            stats.keyRevivals++
            console.log(JSON.stringify({ ts: new Date().toISOString(), event: "dead_key_probe_revived", key_md5: md5.slice(0, 8) }))
          } else if (res.status === 401 || PROBE_UA_RE.test(text.slice(0, 800))) {
            outcome = "still_dead"
            keyHealth.markDead(md5, "probe_dead")
          } else if (res.status === 429) {
            // Alive (active user) but rate limited: release dead mark, apply soft cooldown.
            outcome = "alive_rate_limited"
            keyHealth.clearDead(md5)
            keyHealth.markSoft(md5, "probe_rate_limit", 60_000)
            stats.keyRevivals++
          } else {
            outcome = `http_${res.status}`
            if (res.status === 403) {
              // 403 without USER_INACTIVE: could be transient group/billing state.
              // Keep excluded on bridge, but do not permanently escalate backoff forever.
              keyHealth.deferProbe(md5, Math.min(300_000, cfg.deadKeyCooldownMs), `probe_http_403`)
            } else {
              // 5xx / 404 / etc: upstream gateway hiccup is not proof the account died.
              keyHealth.deferProbe(md5, 60_000, `probe_http_${res.status}`)
            }
          }
          try { await res.body?.cancel() } catch {}
        } catch (err) {
          // Network/timeout: short 60s extension without escalating deadCount.
          keyHealth.deferProbe(md5, 60_000, "probe_network_error")
          outcome = "network_error"
        } finally {
          halfOpenProbes.delete(md5)
        }
        console.log(JSON.stringify({ ts: new Date().toISOString(), event: "dead_key_probe", key_md5: md5.slice(0, 8), outcome }))
      }
    } finally {
      probeRunning = false
    }
  }

  // Learned account_id -> key_md5 mapping via per-account base_url path
  // "/v1/a<accountId>/responses" or "/v1/a<accountId>/models".
  const accountMapFile = join(cfg.stateDir, "account-map.json")
  const accountIdByMd5 = {}
  let persistAccountMapTimer = null
  try {
    const loaded = JSON.parse(readFileSync(accountMapFile, "utf8"))
    if (loaded && typeof loaded.byMd5 === "object" && loaded.byMd5) {
      for (const [md5, id] of Object.entries(loaded.byMd5)) {
        if (/^[a-f0-9]{32}$/.test(md5) && Number.isSafeInteger(Number(id)) && Number(id) > 0) {
          accountIdByMd5[md5] = Number(id)
        }
      }
    }
  } catch {}
  const accountMd5ById = {}
  for (const [md5, id] of Object.entries(accountIdByMd5)) accountMd5ById[id] = md5

  function learnAccountBinding(accountId, md5) {
    if (!Number.isSafeInteger(accountId) || accountId <= 0) return
    if (Array.isArray(cfg.sub2apiAccountIds) && cfg.sub2apiAccountIds.length && !cfg.sub2apiAccountIds.includes(accountId)) return
    if (accountIdByMd5[md5] === accountId && accountMd5ById[accountId] === md5) return
    if (accountMd5ById[accountId] && accountMd5ById[accountId] !== md5) {
      delete accountIdByMd5[accountMd5ById[accountId]]
    }
    accountIdByMd5[md5] = accountId
    accountMd5ById[accountId] = md5
    clearTimeout(persistAccountMapTimer)
    persistAccountMapTimer = setTimeout(() => {
      try {
        const tmp = `${accountMapFile}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify({ version: 1, byMd5: accountIdByMd5 }), { mode: 0o600 })
        renameSync(tmp, accountMapFile)
        try { chmodSync(accountMapFile, 0o600) } catch {}
      } catch {}
    }, 500)
    persistAccountMapTimer.unref?.()
  }

  const syncer = createSub2apiSync({
    cfg,
    poolStats,
    keyHealth,
    getAccountMd5Map: () => ({ ...accountMd5ById }),
    fetchImpl: options.adminFetchImpl || globalThis.fetch,
  })

  const stats = {
    startedAt: Date.now(),
    requests: 0,
    success: 0,
    failovers: 0,
    upstream429: 0,
    upstreamClient4xx: 0,
    turnLimitRetries: 0,
    loopRetries: 0,
    transportRetries: 0,
    rateLimitRetries: 0,
    transientRetries: 0,
    clientAborts: 0,
    inflight: 0,
    learnedTurnLimits: 0,
    rejectedClientNotAllowed: 0,
    rejectedNonInteractive: 0,
    compactionRequests: 0,
    compactionSignalsSent: 0,
    keyGateRejected: 0,
    deadKeyHits: 0,
    deadKeySheds: 0,
    softKeySheds: 0,
    keyRevivals: 0,
    halfOpenProbes: 0,
    cachePenaltySwitches: 0,
    balanceEmptySwitches: 0,
    rateLimitSwitches: 0,
    loopCacheRotations: 0,
    uaFallbackRetries: 0,
  }

  async function handleModels(req, res, apiKey) {
    const md5 = keyMd5(apiKey)
    const health = keyHealth.peek(md5)
    if (health === "dead" || health === "soft") {
      jsonResponse(res, 200, {
        object: "list",
        data: [{ id: "gpt-6.3-astra", object: "model", created: <num>, owned_by: "openai" }],
      }, { "x-xingchi-key-state": health })
      return
    }
    const headers = buildUpstreamHeaders(req.headers, {
      apiKey,
      model: "gpt-6.3-astra",
      defaultCodexUa: cfg.codexUa,
      minCodexUa: cfg.minCodexUa,
    })
    const ctrl = new AbortController()
    const onClose = () => { if (!res.writableEnded) ctrl.abort() }
    res.once("close", onClose)
    const timer = setTimeout(() => ctrl.abort(), 8000)
    const fallbackBody = {
      object: "list",
      data: [
        { id: "gpt-6.3-astra", object: "model", created: <num>, owned_by: "openai" },
        { id: "gpt-6.1-sol", object: "model", created: <num>, owned_by: "openai" },
      ],
    }
    try {
      const upstream = await fetchImpl(`${cfg.baseUrl}/models`, {
        method: "GET",
        headers: { ...headers, accept: "application/json" },
        redirect: "manual",
        signal: ctrl.signal,
      })
      clearTimeout(timer)
      if (upstream.status !== 200) {
        try { await upstream.body?.cancel() } catch {}
        jsonResponse(res, 200, fallbackBody)
        return
      }
      const buf = Buffer.from(await upstream.arrayBuffer())
      let outText = buf.toString("utf8")
      try {
        const parsed = JSON.parse(outText)
        if (parsed && Array.isArray(parsed.data)) {
          const filtered = parsed.data.filter((m) => {
            const id = String(m?.id || "")
            return cfg.compactionModels.includes(id)
          })
          parsed.data = filtered.length ? filtered : fallbackBody.data.slice(0, 1)
          outText = JSON.stringify(parsed)
        }
      } catch {}
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-xingchi-bridge": BRIDGE_VERSION })
      res.end(outText)
    } catch {
      clearTimeout(timer)
      if (!res.writableEnded && !res.destroyed) jsonResponse(res, 200, fallbackBody)
    } finally {
      clearTimeout(timer)
      res.off("close", onClose)
    }
  }

  async function handleResponses(req, res, apiKey, rawText, pathForUpstream = "/responses", sub2apiAccountId = null) {
    stats.requests++
    let parsedOriginal
    try {
      parsedOriginal = JSON.parse(rawText)
    } catch {
      jsonResponse(res, 400, errorObj("Request body must be valid JSON"))
      return
    }
    if (!parsedOriginal || typeof parsedOriginal !== "object" || Array.isArray(parsedOriginal)) {
      jsonResponse(res, 400, errorObj("Request body must be a JSON object"))
      return
    }
    if (!("input" in parsedOriginal)) {
      jsonResponse(res, 400, errorObj("Request body must include `input` for /v1/responses"))
      return
    }

    const md5 = keyMd5(apiKey)
    rememberPlainKey(md5, apiKey)
    const isCompactEndpoint = pathForUpstream.endsWith("/compact")
    const url = `${cfg.baseUrl}${pathForUpstream}`
    const cleanModel = resolveModelName(parsedOriginal.model || "gpt-6.3-astra", cfg.modelAliasMap)
    const isClaude = isClaudeModel(cleanModel)
    const isCompaction = isCompactEndpoint || isCompactionRequest(parsedOriginal, isCompactEndpoint ? "/compact" : "/responses")
    if (isCompaction) stats.compactionRequests++

    const wantsStream = isCompactEndpoint ? parsedOriginal.stream === true : parsedOriginal.stream !== false
    const scope = turnLimitScope(url, apiKey, cleanModel, "user")
    const modelScope = turnLimitScope(url, apiKey, cleanModel, "model")

    let normalizedClean
    try {
      normalizedClean = JSON.parse(normalizeResponsesBody(rawText, {
        aliasMap: cfg.modelAliasMap,
        defaultServiceTier: cfg.defaultServiceTier,
        isCompaction,
      }))
    } catch { normalizedClean = parsedOriginal }

    const originalInput = Array.isArray(normalizedClean?.input) ? normalizedClean.input : undefined
    const canPack = !isClaude && Array.isArray(originalInput) && (
      originalInput.filter((item) => item?.role === "user").length > 1 || countResponsesModelTurns(originalInput) > 0
    )
    const isRetrySafe = !isClaude && !hasSideEffectTools(normalizedClean) && typeof normalizedClean?.input !== "undefined"

    const outboundHeaders = buildUpstreamHeaders(req.headers, {
      apiKey,
      model: cleanModel,
      defaultCodexUa: cfg.codexUa,
      minCodexUa: cfg.minCodexUa,
      isCompact: isCompactEndpoint,
    })
    finalizeSessionId(outboundHeaders, normalizedClean, req.headers)

    const temp = poolStats.temperature(md5)
    const ttfbBudgetMs = isCompaction
      ? (cfg.compactTtfbMs || 150000)
      : (temp.isHot ? cfg.hotTtfbMs : (temp.isWarm ? cfg.warmTtfbMs : cfg.coldTtfbMs))
    const preflightBudgetMs = isCompaction
      ? (cfg.compactPreflightMs || 210000)
      : (cfg.preflightBudgetMs > 0
        ? cfg.preflightBudgetMs
        : (temp.isHot ? Math.min(110000, Math.round(cfg.hotTtfbMs * 1.3)) : Math.round(ttfbBudgetMs * 1.5)))

    const requestStartMs = Date.now()
    const clientCtrl = new AbortController()
    const onClientDisconnect = () => {
      if (!res.writableEnded && !clientCtrl.signal.aborted) {
        try { clientCtrl.abort(new Error("client_disconnected")) } catch {}
      }
    }
    res.on("close", onClientDisconnect)
    req.on("aborted", onClientDisconnect)

    const logMeta = (extra) => {
      console.log(JSON.stringify({
        ts: new Date().toISOString(),
        event: "bridge_request",
        model: cleanModel,
        stream: wantsStream,
        compact: isCompaction,
        key_md5: md5.slice(0, 8),
        ...extra,
      }))
    }

    let guardState = null
    const guardModelEnabled = cfg.compactionGuardEnabled && !isCompaction && cfg.compactionModels.includes(cleanModel)
    const explicitSingleSignal = options.overrides?.compactionSignalTokens != null && options.overrides?.compactionModelSignalTokens == null
      ? true
      : (!options.overrides && options.env?.XINGCHI_COMPACTION_SIGNAL_TOKENS && !options.env?.XINGCHI_COMPACTION_MODEL_SIGNALS_JSON)
    const modelSignalTokens = explicitSingleSignal
      ? cfg.compactionSignalTokens
      : (cfg.compactionModelSignalTokens?.[cleanModel] || cfg.compactionSignalTokens || compactionSignalForWindow(cfg.compactionModelWindows?.[cleanModel]))
    if (cfg.compactionGuardEnabled) {
      const obs = contextGuard.observeRequest(
        parsedOriginal,
        cleanModel,
        md5,
        isCompaction ? "/compact" : "/v1/responses",
        cfg.compactionRoundLimit,
      )
      if (guardModelEnabled && !obs.compacting) guardState = obs
    }

    const rememberFeedback = async (feedback) => {
      if (!feedback || !turnLimits) return false
      const plan = planTurnLimitLearning(feedback, originalInput ? countResponsesModelTurns(originalInput) : 0)
      if (!plan) return false
      if (plan.metric === "user") await turnLimits.remember(scope, plan.limit, "user")
      else await turnLimits.remember(modelScope, plan.limit, "model")
      stats.learnedTurnLimits++
      return true
    }

    // Pre-flight key health check: zero upstream I/O for quarantined keys.
    let ownsHalfOpenProbe = false
    const releaseHalfOpen = () => {
      if (ownsHalfOpenProbe) {
        ownsHalfOpenProbe = false
        halfOpenProbes.delete(md5)
        // If this half-open probe failed transiently (never reached a real
        // markSuccess / markDead), keyHealth.check() had pushed deadUntil to
        // now+120s. releaseHalfOpenLease shrinks ONLY that leftover lease down
        // to a short retry delay (15s) instead of leaving a 2-minute zombie
        // quarantine. Genuine markDead (10min+) and markSuccess (0) are untouched.
        if (typeof keyHealth.releaseHalfOpenLease === "function") {
          keyHealth.releaseHalfOpenLease(md5, halfOpenProbes)
        } else {
          keyHealth.releaseProbe(md5, halfOpenProbes)
        }
      }
    }
    if (cfg.deadKeyEnabled) {
      const healthState = keyHealth.check(md5, Date.now(), halfOpenProbes)
      if (healthState === "half_open") {
        ownsHalfOpenProbe = true
        stats.halfOpenProbes++
      } else if (healthState === "dead" || healthState === "soft") {
        if (healthState === "dead") stats.deadKeySheds++
        else stats.softKeySheds++
        logMeta({ action: healthState === "dead" ? "dead_key_shed" : "soft_key_shed", elapsed_ms: Date.now() - requestStartMs })
        if (healthState === "dead") {
          sendFailover(res, "bridge_dead_key_quarantined", { "retry-after": String(cfg.rateLimitSwitchRetryAfterSec) })
        } else {
          sendBuffer(res, 429, Buffer.from(JSON.stringify(RL_SWITCH_BODY)), {
            "retry-after": String(cfg.rateLimitSwitchRetryAfterSec),
            "x-xingchi-failover": "bridge_soft_cooldown_switch",
          })
        }
        return
      }
    }

    const releaseKeySlot = await keyGate.acquire(md5, clientCtrl.signal)
    if (!releaseKeySlot) {
      releaseHalfOpen()
      stats.keyGateRejected++
      logMeta({ action: "key_gate_busy_503", elapsed_ms: Date.now() - requestStartMs })
      sendFailover(res, "bridge_key_slot_busy")
      return
    }

    let turnRetryCount = 0
    let loopRetryCount = 0
    let transportRetryCount = 0
    let rateLimitRetryCount = 0
    let transientRetryCount = 0
    let stallRetryCount = 0
    let stallRotateCount = 0
    let ttfbRetryCount = 0
    const branchRetryCounts = new Map()
    let compactAggressivePacked = false
    let inFlightUserLimit = undefined
    let inFlightModelLimit = undefined
    let uaRetryCount = 0
    let totalAttempts = 0
    let lastSentSerialized = null
    let slotReleased = false
    let streamSlotHeld = false
    const releaseSlotOnce = () => {
      if (!slotReleased) {
        slotReleased = true
        if (!streamSlotHeld) { try { releaseKeySlot() } catch {} }
        releaseHalfOpen()
      }
    }

    try {
      while (true) {
        if (clientCtrl.signal.aborted || res.destroyed || res.writableEnded) {
          releaseSlotOnce()
          return
        }
        totalAttempts++

        const [learnedUser, learnedModel] = turnLimits
          ? await Promise.all([turnLimits.get(scope), turnLimits.get(modelScope)])
          : [undefined, undefined]
        const effectiveLearnedUser = inFlightUserLimit ?? learnedUser
        const effectiveLearnedModel = inFlightModelLimit ?? learnedModel

        const presetModelBudget = canPack
          ? (isCompaction
            ? (effectiveLearnedModel ?? (cfg.presetModelTurns > 0 ? cfg.presetModelTurns : undefined))
            : (effectiveLearnedModel ?? (cfg.presetModelTurns > 0 ? cfg.presetModelTurns : undefined)))
          : effectiveLearnedModel
        const effectiveModelBudget = compactAggressivePacked
          ? Math.min(Number.isSafeInteger(presetModelBudget) ? presetModelBudget : 60, 50)
          : presetModelBudget
        const effectiveUserBudget = compactAggressivePacked
          ? Math.min(Number.isSafeInteger(effectiveLearnedUser) ? effectiveLearnedUser : 40, 30)
          : effectiveLearnedUser

        let serialized
        try {
          serialized = normalizeResponsesBody(rawText, {
            packHistory: canPack ? packResponsesHistory : undefined,
            maxTurns: effectiveUserBudget,
            maxModelTurns: effectiveModelBudget,
            repackQuantum: cfg.repackQuantum,
            aliasMap: cfg.modelAliasMap,
            defaultServiceTier: cfg.defaultServiceTier,
            serviceTierModels: cfg.serviceTierModels,
            isCompaction,
          })
        } catch (err) {
          logMeta({ action: "normalize_failed", error: String(err?.message || err) })
          jsonResponse(res, 500, errorObj("Request normalization failed", "server_error", "normalize_failed"))
          return
        }
        if (turnRetryCount > 0 && serialized === lastSentSerialized) {
          if (isCompaction && !compactAggressivePacked) {
            compactAggressivePacked = true
            turnRetryCount = 0
            continue
          }
          logMeta({ action: "turn_limit_no_change_skip_retry", attempts: totalAttempts - 1 })
          const code = isCompaction ? "session_turn_limit_exceeded" : "context_length_exceeded"
          jsonResponse(res, 400, errorObj(`Session turn limit reached and history packing cannot reduce further; please /compact (${code})`, "invalid_request_error", code))
          return
        }
        lastSentSerialized = serialized

        let attemptBodyText = serialized
        const attemptHeaders = {
          ...outboundHeaders,
          accept: wantsStream && !isCompactEndpoint ? "text/event-stream" : "application/json",
        }
        // Rotate cache/session affinity on loop retry #2 (or later) to escape
        // sticky upstream external-channel loops. Never mutates future turns.
        const affinityRotateIndex = (loopRetryCount >= 2 ? loopRetryCount : 0) + stallRotateCount
        if (affinityRotateIndex >= 1 && isRetrySafe && !isCompaction && (loopRetryCount >= 2 ? cfg.loopRotateCacheKey : true)) {
          try {
            const bodyObj = JSON.parse(serialized)
            rotateCacheAffinity(attemptHeaders, bodyObj, 100 + affinityRotateIndex)
            attemptBodyText = JSON.stringify(bodyObj)
          } catch {}
        }

        poolStats.startAttempt(md5)
        const attemptStart = Date.now()
        const recoveryDeadlineMs = requestStartMs + (cfg.maxRecoveryBudgetMs || 65000)
        const result = await runUpstreamAttempt({
          url,
          headers: attemptHeaders,
          bodyText: attemptBodyText,
          isStream: wantsStream && !isCompactEndpoint,
          isCompaction,
          externalSignal: clientCtrl.signal,
          fetchImpl,
          cfg,
          ttfbBudgetMs,
          preflightBudgetMs,
          canPack,
          isRetrySafe,
          uaRetried: uaRetryCount > 0,
          recoveryDeadlineMs,
        })

        const attemptMs = Date.now() - attemptStart

        if (result.kind === "client_aborted" || clientCtrl.signal.aborted) {
          stats.clientAborts++
          logMeta({ action: "client_aborted", attempts: totalAttempts })
          releaseSlotOnce()
          if (!res.writableEnded && !res.destroyed) res.destroy()
          return
        }

        if (result.kind === "turn_limit") {
          if (keyHealth.clearDead(md5)) stats.keyRevivals++
          let learned = await rememberFeedback(result.feedback)
          if (!learned && turnLimits) learned = true
          if (!learned && !turnLimits) {
            // Turn-limit cache disabled: still learn an in-flight safe budget
            // for this request's retry attempts without persisting to disk.
            const fb = result.feedback
            if (fb?.limit) {
              if (fb.metric === "model") inFlightModelLimit = Math.max(1, fb.limit - 5)
              else inFlightUserLimit = Math.max(1, fb.limit - 5)
            } else if (fb?.rejectedAt) {
              inFlightModelLimit = Math.max(1, Math.floor(fb.rejectedAt / 2))
            } else {
              inFlightModelLimit = 85
            }
            learned = true
          }
          if (learned) {
            const fb = result.feedback
            if (fb?.limit) {
              if (fb.metric === "model") inFlightModelLimit = Math.max(1, fb.limit - 5)
              else inFlightUserLimit = Math.max(1, fb.limit - 5)
            }
          }
          if (isCompaction) {
            if (turnRetryCount === 0) {
              compactAggressivePacked = true
            } else if (!compactAggressivePacked) {
              compactAggressivePacked = true
            }
          }
          const maxTurnTries = isCompaction ? 2 : 1
          if (turnRetryCount < maxTurnTries && (learned || isCompaction)) {
            turnRetryCount++
            stats.turnLimitRetries++
            logMeta({ action: "retry_turn_limit", compact: isCompaction, aggressive: compactAggressivePacked, feedback: { metric: result.feedback?.metric, limit: result.feedback?.limit ?? null, rejectedAt: result.feedback?.rejectedAt ?? null } })
            continue
          }
          logMeta({ action: "turn_limit_unresolved", attempts: totalAttempts })
          const code = isCompaction ? "session_turn_limit_exceeded" : "context_length_exceeded"
          jsonResponse(res, 400, errorObj(`Session turn limit reached and history packing cannot reduce further; please /compact (${code})`, "invalid_request_error", code))
          return
        }

        if (result.kind === "retry_ua") {
          const budgetLeft = cfg.maxRecoveryBudgetMs - (Date.now() - requestStartMs)
          if (cfg.uaRetryEnabled && isRetrySafe && uaRetryCount < 1 && budgetLeft > 300) {
            uaRetryCount++
            stats.uaFallbackRetries++
            logMeta({ action: "retry_ua_fallback", attempt: totalAttempts })
            outboundHeaders["user-agent"] = cfg.minCodexUa
            outboundHeaders.version = cfg.minCodexUa.split("/")[1]?.split("(")[0]?.trim() || "0.178.0"
            await sleepAbortable(250, clientCtrl.signal)
            continue
          }
          sendFailover(res, "upstream_client_check_switch")
          return
        }

        if (result.kind === "dead_key") {
          releaseSlotOnce()
          poolStats.recordPreflightFailure(md5, "dead_key", 401)
          stats.deadKeyHits++
          let until = 0
          if (cfg.deadKeyEnabled) until = keyHealth.markDead(md5, result.upstreamCode || "dead_key")
          logMeta({ action: "dead_key_quarantined", upstream_code: result.upstreamCode, attempts: totalAttempts, until, elapsed_ms: Date.now() - requestStartMs })
          sendFailover(res, "upstream_dead_key_switch", { "retry-after": String(cfg.rateLimitSwitchRetryAfterSec) })
          return
        }

        if (result.kind === "cache_penalty") {
          releaseSlotOnce()
          if (keyHealth.clearDead(md5)) stats.keyRevivals++
          const softUntil = Date.now() + cfg.cachePenaltyCooldownMs
          keyHealth.markSoft(md5, "cache_low_cooldown", cfg.cachePenaltyCooldownMs)
          poolStats.recordRateLimit(md5, "cache_low_cooldown", softUntil)
          stats.cachePenaltySwitches++
          logMeta({ action: "cache_penalty_switch_key", attempts: totalAttempts, elapsed_ms: Date.now() - requestStartMs })
          sendBuffer(res, 429, Buffer.from(JSON.stringify(RL_SWITCH_BODY)), {
            "retry-after": String(cfg.rateLimitSwitchRetryAfterSec),
            "x-xingchi-failover": "cache_low_switch_key",
          })
          return
        }

        if (result.kind === "balance_empty") {
          releaseSlotOnce()
          if (keyHealth.clearDead(md5)) stats.keyRevivals++
          const softUntil = Date.now() + 15 * 60_000
          keyHealth.markSoft(md5, "insufficient_balance", 15 * 60_000)
          poolStats.recordPreflightFailure(md5, "insufficient_balance", 503)
          stats.balanceEmptySwitches++
          logMeta({ action: "balance_empty_switch_key", attempts: totalAttempts, elapsed_ms: Date.now() - requestStartMs })
          sendFailover(res, "upstream_insufficient_balance")
          return
        }

        if (result.kind === "retry") {
          const budgetLeft = cfg.maxRecoveryBudgetMs - (Date.now() - requestStartMs)
          const loopBudgetLeft = (cfg.loopTotalBudgetMs || 10000) - (Date.now() - requestStartMs)
          const progressiveLoopDelay = (result.delayMs || 300) * (loopRetryCount >= 1 ? 2 : 1)
          if (result.retryKind === "loop" && isRetrySafe && loopRetryCount < (cfg.maxLoopRetries ?? 2) && budgetLeft > progressiveLoopDelay && loopBudgetLeft > progressiveLoopDelay) {
            loopRetryCount++
            stats.loopRetries++
            if (loopRetryCount >= 2 && cfg.loopRotateCacheKey) stats.loopCacheRotations++
            logMeta({ action: "retry_loop", attempt: totalAttempts, delay_ms: progressiveLoopDelay, rotate_affinity: loopRetryCount >= 2 && Boolean(cfg.loopRotateCacheKey), attempt_ms: attemptMs })
            await sleepAbortable(progressiveLoopDelay, clientCtrl.signal)
            continue
          }
          if (result.retryKind === "transport" && isRetrySafe && transportRetryCount < 1 && budgetLeft > result.delayMs + 500) {
            transportRetryCount++
            stats.transportRetries++
            logMeta({ action: "retry_transport", attempt: totalAttempts, delay_ms: result.delayMs })
            await sleepAbortable(result.delayMs, clientCtrl.signal)
            continue
          }
          if (result.retryKind === "stall" && isRetrySafe && !result.noRetry) {
            const stallCap = isCompaction ? Math.min(cfg.maxStallRetries ?? 1, 1) : (cfg.maxStallRetries ?? 1)
            const stallDelay = Math.max(100, Math.min(2000, result.delayMs || 400))
            if (stallRetryCount < stallCap && budgetLeft > stallDelay + Math.min(12000, preflightBudgetMs || 15000)) {
              stallRetryCount++
              if (stallRetryCount >= (cfg.stallRotateAfter ?? 1)) stallRotateCount++
              stats.transientRetries++
              logMeta({ action: "retry_stall_redraw", attempt: totalAttempts, delay_ms: stallDelay, rotate_affinity: stallRotateCount > 0, attempt_ms: attemptMs })
              await sleepAbortable(stallDelay, clientCtrl.signal)
              continue
            }
          }
          if (result.retryKind === "ttfb" && isRetrySafe && !result.noRetry) {
            const ttfbCap = isCompaction ? 0 : (cfg.maxTtfbRetries ?? 1)
            // Only spend a same-key TTFB redraw when there is plenty of budget left
            // for at least one more attempt; otherwise switch accounts right now.
            const neededMs = Math.min(ttfbBudgetMs, 20000) + result.delayMs
            if (ttfbRetryCount < ttfbCap && budgetLeft > neededMs) {
              ttfbRetryCount++
              stallRotateCount++ // rotate prompt_cache_key to escape the wedged sticky upstream channel
              stats.transientRetries++
              logMeta({ action: "retry_ttfb_redraw", attempt: totalAttempts, delay_ms: result.delayMs, attempt_ms: attemptMs })
              await sleepAbortable(result.delayMs, clientCtrl.signal)
              continue
            }
          }
          const rlCap = result.routeRateLimit
            ? (cfg.routeRateLimitMaxRetries ?? 0)
            : (cfg.rateLimitMode === "balanced" ? Math.min(cfg.maxRateLimitRetries ?? 1, 1) : (cfg.maxRateLimitRetries ?? 1))
          if (result.retryKind === "transient" && isRetrySafe && !result.noRetry) {
            const maxForBranch = Number.isInteger(result.maxRetries)
              ? Math.min(result.maxRetries, cfg.maxTransientRetries ?? 4)
              : (cfg.maxTransientRetries ?? 4)
            const branchKey = result.bridgeCode || result.logCode || "transient"
            const branchUsed = branchRetryCounts.get(branchKey) || 0
            const delays = Array.isArray(result.delaysMs) && result.delaysMs.length
              ? result.delaysMs
              : (Array.isArray(cfg.transientRetryDelaysMs) && cfg.transientRetryDelaysMs.length ? cfg.transientRetryDelaysMs : [500, 1200, 2200, 3500])
            let delayMs = delays[Math.min(branchUsed, delays.length - 1)] || 600
            const ra = Number(result.retryAfter)
            if (Number.isFinite(ra) && ra > 0 && ra <= 5) delayMs = Math.max(delayMs, ra * 1000)
            if (branchUsed < maxForBranch && budgetLeft > delayMs + 400) {
              branchRetryCounts.set(branchKey, branchUsed + 1)
              transientRetryCount++
              stats.transientRetries++
              logMeta({ action: "retry_transient", reason: result.logCode || branchKey, attempt: totalAttempts, delay_ms: delayMs, attempt_ms: attemptMs })
              await sleepAbortable(delayMs, clientCtrl.signal)
              continue
            }
          }
          const allowRateRetry = cfg.rateLimitMode === "retry" || cfg.rateLimitMode === "balanced"
          if (result.retryKind === "rate_limit" && allowRateRetry && isRetrySafe && rateLimitRetryCount < rlCap && budgetLeft > result.delayMs) {
            const progressiveDelays = cfg.rateLimitRetryDelaysMs || [2000, 5000]
            let delayMs = Array.isArray(progressiveDelays) && progressiveDelays.length
              ? (progressiveDelays[Math.min(rateLimitRetryCount, progressiveDelays.length - 1)] || result.delayMs)
              : result.delayMs
            if (result.retryAfter) {
              const raMs = Number(result.retryAfter) * 1000
              if (Number.isFinite(raMs) && raMs > 0 && raMs <= 5000) delayMs = Math.max(delayMs, raMs)
            }
            if (budgetLeft > delayMs) {
              rateLimitRetryCount++
              stats.rateLimitRetries++
              logMeta({ action: "retry_upstream_rate_limit", attempt: totalAttempts, delay_ms: delayMs })
              await sleepAbortable(delayMs, clientCtrl.signal)
              continue
            }
          }

          releaseSlotOnce()
          const exhaustedFallback = result.fallback || null
          logMeta({ action: "retry_budget_exhausted", retry_kind: result.retryKind, attempts: totalAttempts })
          if (exhaustedFallback) {
            if (exhaustedFallback.rateLimitSwitch) {
              poolStats.recordRateLimit(md5, "rate_limit")
              stats.rateLimitSwitches++
              stats.upstream429++
              const hdrs = { ...(exhaustedFallback.headers || {}) }
              hdrs["retry-after"] = String(cfg.rateLimitSwitchRetryAfterSec || 2)
              hdrs["x-xingchi-failover"] = exhaustedFallback.bridgeCode || "upstream_rate_limit_switch_key"
              sendBuffer(res, 429, exhaustedFallback.body, hdrs)
              return
            }
            sendFailover(res, exhaustedFallback.bridgeCode || exhaustedFallback.logCode || "upstream_retry_exhausted")
            return
          }
          stats.failovers++
          const failCode = result.retryKind === "loop"
            ? "upstream_loop_exhausted"
            : result.retryKind === "rate_limit"
              ? "upstream_rate_limit_switch_key"
              : "upstream_retry_exhausted"
          sendFailover(res, failCode)
          return
        }

        if (result.kind === "failover") {
          releaseSlotOnce()
          // Reaching upstream with an HTTP 5xx (not 401 USER_INACTIVE) proves the
          // account is ACTIVE again on Xingchi — clear any half-open dead mark.
          if (keyHealth.clearDead(md5)) stats.keyRevivals++
          poolStats.recordPreflightFailure(md5, result.logCode, 503)
          stats.failovers++
          logMeta({ action: "failover_503", bridge_code: result.bridgeCode, reason: result.logCode, attempts: totalAttempts, elapsed_ms: Date.now() - requestStartMs })
          if (result.logCode === "client_not_allowed") stats.rejectedClientNotAllowed++
          if (result.logCode === "non_interactive_client_rejected") stats.rejectedNonInteractive++
          sendBuffer(res, 503, result.body, { "x-xingchi-failover": result.bridgeCode, "retry-after": CAPACITY_SHED_RETRY_AFTER_SEC })
          return
        }

        if (result.kind === "rate_limit_switch") {
          releaseSlotOnce()
          poolStats.recordRateLimit(md5, "rate_limit")
          stats.rateLimitSwitches++
          stats.upstream429++
          logMeta({ action: "rate_limit_switch_key", bridge_code: result.bridgeCode, attempts: totalAttempts, elapsed_ms: Date.now() - requestStartMs })
          sendBuffer(res, 429, result.body, {
            "retry-after": String(cfg.rateLimitSwitchRetryAfterSec || 2),
            "x-xingchi-failover": result.bridgeCode || "upstream_rate_limit_switch_key",
          })
          return
        }

        if (result.kind === "passthrough") {
          releaseSlotOnce()
          if (keyHealth.clearDead(md5)) stats.keyRevivals++
          if (result.status >= 500 || result.status === 429) {
            poolStats.recordPreflightFailure(md5, result.logCode, result.status)
          }
          if (result.status === 429) {
            stats.upstream429++
            poolStats.recordRateLimit(md5, "rate_limit")
          } else stats.upstreamClient4xx++
          if (result.logCode === "client_not_allowed") stats.rejectedClientNotAllowed++
          if (result.logCode === "non_interactive_client_rejected") stats.rejectedNonInteractive++
          logMeta({ action: "passthrough_error", status: result.status, reason: result.logCode, attempts: totalAttempts })
          const extraHdrs = { ...(result.headers || {}) }
          if (result.status === 429) {
            if (cfg.rateLimitMode === "failover" || cfg.rateLimitMode === "balanced") {
              // Clean 429 with short Retry-After: sub2api pool_mode immediately
              // switches to the next account, and never touches model_transient_state.
              extraHdrs["retry-after"] = String(cfg.rateLimitSwitchRetryAfterSec || 2)
              extraHdrs["x-xingchi-failover"] = "upstream_rate_limit_switch_key"
            } else {
              const ra = Number(extraHdrs["retry-after"])
              if (!Number.isFinite(ra) || ra > cfg.rateLimitExhaustedRetryAfterSec) {
                extraHdrs["retry-after"] = String(cfg.rateLimitExhaustedRetryAfterSec)
              }
            }
          }
          sendBuffer(res, result.status, result.body, {
            ...extraHdrs,
            "x-xingchi-passthrough": result.logCode,
          })
          return
        }

        if (result.kind === "commit_nonstream" || result.kind === "commit_stream") {
          const wasHalfOpenProbe = ownsHalfOpenProbe
          releaseSlotOnce()
          const revived = keyHealth.markSuccess(md5)
          if (revived && wasHalfOpenProbe) {
            stats.keyRevivals++
            logMeta({ action: "key_revived_half_open", attempts: totalAttempts })
          } else if (revived) {
            stats.keyRevivals++
          }
        }

        if (result.kind === "commit_nonstream") {
          // Response body already buffered in memory by attempt.mjs: safe to release slot now.
          streamSlotHeld = false
          try { releaseKeySlot() } catch {}
          slotReleased = true
          poolStats.recordCommit(md5, result.elapsedMs)
          let outBuf = result.body
          const extraHdrs = {}
          if (guardState && contextGuard.shouldSignal(guardState, cfg.compactionRoundLimit)) {
            try {
              const parsedOut = JSON.parse(outBuf.toString("utf8"))
              const sig = applyNonStreamSignal(parsedOut, modelSignalTokens)
              if (sig.signaled) {
                outBuf = Buffer.from(JSON.stringify(sig.obj), "utf8")
                stats.compactionSignalsSent++
                extraHdrs["x-xingchi-context-signal"] = "compaction"
              }
            } catch {}
          }
          stats.success++
          logMeta({ action: "commit_nonstream", status: result.status, attempts: totalAttempts, elapsed_ms: result.elapsedMs, guard_req: guardState?.requests })
          res.writeHead(200, {
            ...result.headers,
            "content-type": "application/json; charset=utf-8",
            "content-length": outBuf.byteLength,
            "x-xingchi-bridge": BRIDGE_VERSION,
            ...extraHdrs,
          })
          res.end(outBuf)
          return
        }

        if (result.kind === "commit_stream") {
          // CRITICAL: Xingchi counts an active streaming generation against its
          // "10 requests at once" hard limit until the SSE stream FINISHES — not
          // until the first byte arrives. Hold the per-key slot until stream end.
          streamSlotHeld = true
          poolStats.recordCommit(md5, result.elapsedMs)
          logMeta({ action: "commit_stream", attempts: totalAttempts, preflight_ms: result.elapsedMs, guard_req: guardState?.requests })
          const guardEnabledForStream = Boolean(guardState && contextGuard.shouldSignal(guardState, cfg.compactionRoundLimit))
          await forwardCommittedStream(res, result, clientCtrl.signal, cfg.streamIdleTimeoutMs, (reason, extra) => {
            logMeta({ action: reason, ...extra })
          }, (ok) => {
            if (ok) stats.success++
          }, {
            guardEnabled: guardEnabledForStream,
            signalTokens: modelSignalTokens,
            onSignal: () => {
              stats.compactionSignalsSent++
              logMeta({ action: "context_compaction_signal_injected", guard_req: guardState?.requests })
            },
          }).finally(() => {
            streamSlotHeld = false
            try { releaseKeySlot() } catch {}
          })
          return
        }

        releaseSlotOnce()
        sendFailover(res, "bridge_internal_state")
        return
      }
    } finally {
      releaseSlotOnce()
      res.off("close", onClientDisconnect)
      req.off("aborted", onClientDisconnect)
    }
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost")
    try {
      // Support both plain "/v1/responses" and account-scoped
      // "/v1/a<accountId>/responses" (recommended per-account base_url).
      let pathname = url.pathname
      let routeAccountId = null
      // Sub2API's buildOpenAIEndpointURL appends "/v1/responses" when base_url
      // ends in "/v1/a<id>" (non-version suffix), producing "/v1/a<id>/v1/responses".
      // Support both "/v1/a<id>/v1/responses" and "/v1/a<id>/responses" cleanly.
      const mScoped = pathname.match(/^\/(v1\/)?a(\d+)((?:\/v1)?\/(?:responses|responses\/compact|models))$/)
      if (mScoped) {
        routeAccountId = Number(mScoped[2])
        pathname = mScoped[3].replace(/^\/v1/, "")
      }
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
        const hstats = keyHealth.stats()
        jsonResponse(res, 200, { ok: true, service: "xingchi-bridge", version: BRIDGE_VERSION, uptime_ms: Date.now() - stats.startedAt, ...hstats, sync_enabled: cfg.sub2apiSyncEnabled && Boolean(cfg.sub2apiAdminApiKey) })
        return
      }
      if (req.method === "GET" && url.pathname === "/bridge/stats") {
        const rank = poolStats.ranking()
        const hstats = keyHealth.stats()
        jsonResponse(res, 200, {
          ...stats,
          ...hstats,
          version: BRIDGE_VERSION,
          uptime_ms: Date.now() - stats.startedAt,
          hot_keys: rank.filter((r) => r.tier === "hot").length,
          known_keys: rank.length,
          account_bindings: Object.keys(accountMd5ById).length,
          half_open_in_progress: halfOpenProbes.size,
          sync_enabled: cfg.sub2apiSyncEnabled && Boolean(cfg.sub2apiAdminApiKey),
        })
        return
      }
      if (req.method === "GET" && url.pathname === "/bridge/rankings") {
        const healthSnap = keyHealth.snapshot()
        jsonResponse(res, 200, {
          ts: Date.now(),
          version: BRIDGE_VERSION,
          ranking: poolStats.ranking().map((r) => ({
            ...r,
            quarantined: Boolean(healthSnap[r.key_md5] && (healthSnap[r.key_md5].state === "dead" || healthSnap[r.key_md5].state === "half_open_due")),
          })),
          snapshot: poolStats.snapshot(),
          health: healthSnap,
          account_map: { ...accountMd5ById },
        })
        return
      }
      if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models" || url.pathname === "/bridge/models" || url.pathname === "/api/codex/models")) {
        const apiKey = extractApiKey(req)
        if (!apiKey) {
          jsonResponse(res, 401, errorObj("Missing API key (Authorization: Bearer <key>)"))
          return
        }
        if (routeAccountId) learnAccountBinding(routeAccountId, keyMd5(apiKey))
        await handleModels(req, res, apiKey)
        return
      }
      if (req.method === "POST" && (
        pathname === "/v1/responses" || pathname === "/responses" ||
        pathname === "/v1/responses/compact" || pathname === "/responses/compact"
      )) {
        const apiKey = extractApiKey(req)
        if (!apiKey) {
          jsonResponse(res, 401, errorObj("Missing API key (Authorization: Bearer <key>)"))
          return
        }
        if (routeAccountId) learnAccountBinding(routeAccountId, keyMd5(apiKey))
        if (stats.inflight >= cfg.maxInFlight) {
          jsonResponse(res, 429, errorObj("Bridge in-flight capacity reached; retry shortly", "rate_limit_error", "bridge_capacity"), {
            "retry-after": "1",
            "x-xingchi-bridge-overload": "1",
            "x-xingchi-bridge": BRIDGE_VERSION,
          })
          return
        }
        stats.inflight++
        try {
          const rawText = await readRequestBody(req, cfg.maxBodyBytes)
          const upstreamSuffix = pathname.endsWith("/compact") ? "/responses/compact" : "/responses"
          await handleResponses(req, res, apiKey, rawText, upstreamSuffix, routeAccountId)
        } catch (err) {
          if (!res.writableEnded && !res.destroyed) {
            if (err?.statusCode === 413) {
              jsonResponse(res, 400, errorObj("Request body exceeds size limit", "invalid_request_error", "request_too_large"))
            } else {
              jsonResponse(res, 503, CAPACITY_SHED_BODY("bridge_internal_error"))
            }
          }
        } finally {
          stats.inflight--
        }
        return
      }
      jsonResponse(res, 404, errorObj("Not found. This bridge serves /v1/responses, /v1/responses/compact and /v1/models.", "invalid_request_error", "not_found"))
    } catch (err) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: "unhandled_error", error: String(err?.message || err) }))
      if (!res.headersSent) jsonResponse(res, 503, CAPACITY_SHED_BODY("bridge_exception"))
      else if (!res.writableEnded) res.end()
    }
  })

  server.requestTimeout = 0
  server.headersTimeout = 60000
  server.keepAliveTimeout = 5000
  const origClose = server.close.bind(server)
  server.close = (cb) => {
    probeStopped = true
    if (probeTimer) clearInterval(probeTimer)
    try { syncer.stop() } catch {}
    try { poolStats.close() } catch {}
    try { contextGuard.close() } catch {}
    try { keyHealth.close() } catch {}
    try { server.closeAllConnections?.() } catch {}
    return origClose(cb)
  }
  server.__startSyncer = () => syncer.start()
  server.__tickSyncNow = () => syncer.tickNow()
  server.__startProber = () => {
    if (probeTimer || !cfg.deadKeyProbeEnabled || !cfg.deadKeyEnabled) return
    probeTimer = setInterval(() => { runDeadKeyProbes().catch(() => {}) }, cfg.deadKeyProbeIntervalMs)
    probeTimer.unref?.()
  }
  server.__runProbesNow = () => runDeadKeyProbes()
  server.__health = { keyHealth, poolStats, learnAccountBinding }
  return server
}
async function forwardCommittedStream(res, result, externalSignal, idleTimeoutMs, logFn, onDone, signalOpts = {}) {
  const headers = {
    ...result.headers,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-xingchi-bridge": BRIDGE_VERSION,
  }
  if (signalOpts.guardEnabled) headers["x-xingchi-context-signal"] = "compaction"
  res.writeHead(200, headers)
  res.flushHeaders?.()

  let clientClosed = false
  const onClose = () => { clientClosed = true }
  res.once("close", onClose)

  const writeBuf = async (buf) => {
    if (!buf || !buf.length || clientClosed || res.destroyed || externalSignal.aborted) return false
    try {
      if (!res.write(buf)) {
        await new Promise((resolve) => {
          let finished = false
          const finish = () => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            res.off("drain", finish)
            externalSignal.removeEventListener("abort", finish)
            resolve()
          }
          const timer = setTimeout(finish, 30000)
          res.once("drain", finish)
          externalSignal.addEventListener("abort", finish, { once: true })
        })
      }
      return !res.writableEnded && !res.destroyed
    } catch {
      return false
    }
  }

  const transformer = createSignalSseTransformer({
    enabled: Boolean(signalOpts.guardEnabled),
    signalTokens: signalOpts.signalTokens || 460000,
    onSignal: signalOpts.onSignal || (() => {}),
  })

  let completed = false
  let sawTerminalEvent = false
  let sawFailureTerminal = false
  const terminalSplitter = new SseSplitter()
  const checkTerminalChunk = (chunk) => {
    if (sawTerminalEvent || !chunk || !chunk.byteLength) return
    for (const ev of terminalSplitter.push(chunk)) {
      const cls = classifyStreamEvent(ev)
      if (cls === "terminal_ok" || ev.type === "response.done") {
        sawTerminalEvent = true
        return
      }
      if (cls === "failure_event") {
        // Upstream itself emitted a terminal failure frame (e.g. response.failed):
        // forward it verbatim without appending a duplicate synthetic failure.
        sawFailureTerminal = true
      }
    }
  }
  try {
    for (const b of result.bufferedChunks || []) {
      checkTerminalChunk(b)
      const out = transformer.push(b)
      if (out.length > 0 && !(await writeBuf(out))) break
    }
    while (!clientClosed && !externalSignal.aborted && !res.destroyed) {
      let timer
      const readPromise = result.reader.read()
      readPromise.catch(() => {})
      let onExt
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ idle: true }), idleTimeoutMs)
        onExt = () => resolve({ aborted: true })
        externalSignal.addEventListener("abort", onExt, { once: true })
      })
      let next
      try {
        next = await Promise.race([readPromise, timeoutPromise])
      } finally {
        clearTimeout(timer)
        if (onExt) externalSignal.removeEventListener("abort", onExt)
      }
      if (next?.aborted || externalSignal.aborted) break
      if (next?.idle) {
        logFn("stream_idle_timeout_after_commit", { idle_ms: idleTimeoutMs })
        try { result.ctrl.abort(new Error("stream_idle_timeout")) } catch {}
        if (!sawFailureTerminal) await writeBuf(Buffer.from(STREAM_FAILED_IDLE_EVENT))
        break
      }
      if (!next || next.done) {
        await writeBuf(transformer.flush())
        for (const ev of terminalSplitter.flush()) {
          const cls = classifyStreamEvent(ev)
          if (cls === "terminal_ok" || ev.type === "response.done") sawTerminalEvent = true
          else if (cls === "failure_event") sawFailureTerminal = true
        }
        if (!sawTerminalEvent && !sawFailureTerminal) {
          logFn("stream_premature_eof_after_commit", {})
          await writeBuf(Buffer.from(STREAM_FAILED_CAPACITY_EVENT))
        }
        break
      }
      if (next.value) {
        checkTerminalChunk(next.value)
        const out = transformer.push(next.value)
        if (out.length > 0 && !(await writeBuf(out))) break
      }
    }
    completed = sawTerminalEvent || sawFailureTerminal
  } catch (err) {
    logFn("stream_error_after_commit", { error: String(err?.message || err).slice(0, 160) })
    if (!sawTerminalEvent && !sawFailureTerminal && !clientClosed && !externalSignal.aborted && !res.writableEnded) {
      await writeBuf(Buffer.from(STREAM_FAILED_CAPACITY_EVENT))
    }
  } finally {
    res.off("close", onClose)
    try { if (clientClosed || externalSignal.aborted) result.ctrl.abort() } catch {}
    try { await result.reader?.cancel() } catch {}
    try { result.reader?.releaseLock() } catch {}
    onDone(completed)
    if (!res.writableEnded && !res.destroyed) res.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createBridgeServer()
  const cfg = createConfig(process.env)
  server.listen(cfg.port, cfg.host, () => {
    server.__startSyncer?.()
    server.__startProber?.()
    console.log(JSON.stringify({ event: "listening", version: BRIDGE_VERSION, host: cfg.host, port: cfg.port, upstream: cfg.baseUrl }))
  })
  const shutdown = () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
}

