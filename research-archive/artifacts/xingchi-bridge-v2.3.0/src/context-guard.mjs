import crypto from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs"
import { join } from "node:path"

export const COMPACTION_PROMPT = "You are performing a CONTEXT CHECKPOINT COMPACTION."

function textParts(content) {
  if (typeof content === "string") return [{ text: content }]
  return Array.isArray(content) ? content.filter((p) => p && typeof p.text === "string") : []
}

export function isCompactionRequest(body, path = "") {
  if (String(path || "").includes("/compact")) return true
  if (!body || typeof body !== "object") return false
  const metadata = body.client_metadata || {}
  if (metadata.request_kind === "compaction" || body.request_kind === "compaction") return true
  let turn = metadata["x-codex-turn-metadata"]
  if (typeof turn === "string") {
    try { turn = JSON.parse(turn) } catch { turn = null }
  }
  if (turn && (turn.request_kind === "compaction" || turn.compact === true)) return true
  const items = Array.isArray(body.input) ? body.input : []
  if (items.some((item) => item?.type === "compaction_trigger")) return true
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.role !== "user") continue
    return textParts(items[i].content).some((part) => part.text.trimStart().startsWith(COMPACTION_PROMPT))
  }
  return false
}

export function historyReplies(body) {
  const items = Array.isArray(body?.input) ? body.input : []
  let count = 0
  let reasoningOnly = 0
  for (const item of items) {
    const kind = item?.type || "message"
    if (kind === "reasoning") { reasoningOnly++; continue }
    if ((kind === "message" && item.role === "assistant") || /_call$/.test(kind) || kind === "computer_call") {
      count++
      reasoningOnly = 0
    } else if (item?.role || /_output$/.test(kind)) {
      if (reasoningOnly) { count += reasoningOnly; reasoningOnly = 0 }
    }
  }
  return count + reasoningOnly
}

export function windowIdentity(body, model) {
  const metadata = body?.client_metadata || {}
  const thread = body?.prompt_cache_key || metadata.thread_id || metadata["x-codex-thread-id"] || ""
  const win = metadata["x-codex-window-id"] || body?.window_id || ""
  const scope = `${model || body?.model || ""}`
  if (typeof thread === "string" && thread && typeof win === "string" && win) return `${scope}:t:${thread}:w:${win}`
  if (typeof thread === "string" && thread) return `${scope}:t:${thread}:w:auto`
  if (typeof win === "string" && win) return `${scope}:t:-w:${win}:w`
  const prefix = []
  for (const item of Array.isArray(body?.input) ? body.input : []) {
    if (item?.role === "assistant" || /_call$/.test(item?.type || "") || item?.type === "reasoning") break
    prefix.push(item)
  }
  return `${scope}:t:-prefix:${crypto.createHash("sha256").update(JSON.stringify(prefix).slice(0, 65536)).digest("hex").slice(0, 32)}`
}

export function injectCompactionSignal(usage, signalTokens) {
  if (!usage || typeof usage !== "object") return { usage, changed: false }
  const input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0)
  const output = Number(usage.output_tokens ?? usage.completion_tokens ?? 0)
  const currentTotal = Number(usage.total_tokens ?? (input + output))
  if (currentTotal >= signalTokens) return { usage, changed: false }

  const next = { ...usage }
  next.total_tokens = signalTokens
  if (next.output_tokens_details && typeof next.output_tokens_details === "object") {
    const d = { ...next.output_tokens_details }
    delete d.reasoning_tokens
    next.output_tokens_details = d
  }
  if (next.completion_tokens_details && typeof next.completion_tokens_details === "object") {
    const d = { ...next.completion_tokens_details }
    delete d.reasoning_tokens
    next.completion_tokens_details = d
  }
  return { usage: next, changed: true }
}

export function applyNonStreamSignal(payloadObj, signalTokens) {
  if (!payloadObj || typeof payloadObj !== "object") return { obj: payloadObj, signaled: false }
  const target = payloadObj.response && typeof payloadObj.response === "object" && payloadObj.usage === undefined
    ? payloadObj.response
    : payloadObj
  if (target.status && target.status !== "completed") return { obj: payloadObj, signaled: false }
  const res = injectCompactionSignal(target.usage, signalTokens)
  if (!res.changed) return { obj: payloadObj, signaled: false }
  target.usage = res.usage
  return { obj: payloadObj, signaled: true }
}

export function createContextGuard({ stateDir = "/data", maxWindows = 1024, flushIntervalMs = 5000 } = {}) {
  try { mkdirSync(stateDir, { recursive: true }) } catch {}
  const file = join(stateDir, "context-guard.json")
  const windows = new Map()
  let dirty = false
  let closed = false
  try {
    const loaded = JSON.parse(readFileSync(file, "utf8"))
    if (loaded && loaded.version === 1 && loaded.windows && typeof loaded.windows === "object") {
      const now = Date.now()
      for (const [k, v] of Object.entries(loaded.windows)) {
        if (!/^[a-f0-9]{32}$/.test(k) || !v || !Number.isSafeInteger(v.requests) || v.requests < 0) continue
        if (now - Number(v.seenAt || 0) > 24 * 3600 * 1000) continue
        windows.set(k, {
          requests: v.requests,
          seenAt: Number(v.seenAt || now),
          ...(v.triggeredAt ? { triggeredAt: Number(v.triggeredAt) } : {}),
          ...(v.thread ? { thread: String(v.thread) } : {}),
        })
      }
    }
  } catch {}

  function prune(now) {
    for (const [k, v] of windows) {
      if (now - v.seenAt > 24 * 3600 * 1000) windows.delete(k)
    }
    if (windows.size <= maxWindows) return
    const sorted = [...windows.entries()].sort((a, b) => b[1].seenAt - a[1].seenAt)
    for (const [k] of sorted.slice(maxWindows)) windows.delete(k)
  }

  function flushSync() {
    if (!dirty || closed) return
    dirty = false
    try {
      prune(Date.now())
      const payload = { version: 1, windows: Object.fromEntries(windows) }
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 })
      renameSync(tmp, file)
      try { chmodSync(file, 0o600) } catch {}
    } catch {}
  }

  const timer = flushIntervalMs > 0 ? setInterval(flushSync, flushIntervalMs) : null
  timer?.unref?.()

  return {
    observeRequest(body, model, keyMd5Hex, path = "", roundLimit = 90) {
      if (isCompactionRequest(body, path)) {
        const thread = typeof body?.prompt_cache_key === "string" ? body.prompt_cache_key : ""
        if (thread) {
          for (const [k, v] of windows) {
            if (v.thread && v.thread === thread && v.triggeredAt) {
              delete v.triggeredAt
              v.requests = 0
              dirty = true
            }
          }
        }
        return { compacting: true, requests: 0, trigger: false }
      }
      const idKey = crypto.createHash("sha256").update(windowIdentity(body, model)).digest("hex").slice(0, 32)
      const prev = windows.get(idKey)
      const replies = historyReplies(body)
      // Keep monotonic count for same window; if input was compacted locally (replies dropped sharply
      // below previous count and below a quarter of previous), reset baseline to replies so counter stays truthful.
      const compactedLocally = prev && replies < Math.floor(prev.requests * 0.35) && prev.requests - replies >= 20
      const seed = compactedLocally ? replies : Math.max(prev?.requests || 0, replies)
      const requests = seed + 1
      const firedBefore = prev?.triggeredAt != null && !compactedLocally
      const thread = typeof body?.prompt_cache_key === "string" ? body.prompt_cache_key : ""
      windows.set(idKey, {
        requests,
        seenAt: Date.now(),
        ...(thread ? { thread } : {}),
        ...(firedBefore ? { triggeredAt: prev.triggeredAt } : {}),
      })
      dirty = true
      prune(Date.now())
      return { compacting: false, requests, idKey, trigger: false, roundLimit }
    },
    shouldSignal(state, roundLimit) {
      if (!state || state.compacting || !Number.isFinite(roundLimit) || roundLimit <= 0) return false
      if (state.requests < roundLimit) return false
      const entry = windows.get(state.idKey)
      if (entry && entry.triggeredAt) return false
      if (entry) {
        entry.triggeredAt = Date.now()
        dirty = true
      }
      state.compacting = true
      return true
    },
    flushSync,
    close() {
      flushSync()
      closed = true
      if (timer) clearInterval(timer)
    },
    snapshot() {
      return { size: windows.size, windows: Object.fromEntries(windows) }
    },
  }
}

export function createSignalSseTransformer({ enabled = false, signalTokens = 460000, onSignal = () => {} } = {}) {
  let buf = ""
  let emittedSignal = false
  const decoder = new TextDecoder("utf-8")

  function transformBlock(block, sep) {
    if (!enabled || emittedSignal || !block.includes("response.completed")) return block + sep
    const dataLines = block.split(/\r\n|\n|\r/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""))
    if (!dataLines.length) return block + sep
    try {
      const json = JSON.parse(dataLines.join("\n"))
      if (json.type === "response.completed") {
        const target = json.response && typeof json.response === "object" ? json.response : json
        const res = injectCompactionSignal(target.usage, signalTokens)
        if (res.changed) {
          target.usage = res.usage
          emittedSignal = true
          onSignal({ signalTokens })
          return `event: response.completed\ndata: ${JSON.stringify(json)}` + sep
        }
      }
    } catch {}
    return block + sep
  }

  function drain() {
    let out = ""
    const re = /(?:\r\n|\r|\n){2}/g
    let last = 0
    let m
    while ((m = re.exec(buf)) !== null) {
      const block = buf.slice(last, m.index)
      const sep = buf.slice(m.index, re.lastIndex)
      last = re.lastIndex
      out += block.length === 0 ? sep : transformBlock(block, sep)
    }
    buf = buf.slice(last)
    return out
  }

  return {
    push(chunk) {
      const u8 = chunk ? (chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)) : new Uint8Array(0)
      if (!enabled || emittedSignal) {
        const prefix = buf ? Buffer.from(buf, "utf8") : Buffer.alloc(0)
        buf = ""
        return Buffer.concat([prefix, Buffer.from(u8)])
      }
      buf += decoder.decode(u8, { stream: true })
      return Buffer.from(drain(), "utf8")
    },
    flush() {
      if (!enabled) {
        const prefix = buf ? Buffer.from(buf, "utf8") : Buffer.alloc(0)
        buf = ""
        return prefix
      }
      buf += decoder.decode() + "\n\n"
      const out = drain() + buf
      buf = ""
      return Buffer.from(out, "utf8")
    },
    get emitted() { return emittedSignal },
  }
}
