import crypto from "node:crypto"
import { DEFAULT_CODEX_UA, MIN_CODEX_UA } from "./config.mjs"

export const CODEX_UA_PATTERN = /^codex_cli_rs\/(\d+)\.(\d+)\.(\d+)(?:[-+][0-9a-zA-Z.-]+)?(?:\s*\(|$)/i

const DROP_EXACT = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding",
  "authorization", "x-api-key", "api-key", "x-goog-api-key",
  "user-agent", "originator", "openai-beta", "session_id", "session-id", "thread_id", "thread-id",
  "conversation_id", "chatgpt-account-id", "x-openai-fedramp",
  "forwarded", "via", "x-real-ip", "x-client-ip", "true-client-ip", "x-cluster-client-ip",
  "cookie", "set-cookie", "accept-encoding", "accept-language",
  "x-request-id", "x-correlation-id", "x-amzn-trace-id", "traceparent", "tracestate",
  "referer", "origin", "version",
])
const DROP_PREFIXES = [
  "x-forwarded-", "x-sub2api-", "cf-", "x-cf-", "cdn-", "sec-fetch-", "sec-ch-ua",
  "x-vercel-", "x-envoy-", "x-b3-", "x-datadog-", "grpc-", "http2-",
  // Node/OpenAI SDK fingerprint headers (Codex CLI is Rust reqwest and never sends these).
  // Stripping them keeps requests indistinguishable from native Codex traffic.
  "x-stainless-", "x-openai-client-",
]

export function hasCurrentCodexUserAgent(userAgent, minimumUa = MIN_CODEX_UA) {
  const minMatch = String(minimumUa).match(CODEX_UA_PATTERN)
  if (!minMatch) return false
  const current = String(userAgent ?? "").trim().match(CODEX_UA_PATTERN)
  if (!current) return false
  for (let i = 1; i <= 3; i++) {
    const diff = Number(current[i]) - Number(minMatch[i])
    if (diff !== 0) return diff > 0
  }
  return true
}

export function selectCodexUserAgent(inboundUa, defaultUa = DEFAULT_CODEX_UA, minimumUa = MIN_CODEX_UA) {
  const trimmed = String(inboundUa || "").trim()
  // Keep compliant codex_cli_rs/<ver> UA tokens; upgrade non-Codex / old / third-party UAs.
  // Also preserve official Codex Desktop/VSCode origins? Xingchi explicitly accepts codex_cli_rs >= 0.178.0 best.
  return hasCurrentCodexUserAgent(trimmed, minimumUa) ? trimmed : defaultUa
}

export function isUuidLike(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim())
}

export function deriveSessionId(seedText) {
  const raw = crypto.createHash("sha256").update(String(seedText || "default-session")).digest("hex").slice(0, 32).split("")
  raw[12] = "4"
  raw[16] = ((parseInt(raw[16], 16) & 0x3) | 0x8).toString(16)
  const hex = raw.join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function buildUpstreamHeaders(reqHeaders, { apiKey, model, defaultCodexUa = DEFAULT_CODEX_UA, minCodexUa = MIN_CODEX_UA, isCompact = false }) {
  const out = {}
  for (const [rawName, rawValue] of Object.entries(reqHeaders || {})) {
    const lower = rawName.toLowerCase()
    if (DROP_EXACT.has(lower)) continue
    if (DROP_PREFIXES.some((p) => lower.startsWith(p))) continue
    if (rawValue === undefined || rawValue === null) continue
    out[lower] = Array.isArray(rawValue) ? rawValue.join(", ") : String(rawValue)
  }

  out.authorization = `Bearer ${apiKey}`
  out["content-type"] = "application/json"
  out.accept = isCompact ? "application/json" : "text/event-stream"
  out["accept-encoding"] = "identity"

  const inboundUa = reqHeaders?.["user-agent"] || reqHeaders?.["User-Agent"] || ""
  out["user-agent"] = selectCodexUserAgent(inboundUa, defaultCodexUa, minCodexUa)
  out.originator = "codex_cli_rs"
  out.version = extractVersion(out["user-agent"]) || "0.178.0"
  if (!out["openai-beta"]) out["openai-beta"] = isCompact ? "responses=experimental,remote_compaction_v2" : "responses=experimental"
  if (!out["x-codex-beta-features"]) out["x-codex-beta-features"] = "remote_compaction_v2"
  return out
}

function extractVersion(ua) {
  const m = String(ua || "").match(/^codex_cli_rs\/(\d+\.\d+\.\d+)/i)
  return m ? m[1] : ""
}

// Session & cache identity:
// - session_id (HTTP header) must be a stable UUID derived from prompt_cache_key / window-id, NOT from API key!
//   That way even when sub2api fails over to another key, upstream Xingchi sees consistent session_id & prompt_cache_key.
// - prompt_cache_key in body stays the client's original string (or deterministic UUID derived from it) so Xingchi's
//   prefix cache affinity stays hot (prevents <55% cache hit ratio penalties).
// - Ensure x-codex-window-id header and client_metadata["x-codex-window-id"] exist (Xingchi checks engine fingerprint).
const baseSessionMeta = new WeakMap()

export function finalizeSessionId(headers, parsedBody, inboundHeaders) {
  const meta = parsedBody?.client_metadata && typeof parsedBody.client_metadata === "object" ? parsedBody.client_metadata : {}
  const cacheKeyRaw = typeof parsedBody?.prompt_cache_key === "string" && parsedBody.prompt_cache_key.trim()
    ? parsedBody.prompt_cache_key.trim()
    : ""
  const metaWin = typeof meta["x-codex-window-id"] === "string" ? meta["x-codex-window-id"].trim() : ""
  const hdrWin = String(inboundHeaders?.["x-codex-window-id"] || inboundHeaders?.["X-Codex-Window-Id"] || metaWin || "").trim()

  let base = baseSessionMeta.get(headers)
  if (!base) {
    const seedText = meta.thread_id || cacheKeyRaw || `fallback:${crypto.randomUUID()}`
    const sessionId = isUuidLike(cacheKeyRaw) ? cacheKeyRaw : deriveSessionId(seedText)
    const windowId = hdrWin || metaWin || deriveSessionId(`xc-win:${hdrWin || metaWin || sessionId}`)
    const conversationId = isUuidLike(meta.thread_id) ? meta.thread_id : deriveSessionId(`xc-conv:${meta.thread_id || sessionId}`)
    const inboundInst = inboundHeaders?.["x-codex-installation-id"] || inboundHeaders?.["X-Codex-Installation-Id"] || meta["x-codex-installation-id"]
    const installationId = isUuidLike(inboundInst) ? String(inboundInst).trim() : deriveSessionId(`xc-installation:${hdrWin || meta.thread_id || sessionId}`)
    base = { sessionId, windowId, conversationId, installationId, hasConversation: Boolean(meta.thread_id || cacheKeyRaw) }
    baseSessionMeta.set(headers, base)
  }

  const sessionId = base.sessionId
  headers.session_id = sessionId
  headers["session-id"] = sessionId
  if (base.hasConversation) headers.conversation_id = base.conversationId
  headers["x-codex-window-id"] = headers["x-codex-window-id"] || base.windowId
  headers["x-codex-installation-id"] = headers["x-codex-installation-id"] || base.installationId
  return headers.session_id
}

// When Xingchi loops a request back into a broken external channel, its router
// often sticks to that channel by prompt_cache_key / session_id. Rotating a
// DERIVED cache key for ONE retry (never written back to client state) lets
// Xingchi's router pick a fresh upstream channel while keeping prompts intact.
export function rotateCacheAffinity(headers, bodyObj, retryIndex) {
  const baseKey = typeof bodyObj?.prompt_cache_key === "string" && bodyObj.prompt_cache_key
    ? bodyObj.prompt_cache_key
    : (headers.session_id || "default")
  const rotatedKey = `${String(baseKey).slice(0, 100)}:lr${retryIndex}-${crypto.randomUUID().slice(0, 8)}`
  if (bodyObj && typeof bodyObj === "object") {
    bodyObj.prompt_cache_key = rotatedKey
    if (bodyObj.client_metadata && typeof bodyObj.client_metadata === "object") {
      const meta = { ...bodyObj.client_metadata }
      if (meta.thread_id) meta.thread_id = deriveSessionId(`xc-rot-thread:${rotatedKey}`)
      if (meta["x-codex-window-id"]) meta["x-codex-window-id"] = deriveSessionId(`xc-rot-win:${rotatedKey}`)
      bodyObj.client_metadata = meta
    }
  }
  const sessionId = deriveSessionId(`xc-rot-session:${rotatedKey}`)
  headers.session_id = sessionId
  headers["session-id"] = sessionId
  headers.conversation_id = deriveSessionId(`xc-rot-conv:${rotatedKey}`)
  headers["x-codex-window-id"] = deriveSessionId(`xc-rot-win-h:${rotatedKey}`)
  // Do NOT rotate x-codex-installation-id: real Codex CLI keeps a machine-stable
  // installation UUID, so randomizing it looks synthetic to upstream checks.
  // Also drop turn-state pin which can pin requests to a broken upstream turn.
  delete headers["x-codex-turn-state"]
  return rotatedKey
}

const DROP_RESPONSE_HEADERS = new Set([
  "content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive",
  "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade", "set-cookie",
])

export function filterResponseHeaders(upstreamHeaders) {
  const out = {}
  upstreamHeaders.forEach((value, key) => {
    const lk = key.toLowerCase()
    if (DROP_RESPONSE_HEADERS.has(lk)) return
    if (lk.startsWith("cf-") || lk === "server") return
    out[lk] = value
  })
  return out
}

