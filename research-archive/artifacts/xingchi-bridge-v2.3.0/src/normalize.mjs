import { isTurnLimit } from "../vendor/turn-limits.mjs"

const GROUP_MARK = /-g(\d+)$/

function itemText(item) {
  const content = item?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

export function isClaudeModel(id) {
  return typeof id === "string" && id.startsWith("claude-")
}

export function resolveModelName(rawModel, aliasMap = {}) {
  let id = String(rawModel || "gpt-6.3-astra").trim()
  if (GROUP_MARK.test(id)) id = id.replace(GROUP_MARK, "")
  const lower = id.toLowerCase()
  for (const [k, v] of Object.entries(aliasMap || {})) {
    if (k.toLowerCase() === lower) return v
  }
  if (id === "gpt-6-astra" || id === "gpt-6-3-astra") return "gpt-6.3-astra"
  return id
}

export function stripGroupMark(body, aliasMap) {
  if (typeof body?.model !== "string") return body
  body.model = aliasMap ? resolveModelName(body.model, aliasMap) : body.model.replace(GROUP_MARK, "")
  return body
}

export function normalizeResponsesObject(parsed, {
  packHistory, maxTurns, maxModelTurns, repackQuantum, aliasMap, defaultServiceTier = "", serviceTierModels = null, isCompaction = false,
} = {}) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed
  const body = structuredClone(parsed)
  if (!("input" in body)) return body
  stripGroupMark(body, aliasMap)

  if (!isClaudeModel(body.model)) {
    if (body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)) {
      const effort = String(body.reasoning.effort ?? "").toLowerCase()
      if (effort === "ultra") body.reasoning = { ...body.reasoning, effort: "max" }
      if (body.reasoning.summary === undefined) body.reasoning = { ...body.reasoning, summary: "auto" }
    }
    if (body.service_tier !== undefined && body.service_tier !== null) {
      const t = String(body.service_tier).toLowerCase()
      if (t === "auto") {
        delete body.service_tier
      } else if (!["priority", "default", "flex", "ultrafast"].includes(t)) {
        delete body.service_tier
      }
    } else if (defaultServiceTier && (!Array.isArray(serviceTierModels) || serviceTierModels.includes(body.model))) {
      body.service_tier = defaultServiceTier
    }
  }

  if (Array.isArray(body.input)) {
    const kept = []
    const systemParts = []
    for (const item of body.input) {
      const role = item && typeof item === "object" ? item.role : undefined
      if (role === "system" || role === "developer") {
        const t = itemText(item)
        if (t) systemParts.push(t)
        continue
      }
      kept.push(item)
    }
    if (systemParts.length) {
      if (kept.length) {
        body.input = kept
        body.instructions = [body.instructions, ...systemParts].filter(Boolean).join("\n\n")
      } else {
        // Upstream rejects an empty `input` after system/developer messages are
        // hoisted, AND it drops system/developer roles inside `input`. So keep
        // systemParts in `instructions` (highest priority) and leave a minimal
        // user placeholder so the request remains valid.
        body.instructions = [body.instructions, ...systemParts].filter(Boolean).join("\n\n")
        body.input = [{ role: "user", content: [{ type: "input_text", text: systemParts.join("\n\n") }] }]
      }
    }
  }

  delete body.previous_response_id
  body.store = false
  if (typeof packHistory === "function" && Array.isArray(body.input)) {
    body.input = packHistory(body.input, maxTurns, maxModelTurns, repackQuantum)
  }
  return body
}

export function normalizeResponsesBody(text, options = {}) {
  let body
  try { body = JSON.parse(text) } catch { return text }
  if (!body || typeof body !== "object" || !("input" in body)) {
    if (body && typeof body === "object" && typeof body.model === "string") stripGroupMark(body, options.aliasMap)
    return typeof body === "object" && body !== null ? JSON.stringify(body) : text
  }
  return JSON.stringify(normalizeResponsesObject(body, options))
}

export { isTurnLimit }
