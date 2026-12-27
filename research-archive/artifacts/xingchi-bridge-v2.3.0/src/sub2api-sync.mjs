import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs"
import { join } from "node:path"

const ADMIN_RESOURCE = "accounts"

// Container-native Sub2API scheduler sync.
// Uses a SCOPED admin key (adm_sc_...) restricted to accounts.read and
// accounts.status inside group 8 for apikey/openai accounts only.
// Safety invariants:
//  1. NEVER modifies status (active/error), credentials, model_mapping, or other groups.
//  2. NEVER touches accounts outside SUB2API_ACCOUNT_IDS or without a known key_md5 mapping.
//  3. Only re-enables schedulable on accounts THIS bridge disabled (tracked in /data/sync-managed.json),
//     so an operator disabling an account manually in Sub2API is never overridden.
//  4. Does NOT touch priority by default (preserves sticky-session prompt cache affinity).
export function createSub2apiSync({
  cfg,
  poolStats,
  keyHealth,
  getAccountMd5Map,
  fetchImpl = globalThis.fetch,
  log = (obj) => console.log(JSON.stringify(obj)),
}) {
  const adminUrl = cfg.sub2apiAdminUrl
  const apiKey = cfg.sub2apiAdminApiKey
  const groupId = cfg.sub2apiSyncGroupId
  const allowedIds = Array.isArray(cfg.sub2apiAccountIds) && cfg.sub2apiAccountIds.length
    ? new Set(cfg.sub2apiAccountIds)
    : null
  const syncPriority = cfg.sub2apiPrioritySyncEnabled === true

  const managedDisabled = new Set()
  const stateDir = cfg.stateDir || "/data"
  const managedFile = join(stateDir, "sync-managed.json")
  try {
    mkdirSync(stateDir, { recursive: true })
    const saved = JSON.parse(readFileSync(managedFile, "utf8"))
    for (const id of (saved?.disabledIds || [])) {
      const n = Number(id)
      if (Number.isSafeInteger(n) && n > 0 && (!allowedIds || allowedIds.has(n))) managedDisabled.add(n)
    }
  } catch {}

  function saveManaged() {
    try {
      const tmp = `${managedFile}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, disabledIds: [...managedDisabled] }), { mode: 0o600 })
      renameSync(tmp, managedFile)
      try { chmodSync(managedFile, 0o600) } catch {}
    } catch {}
  }

  let timer = null
  let stopped = false
  let running = false

  async function apiRequest(method, path, body = undefined) {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 6000)
    try {
      const res = await fetchImpl(`${adminUrl}${path}`, {
        method,
        headers: {
          "x-api-key": apiKey,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      })
      const text = await res.text()
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { status: res.status, json, ok: res.status >= 200 && res.status < 300 }
    } finally {
      clearTimeout(t)
    }
  }

  async function fetchAccounts() {
    const r = await apiRequest("GET", `/api/v1/admin/${ADMIN_RESOURCE}?group=${groupId}&page=1&page_size=100`)
    if (!r.ok) return null
    const d = r.json?.data || {}
    const items = Array.isArray(d.items) ? d.items : (Array.isArray(d.accounts) ? d.accounts : (Array.isArray(d) ? d : []))
    const out = []
    for (const a of items) {
      const id = Number(a?.id)
      if (!Number.isSafeInteger(id) || id <= 0) continue
      if (allowedIds && !allowedIds.has(id)) continue
      if (a?.type !== "apikey") continue
      if (Array.isArray(a.group_ids) && a.group_ids.length && !a.group_ids.map(Number).includes(groupId)) continue
      out.push({
        id,
        status: String(a.status || ""),
        schedulable: Boolean(a.schedulable),
        priority: Number(a.priority ?? 30),
      })
    }
    return out
  }

  async function tick() {
    if (stopped || running) return
    running = true
    try {
      if (!apiKey) return
      const accounts = await fetchAccounts()
      // Fail-safe: if admin API is unreachable, never toggle schedulable blindly.
      if (!accounts || !accounts.length) return

      const md5ByAcct = getAccountMd5Map()
      const known = []
      for (const acct of accounts) {
        const md5 = md5ByAcct[acct.id] || md5ByAcct[String(acct.id)]
        if (md5) known.push({ ...acct, md5 })
      }
      if (!known.length) return

      const healthSnap = keyHealth?.snapshot ? keyHealth.snapshot() : {}
      let priorityChanges = new Map()
      if (syncPriority) {
        const { computeDesiredPriorities } = await import("./priority-plan.mjs")
        const rankings = poolStats.ranking().map((r) => {
          const h = healthSnap[r.key_md5]
          const q = Boolean(h && (h.state === "dead" || h.state === "half_open_due"))
          return { ...r, quarantined: q }
        })
        const plan = computeDesiredPriorities(
          known.map((a) => ({ id: a.id, md5: a.md5, priority: a.priority })),
          rankings,
          { maxHotBucket: 3, healthSnapshot: healthSnap },
        )
        priorityChanges = new Map(plan.changes.map((c) => [c.id, c.to]))
      }

      for (const acct of known) {
        if (acct.status !== "active") continue
        const peekState = keyHealth?.peek ? keyHealth.peek(acct.md5) : null
        const h = healthSnap[acct.md5]
        const quarantined = peekState
          ? (peekState === "dead" || peekState === "half_open_due")
          : Boolean(h && (h.state === "dead" || h.state === "half_open_due"))

        // Operator override detection: if THIS bridge disabled the account
        // (it is in managedDisabled) and now the account is schedulable=true
        // in Sub2API without us re-enabling it, an operator manually enabled it
        // (or rebound a new API key and re-enabled it). Respect the operator:
        // clear local quarantine and let real traffic prove the new key.
        if (quarantined && acct.schedulable && managedDisabled.has(acct.id)) {
          managedDisabled.delete(acct.id)
          saveManaged()
          if (keyHealth?.markSuccess) keyHealth.markSuccess(acct.md5)
          log({
            ts: new Date().toISOString(),
            event: "sub2api_operator_override_respected",
            account_id: acct.id,
            md5: acct.md5.slice(0, 8),
            action: "local_quarantine_cleared",
          })
          continue
        }

        if (quarantined && acct.schedulable) {
          const r = await apiRequest("POST", `/api/v1/admin/${ADMIN_RESOURCE}/${acct.id}/schedulable`, { schedulable: false })
          if (r.ok) {
            managedDisabled.add(acct.id)
            saveManaged()
          }
          log({
            ts: new Date().toISOString(),
            event: "sub2api_schedulable_sync",
            account_id: acct.id,
            schedulable: false,
            reason: peekState || h?.deadReason || "quarantined",
            ok: r.ok,
            http: r.status,
          })
        } else if (!quarantined && !acct.schedulable && managedDisabled.has(acct.id)) {
          const r = await apiRequest("POST", `/api/v1/admin/${ADMIN_RESOURCE}/${acct.id}/schedulable`, { schedulable: true })
          if (r.ok) {
            managedDisabled.delete(acct.id)
            saveManaged()
          }
          log({
            ts: new Date().toISOString(),
            event: "sub2api_schedulable_sync",
            account_id: acct.id,
            schedulable: true,
            reason: "recovered",
            ok: r.ok,
            http: r.status,
          })
        }

        if (syncPriority) {
          const targetPrio = priorityChanges.get(acct.id) ?? acct.priority
          if (targetPrio !== acct.priority) {
            await apiRequest("PUT", `/api/v1/admin/${ADMIN_RESOURCE}/${acct.id}`, { priority: targetPrio })
          }
        }
      }
    } catch (err) {
      log({ ts: new Date().toISOString(), event: "sub2api_sync_error", error: String(err?.message || err).slice(0, 160) })
    } finally {
      running = false
    }
  }

  return {
    start() {
      if (stopped || timer || !cfg.sub2apiSyncEnabled || !apiKey) return
      const safeTick = () => { tick().catch(() => {}) }
      safeTick()
      timer = setInterval(safeTick, cfg.sub2apiSyncIntervalMs || 10000)
      timer.unref?.()
    },
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = null
    },
    tickNow: tick,
  }
}
