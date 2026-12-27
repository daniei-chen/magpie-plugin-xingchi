import { isTurnLimit, parseTurnFeedback } from "../vendor/turn-limits.mjs"
import {
  isClientRejection, isNonInteractiveClientRejection, recoveryKind,
} from "../vendor/recovery.mjs"

const BILLING_UNAVAILABLE_RE = /billing_service_error|billing_service_unavailable|Billing service temporarily unavailable/i
const AUTH_OVERLOADED = /api_key_auth_overloaded|API key authentication is temporarily unavailable/i
const LOOP_RE = /loop[_ ]?detected|request[_ ]?loop|looped back|request_loop_detected/i
const CONCURRENCY_LIMIT = /gateway_concurrency_limit|Concurrency limit exceeded for user|concurrency limit exceeded/i
const AT_ONCE_LIMIT = /\b\d+\s+requests?\s+at\s+once\b|set to queue none|all in use, and it is set to queue/i
const QUEUE_FULL = /gateway_queue_full|Too many pending requests/i
const UPSTREAM_RATE_LIMIT = /Upstream rate limit exceeded/i
const CACHE_LOW_PENALTY = /缓存命中率|cache hit rate.*(?:low|below)/i
const UPSTREAM_RATE_CODE = /route_rate_limit_exceeded|rate_limit_exceeded|rate_limit_error/i
const SESSION_REQUEST_LIMIT = /已达到\s*\d+\s*次请求上限|limit of \d+ requests|session_request_limit/i
const USER_INACTIVE_RE = /USER_INACTIVE|User account is not active|user account is inactive|account is not active|user_disabled|account_disabled/i
const INVALID_KEY_RE = /invalid_api_key|invalid api key|Incorrect API key|invalid api token|token_invalid|api key is invalid|API key is inactive|api_key_not_found|密钥无效|无效的密钥/i
const UNBOUND_GROUP_RE = /not assigned to any group|not bound to (?:any )?group|未绑定(?:任何)?分组|未加入(?:任何)?分组|no group assigned|key has no group/i
const BALANCE_EMPTY_RE = /insufficient[_ ]+(?:dedicated[_ ]+)?(?:quota|balance)|余额不足|专属余额不足/i
const UA_RETRYABLE_REJECT_RE = /missing_engine_fingerprint|仅支持最新交互式官方编程客户端|请使用最新.*Codex|codex_cli_only|version.*too old|客户端版本.*过低/i
const MODEL_UNAVAILABLE = /model(?:[_ ]+is)?[_ ]*(?:not[_ ]?found|unavailable|not[_ ]?available|does[_ ]?not[_ ]?exist)|Model "[^"]+" is not supported|is not supported by any configured accounts/i
const TOOL_CHANNEL_HINT = /requires Responses for tool calls|only supports Chat Completions|本站已停用 \/v1\/chat\/completions|chat_completions_disabled/i
const CONTEXT_WINDOW = /context_length_exceeded|context_too_large|maximum context length|context window.*(?:exceed|too large|too long)/i
const SAFETY_FILTER = /potentially violating our usage policy|Request blocked by safety|moderation_blocked|content_filter_policy/i
const UPSTREAM_ACCESS_FORBIDDEN = /Upstream access forbidden|upstream_error.{0,40}access forbidden|ext-channel.*(?:forbidden|disabled)/i

// Sub2API OpenAI gateway contract (verified against v0.2.28 service/openai_gateway_upstream_errors.go):
// - Message containing "server is overloaded" marks RequestScopedTransient = true, which short-circuits
//   handleOpenAIAccountUpstreamError (NO model_transient cooldown, NO 429/5xx rate-limit write, NO temp_unschedulable rules).
// - Retry-After > 8s makes openAICapacityShedAllowsSameAccountRetry() false, so RetryableOnSameAccount = false:
//   Sub2API switches to the next account instead of spinning on this one.
// - On failover exhaustion Sub2API emits HTTP 503 with error.type "server_error" (Codex treats this as a
//   retryable server error, NOT the fatal "server_is_overloaded" capacity stop).
export const CAPACITY_SHED_MESSAGE = "Server is overloaded (upstream queue busy), please retry shortly"
export const CAPACITY_SHED_RETRY_AFTER_SEC = "9"

export function buildCapacityShedBody(extraMessage = "") {
  const msg = extraMessage ? `${CAPACITY_SHED_MESSAGE}: ${String(extraMessage).slice(0, 200)}` : CAPACITY_SHED_MESSAGE
  return {
    error: {
      message: msg,
      type: "server_error",
      code: "server_error",
    },
  }
}
const UPSTREAM_ERROR_CODE_SET = new Set([
  "request_loop_detected", "loop_detected", "gateway_concurrency_limit", "gateway_queue_full",
  "billing_service_error", "api_key_auth_overloaded", "route_rate_limit_exceeded",
  "rate_limit_exceeded", "server_error", "upstream_error", "service_unavailable",
  "upstream_unavailable", "internal_error", "bad_gateway", "gateway_timeout",
])

function codeToString(code) {
  if (typeof code === "string") return code.trim()
  if (typeof code === "number" && Number.isFinite(code)) return String(code)
  return ""
}

function hasRealOutputPayload(payload) {
  if (!payload || typeof payload !== "object") return false
  const targets = [payload, payload.response].filter((v) => v && typeof v === "object")
  for (const v of targets) {
    if (Array.isArray(v.output) && v.output.length > 0) return true
    if (typeof v.output_text === "string" && v.output_text.trim().length > 0) return true
    if (Array.isArray(v.choices) && v.choices.length > 0) return true
  }
  return false
}

export function extractFailureShape(payload, httpStatus = 200, eventType = "") {
  if (payload === null || payload === undefined) {
    if (httpStatus >= 400) return bareHttpFailure(httpStatus, "Upstream HTTP " + httpStatus)
    return null
  }
  if (typeof payload === "string") {
    const trimmed = payload.trim()
    if (!trimmed) return httpStatus >= 400 ? bareHttpFailure(httpStatus, "") : null
    try {
      return extractFailureShape(JSON.parse(trimmed), httpStatus, eventType)
    } catch {
      if (httpStatus >= 400) return bareHttpFailure(httpStatus, trimmed.slice(0, 500))
      if (eventType === "error" || eventType === "response.failed") {
        return makeShape(httpStatus >= 400 ? httpStatus : 503, "upstream_error", "upstream_error", trimmed.slice(0, 500), null)
      }
      return null
    }
  }
  if (typeof payload !== "object" || Array.isArray(payload)) {
    return httpStatus >= 400 ? bareHttpFailure(httpStatus, String(payload).slice(0, 300)) : null
  }
  if (httpStatus < 400) {
    const st = payload.status || payload.response?.status
    if ((st === "completed" || st === "incomplete") && payload.error == null && payload.response?.error == null) {
      return null
    }
  }

  const type = String(eventType || payload.type || "")
  const respError = payload.response?.error
  const topError = payload.error
  const isFailedEvent = type === "response.failed" || type === "response.error" || type === "error"
  const respFailed = payload.response?.status === "failed" || payload.status === "failed"
  const errObjCandidate = respError || topError
  const hasErrorField = errObjCandidate !== null && errObjCandidate !== undefined && errObjCandidate !== ""
  const topCode = codeToString(payload.code)
  const topMessage = typeof payload.message === "string" ? payload.message : ""
  const topCodeIsError = topCode !== "" && (
    UPSTREAM_ERROR_CODE_SET.has(topCode.toLowerCase()) ||
    (/^\d{3}$/.test(topCode) && Number(topCode) >= 400) ||
    topCode.startsWith("http_") ||
    (/error|limit|overload|unavailable|timeout|denied|forbidden|invalid|blocked|exceeded/i.test(topCode) && topMessage !== "")
  )
  const bareCodeMessage = !hasRealOutputPayload(payload) && (
    (topCode !== "" && topMessage !== "" && (httpStatus >= 400 || topCodeIsError || !String(payload.type || "").startsWith("response."))) ||
    (httpStatus >= 400 && topMessage !== "")
  )
  if (!isFailedEvent && !respFailed && !hasErrorField && !bareCodeMessage && !(httpStatus >= 400 && !hasRealOutputPayload(payload))) {
    return null
  }
  if (httpStatus < 400 && hasRealOutputPayload(payload) && !isFailedEvent && !respFailed && !hasErrorField) {
    return null
  }

  let errObj = null
  if (respError && typeof respError === "object") errObj = respError
  else if (topError && typeof topError === "object") errObj = topError
  else if (typeof topError === "string" || typeof respError === "string") errObj = { message: topError || respError }
  else if (topCode || topMessage) errObj = { code: topCode, message: topMessage }

  const code = codeToString(errObj?.code) || topCode || (httpStatus >= 400 ? `http_${httpStatus}` : "upstream_error")
  const errType = String(errObj?.type || (payload.type === "error" ? "error" : ""))
  const message = String(
    (typeof errObj?.message === "string" ? errObj.message : "") ||
    (typeof payload.detail === "string" ? payload.detail : "") ||
    topMessage ||
    (httpStatus >= 400 ? `Upstream HTTP ${httpStatus}` : "Upstream stream error")
  ).slice(0, 1000)

  let status = Number.isInteger(payload?.response?.status_code)
    ? payload.response.status_code
    : (Number.isInteger(payload?.status_code) ? payload.status_code : undefined)
  if (status === undefined || status === null || status < 400) {
    status = undefined
  }
  const combinedText = `${code} ${errType} ${message}`
  if (!status) {
    if (LOOP_RE.test(combinedText)) status = 400
    else if (AT_ONCE_LIMIT.test(combinedText)) status = 503
    else if (CONCURRENCY_LIMIT.test(combinedText)) status = 503
    else if (QUEUE_FULL.test(combinedText)) status = 429
    else if (CACHE_LOW_PENALTY.test(combinedText)) status = 429
    else if (UPSTREAM_RATE_LIMIT.test(combinedText)) status = 429
    else if (UPSTREAM_RATE_CODE.test(combinedText) || /too many requests/i.test(combinedText)) status = 429
    else if (/session_turn_limit|turn[_ ]?limit|达到上限.*轮/i.test(combinedText)) status = 400
    else if (AUTH_OVERLOADED.test(combinedText) || BILLING_UNAVAILABLE_RE.test(combinedText) ||
      /overloaded|upstream_error|server_error|internal_error|service[_ ]?unavailable|temporarily unavailable|timeout|connection lost|stream timed out|HTTP\/2 stream failed|unexpected EOF/i.test(combinedText)) status = 503
    else if (isClientRejection(combinedText)) status = 403
    else if (/invalid[_ ]?api[_ ]?key|unauthori[sz]ed|incorrect api key/i.test(combinedText)) status = 401
    else if (CONTEXT_WINDOW.test(combinedText)) status = 400
    else if (/invalid[_ ]?(?:request|parameter|model|argument)/i.test(combinedText)) status = 400
    else if (httpStatus >= 400) status = httpStatus
    else status = 503
  }
  if (httpStatus >= 400 && status >= 400) {
    if (code === String(httpStatus) || code === `http_${httpStatus}`) status = httpStatus
  }

  return makeShape(status, code, errType, message, payload, httpStatus)
}

function bareHttpFailure(status, text) {
  return makeShape(status, `http_${status}`, "upstream_error", text || `Upstream HTTP ${status}`, null, status)
}

function makeShape(status, code, type, message, raw, httpStatus = status) {
  const full = `${code} ${type} ${message}`
  let effectiveStatus = status
  const isDeadKey = USER_INACTIVE_RE.test(full) || INVALID_KEY_RE.test(full) || UNBOUND_GROUP_RE.test(full)
  if (isDeadKey) effectiveStatus = 401
  else if (LOOP_RE.test(full)) effectiveStatus = 502
  else if (AT_ONCE_LIMIT.test(full)) effectiveStatus = status >= 400 ? status : 429
  else if (CONCURRENCY_LIMIT.test(full) || BILLING_UNAVAILABLE_RE.test(full) || AUTH_OVERLOADED.test(full)) effectiveStatus = 503
  else if (UPSTREAM_RATE_LIMIT.test(full) || UPSTREAM_RATE_CODE.test(full)) effectiveStatus = 429
  const kind = isDeadKey ? undefined : recoveryKind({ message, code, type, status: effectiveStatus })
  return {
    status,
    httpStatus,
    code,
    type,
    message,
    raw,
    feedback: parseTurnFeedback(raw || { error: { code, message } }),
    kind: kind || (status >= 500 ? "transient" : undefined),
    isLoop: LOOP_RE.test(full),
    isConcurrencyLimit: CONCURRENCY_LIMIT.test(full),
    isAtOnceLimit: AT_ONCE_LIMIT.test(full),
    isUpstreamAccessForbidden: UPSTREAM_ACCESS_FORBIDDEN.test(full),
    isQueueFull: QUEUE_FULL.test(full),
    isUpstreamRateLimit: UPSTREAM_RATE_LIMIT.test(full),
    isCacheLowPenalty: CACHE_LOW_PENALTY.test(full),
    isTurnLimitError: code === "session_turn_limit_exceeded" || /turn[_ ]?limit|模型已回复\s*\d+\s*轮.*达到上限/i.test(full),
    isSessionRequestLimit: SESSION_REQUEST_LIMIT.test(full),
    clientNotAllowed: code === "client_not_allowed" || isClientRejection(full),
    nonInteractive: isNonInteractiveClientRejection(full),
    isDeadKey,
    isRouteRateLimit: /route_rate_limit_exceeded|Rate limit exceeded/i.test(`${code} ${message}`) && !UPSTREAM_RATE_LIMIT.test(message),
    isBalanceEmpty: BALANCE_EMPTY_RE.test(full) && !BILLING_UNAVAILABLE_RE.test(full),
    isUaRetryableReject: UA_RETRYABLE_REJECT_RE.test(full) && !isNonInteractiveClientRejection(full),
  }
}

export function parseRetryAfterSeconds(value, now = Date.now()) {
  const text = String(value || "").trim()
  if (!text) return undefined
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.min(3600, Number(text))
  const ts = Date.parse(text)
  if (Number.isFinite(ts)) return Math.max(0, Math.min(3600, (ts - now) / 1000))
  return undefined
}

export function planTurnLimitLearning(feedback, sentModels) {
  if (!feedback || typeof feedback !== "object") return null
  if (feedback.metric === "user") {
    return isTurnLimit(feedback.limit) ? { metric: "user", limit: feedback.limit } : null
  }
  if (feedback.metric === "model") {
    if (isTurnLimit(feedback.limit)) {
      const proposed = Math.max(0, feedback.limit - 5)
      return proposed < sentModels ? { metric: "model", limit: proposed } : null
    }
    if (Number.isSafeInteger(feedback.rejectedAt) && feedback.rejectedAt > 0 && sentModels > 0) {
      const basis = Math.min(feedback.rejectedAt, sentModels)
      const proposed = Math.max(0, Math.floor(basis / 2) - 2)
      return proposed < sentModels ? { metric: "model", limit: proposed } : null
    }
  }
  return null
}

export function decidePreflightAction(shape, { canPack = true, isRetrySafe = true, isCompaction = false, rateLimitMode = "retry", uaRetried = false } = {}) {
  if (!shape) return { action: "failover_503", bridgeCode: "upstream_unknown_error", logCode: "unknown" }
  const full = `${shape.code} ${shape.type} ${shape.message}`

  if (shape.isDeadKey) {
    return { action: "dead_key", bridgeCode: "upstream_dead_key_switch", logCode: "dead_key" }
  }
  if (shape.nonInteractive) {
    // Non-interactive rejection is bound to the harness (codex exec), NOT to
    // the key. Switching 8 more keys would hit the exact same 403 and trigger
    // Sub2API `HandleUpstreamModelNotFound` on body keywords. Return a clean
    // 400 with an explicit message (sub2api never penalizes 400 in pool_mode,
    // Codex stops retrying instead of hammering all keys).
    return { action: "passthrough", status: 400, passthroughKind: "non_interactive_rejected", sanitize: "non_interactive_400" }
  }
  if (shape.clientNotAllowed) {
    if (!uaRetried) return { action: "retry_ua", bridgeCode: "ua_fallback_retry", logCode: "client_not_allowed_ua_retry" }
    return { action: "failover_503", bridgeCode: "upstream_client_check_failed", logCode: "client_not_allowed" }
  }
  if (shape.isUaRetryableReject && !uaRetried) {
    return { action: "retry_ua", bridgeCode: "ua_fallback_retry", logCode: "ua_version_retry" }
  }
  if ((shape.feedback || (shape.isTurnLimitError && shape.status === 400)) && canPack) {
    const feedback = shape.feedback || { metric: "user", limit: 95 }
    return { action: "retry_turn", feedback }
  }
  if ((shape.feedback || (shape.isTurnLimitError && shape.status === 400)) && !canPack) {
    return {
      action: "passthrough",
      status: 400,
      passthroughKind: isCompaction ? "compact_turn_limit" : "session_turn_limit",
      sanitize: isCompaction ? "compact_turn_limit" : "turn_limit",
    }
  }
  if (shape.isLoop) {
    if (isRetrySafe) return { action: "retry_loop" }
    return { action: "failover_503", bridgeCode: "upstream_loop_no_replay", logCode: "loop_detected_no_replay" }
  }
  if (shape.isSessionRequestLimit) {
    // Session request-count cap is bound to the session, not the key. Switching
    // keys wastes every live key on the exact same cap. For normal turns we let
    // Codex run its NATIVE /compact via a context_length_exceeded signal (handled
    // in adapter.mjs), which resets turn history cleanly.
    return {
      action: "passthrough",
      status: 400,
      passthroughKind: isCompaction ? "compact_session_request_limit" : "session_request_limit",
      sanitize: isCompaction ? "session_request_limit_compact" : "session_request_limit",
    }
  }
  if (shape.isCacheLowPenalty) {
    // Cache-penalty belongs to ONE key's warmup state. Shed to another key and
    // cool this key locally rather than making the user wait 30s.
    return { action: "cache_penalty", bridgeCode: "cache_low_switch_key", logCode: "cache_low_cooldown" }
  }
  if (shape.isAtOnceLimit) {
    // Key's 10 concurrent slots are full. Another pool account has idle slots,
    // so shed immediately via zero-penalty capacity-shed (Retry-After: 9 ensures
    // Sub2API skips same-account retry and switches to an idle account at once).
    return { action: "failover_503", bridgeCode: "upstream_key_slots_full", logCode: "at_once_concurrency_limit" }
  }
  if (shape.isConcurrencyLimit || (shape.status === 503 && /concurrency[_ ]?limit/i.test(full))) {
    if (isRetrySafe) {
      return {
        action: "retry_transient",
        bridgeCode: "upstream_concurrency_limit",
        logCode: "gateway_concurrency_limit",
        maxRetries: 2,
        delaysMs: [1000, 2000],
      }
    }
    return { action: "failover_503", bridgeCode: "upstream_concurrency_limit", logCode: "gateway_concurrency_limit" }
  }
  if (shape.isUpstreamAccessForbidden) {
    // ext-channel upstream access forbidden is an upstream channel pool fault,
    // NOT this key being banned. Retry briefly on the same key to draw another
    // ext-channel, then shed with zero account penalty.
    if (isRetrySafe) {
      return {
        action: "retry_transient",
        bridgeCode: "upstream_channel_forbidden",
        logCode: "upstream_access_forbidden",
        maxRetries: 2,
        delaysMs: [400, 900],
      }
    }
    return { action: "failover_503", bridgeCode: "upstream_channel_forbidden", logCode: "upstream_access_forbidden" }
  }
  if (shape.isQueueFull || shape.status === 429 || shape.isUpstreamRateLimit) {
    if (isRetrySafe && (rateLimitMode === "retry" || rateLimitMode === "balanced")) {
      return { action: "retry_rate_limit", maxDelaySec: 5, routeRateLimit: Boolean(shape.isRouteRateLimit) }
    }
    // Clean 429 passthrough (sanitized message, code rate_limit_exceeded, short
    // Retry-After set by adapter.mjs). Pool-mode Sub2API switches to the next
    // account on 429 WITHOUT triggering model_transient_state cooldowns.
    return { action: "passthrough", status: 429, passthroughKind: "rate_limit", sanitize: "rate_limit" }
  }
  if (/billing_service_error|Billing service temporarily unavailable|billing_service_unavailable/i.test(full)) {
    return { action: "failover_503", bridgeCode: "upstream_billing_unavailable", logCode: "billing_service_unavailable" }
  }
  if (shape.isBalanceEmpty || /insufficient[_ ]+(?:dedicated[_ ]+)?(?:quota|balance)/i.test(full)) {
    return { action: "balance_empty", bridgeCode: "upstream_insufficient_balance", logCode: "insufficient_balance" }
  }
  if (AUTH_OVERLOADED.test(full)) {
    return { action: "failover_503", bridgeCode: "upstream_auth_overloaded", logCode: "api_key_auth_overloaded" }
  }
  if (CONTEXT_WINDOW.test(full)) {
    return { action: "passthrough", status: 400, passthroughKind: "context_length", sanitize: "context_length" }
  }
  if (SAFETY_FILTER.test(`${shape.type} ${shape.message}`) && !codeIs(shape.code, "cyber_policy")) {
    return { action: "passthrough", status: 400, passthroughKind: "content_policy", sanitize: "content_policy" }
  }
  if ([401, 402, 403, 404, 405, 407].includes(shape.status)) {
    if (TOOL_CHANNEL_HINT.test(shape.message)) {
      return { action: "failover_503", bridgeCode: "upstream_tool_channel_mismatch", logCode: "tool_channel_mismatch" }
    }
    return { action: "failover_503", bridgeCode: `upstream_http_${shape.status}_switch`, logCode: `http_${shape.status}_account_or_route` }
  }
  if (MODEL_UNAVAILABLE.test(full) || TOOL_CHANNEL_HINT.test(shape.message)) {
    return {
      action: "failover_503",
      bridgeCode: TOOL_CHANNEL_HINT.test(shape.message) ? "upstream_tool_channel_mismatch" : "upstream_model_channel_unavailable",
      logCode: TOOL_CHANNEL_HINT.test(shape.message) ? "tool_channel_mismatch" : "model_channel_unavailable",
    }
  }
  if ([400, 409, 413, 422].includes(shape.status)) {
    if (isOpenAITransient400(shape.message)) {
      return { action: "failover_503", bridgeCode: "upstream_transient_400", logCode: "transient_400" }
    }
    return { action: "passthrough", status: shape.status, passthroughKind: "bad_request", sanitize: "bad_request" }
  }
  if (shape.status === 408 || shape.status >= 500 || !shape.status) {
    // Fast pre-queue 503/502 (e.g. {"message":"Service temporarily unavailable"}
    // returned in ~0.2s) is upstream queue admission shedding — a short
    // same-key retry punches through exactly like Magpie's tries=2..7.
    if (isRetrySafe) {
      return { action: "retry_transient", bridgeCode: "upstream_transient_retry", logCode: "upstream_transient" }
    }
    return { action: "failover_503", bridgeCode: "upstream_overloaded", logCode: "upstream_5xx" }
  }
  return { action: "passthrough", status: 400, passthroughKind: "client_error", sanitize: "bad_request" }
}

function codeIs(code, expected) {
  return String(code || "").toLowerCase() === expected
}

function isOpenAITransient400(message) {
  return /An error occurred while processing your request|Upstream request failed|Upstream service temporarily unavailable|Upstream response stream timed out|connection lost mid-reply/i.test(message || "")
}

export function buildPassthroughErrorBody(kind, shape, headers = {}) {
  let msg = String(shape?.message || "").replace(/request id [a-z0-9-]+/gi, "").replace(/\s{2,}/g, " ").trim().slice(0, 400)
  if (/^(event:|data:|\{)/.test(msg)) {
    let extracted = ""
    for (const line of msg.split(/\r?\n/)) {
      const dl = line.startsWith("data:") ? line.slice(5).trim() : line.trim()
      if (!dl || dl === "[DONE]") continue
      try {
        const j = JSON.parse(dl)
        const m = j?.error?.message || j?.response?.error?.message || j?.message
        if (m) extracted = String(m)
      } catch {}
    }
    msg = extracted
  }
  if (kind === "rate_limit") {
    const raHeader = headers["retry-after"] || headers["Retry-After"]
    const ra = parseRetryAfterSeconds(raHeader)
    const safeRa = ra !== undefined ? String(Math.max(1, Math.min(60, Math.round(ra)))) : "5"
    return {
      obj: { error: { message: msg && !/not allowed|cyber_policy|insufficient.*balance/i.test(msg) ? msg : "Upstream rate limit exceeded, please retry later", type: "rate_limit_error", code: "rate_limit_exceeded" } },
      retryAfter: safeRa,
    }
  }
  if (kind === "cache_low") {
    return {
      obj: { error: { message: `上游账号缓存预热冷却中（缓存命中率保护），请稍后重试或压缩上下文 (cache warmup cooldown, cache hit rate low)`, type: "rate_limit_error", code: "rate_limit_exceeded" } },
      retryAfter: "30",
    }
  }
  if (kind === "session_request_limit") {
    return {
      obj: {
        error: {
          message: "This Xingchi session reached its maximum request count (context_length_exceeded: turn budget full). Auto-compacting conversation history (session_request_limit).",
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      },
    }
  }
  if (kind === "session_request_limit_compact") {
    return {
      obj: {
        error: {
          message: "This Xingchi session reached its maximum request count and compaction also hit the limit. Please start a new session with /new (session_request_limit).",
          type: "invalid_request_error",
          code: "session_request_limit_exceeded",
        },
      },
    }
  }
  if (kind === "non_interactive" || kind === "client_not_allowed") {
    return {
      obj: { error: { message: "This model requires an interactive Codex client session (headless batch requests are not supported by this channel)", type: "permission_error", code: "client_not_allowed" } },
    }
  }
  if (kind === "non_interactive_400") {
    return {
      obj: { error: { message: "This channel only accepts interactive Codex client sessions (headless batch / codex exec is rejected upstream; code: non_interactive_client)", type: "invalid_request_error", code: "non_interactive_client" } },
    }
  }
  if (kind === "compact_turn_limit") {
    return {
      obj: { error: { message: msg && !/cyber_policy/i.test(msg) ? msg.slice(0, 400) : "Session turn limit exceeded. Please run /compact or /new.", type: "invalid_request_error", code: "session_turn_limit_exceeded" } },
    }
  }
  if (kind === "turn_limit") {
    return {
      obj: {
        error: {
          message: "Conversation turn limit reached on Xingchi (context_length_exceeded, session_turn_limit_exceeded). Triggering native Codex compaction to continue.",
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      },
    }
  }
  if (kind === "context_length") {
    return {
      obj: { error: { message: "Your input exceeds the context window of this model. Please compact or shorten the conversation.", type: "invalid_request_error", code: "context_length_exceeded" } },
    }
  }
  if (kind === "content_policy") {
    return {
      obj: { error: { message: "Your prompt was flagged by the upstream content filter. Please rephrase and try again.", type: "invalid_request_error", code: "invalid_prompt" } },
    }
  }
  let safe = msg || "Upstream rejected the request (HTTP 400)"
  safe = safe.replace(/cyber_policy/gi, "content_filter")
    .replace(/session has ended|invalidated oauth token|workspace.*deactivated|deactivated.*workspace/gi, "request rejected by upstream")
    .replace(/Model "[^"]+" is not supported[^\n]*/gi, "Invalid request parameters")
    .replace(/not allowed/gi, "invalid parameters")
  return {
    obj: { error: { message: safe.slice(0, 400), type: "invalid_request_error", code: "invalid_request_error" } },
  }
}

const IGNORED_PRELUDE_EVENTS = new Set([
  "response.created", "response.in_progress", "response.queued", "ping", "keepalive",
  "response.keepalive", "response.metadata", "codex.rate_limits", "codex.response.metadata",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
])

export function classifyStreamEvent(ev) {
  if (!ev) return "prelude"
  if (ev.data === "[DONE]") return "terminal_ok"
  const type = ev.type || ""
  if (type === "response.completed" || type === "response.incomplete") return "terminal_ok"
  if (type === "response.failed" || type === "response.error" || type === "error") return "failure_event"
  if (ev.json) {
    const shape = extractFailureShape(ev.json, 200, type)
    if (shape) return "failure_event"
  }
  if (IGNORED_PRELUDE_EVENTS.has(type)) return "prelude"

  if (type === "response.output_item.added" || type === "response.output_item.done") {
    const item = ev.json?.item
    if (!item || typeof item !== "object") return "prelude"
    if (item.type === "function_call") {
      return typeof item.arguments === "string" && item.arguments.trim() !== "" ? "real_output" : "prelude"
    }
    if (item.type === "custom_tool_call") {
      return typeof item.input === "string" && item.input.trim() !== "" ? "real_output" : "prelude"
    }
    if (item.type === "reasoning") {
      const hasEnc = typeof item.encrypted_content === "string" && item.encrypted_content !== ""
      const hasSummary = Array.isArray(item.summary) && item.summary.some((s) => typeof s?.text === "string" && s.text.trim() !== "")
      return hasEnc || hasSummary ? "real_output" : "prelude"
    }
    if (item.type === "compaction") {
      return typeof item.encrypted_content === "string" && item.encrypted_content !== "" ? "real_output" : "prelude"
    }
    if (item.type === "message") {
      const hasContent = Array.isArray(item.content) && item.content.some(
        (p) => (typeof p?.text === "string" && p.text !== "") || (typeof p?.refusal === "string" && p.refusal !== "")
      )
      return hasContent ? "real_output" : "prelude"
    }
    if (item.type && item.type !== "message" && item.type !== "reasoning") return "real_output"
    return "prelude"
  }

  if (type === "response.content_part.added" || type === "response.content_part.done" ||
      type === "response.reasoning_part.added" || type === "response.reasoning_part.done") {
    const part = ev.json?.part
    if (!part || typeof part !== "object") return "prelude"
    if (part.type === "output_text") return typeof part.text === "string" && part.text !== "" ? "real_output" : "prelude"
    if (part.type === "summary_text" || part.type === "reasoning_text") {
      return typeof part.text === "string" && part.text !== "" ? "real_output" : "prelude"
    }
    if (typeof part.text === "string") return part.text !== "" ? "real_output" : "prelude"
    return "real_output"
  }

  if (type.endsWith(".delta")) {
    const delta = ev.json?.delta
    if (typeof delta === "string") return delta.length > 0 ? "real_output" : "prelude"
    if (delta && typeof delta === "object") return "real_output"
    return "prelude"
  }
  return "real_output"
}

export function extractSseFailureFromEvents(events, httpStatus = 200) {
  let lastFailure = null
  for (const ev of events) {
    if (!ev || ev.data === "[DONE]") continue
    if (ev.type === "response.failed" || ev.type === "error" || ev.type === "response.error" || classifyStreamEvent(ev) === "failure_event") {
      const shape = extractFailureShape(ev.json ?? ev.data ?? {}, httpStatus >= 400 ? httpStatus : 200, ev.type) || {
        status: 503,
        code: "upstream_stream_error",
        type: "upstream_error",
        message: (ev.data || "").slice(0, 300) || "Upstream stream error",
        isLoop: false,
      }
      lastFailure = { shape, event: ev }
    }
  }
  return lastFailure
}


