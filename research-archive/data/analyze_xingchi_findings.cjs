const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const dir = "<user-home>/.config/magpie";
const files = [];
if (fs.existsSync(path.join(dir, "usage-archive"))) {
  for (const f of fs.readdirSync(path.join(dir, "usage-archive")).filter(x => x.endsWith(".gz")).sort()) files.push(path.join(dir, "usage-archive", f));
}
files.push(path.join(dir, "usage.jsonl"));

const rows = [];
for (const f of files) {
  const raw = f.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(f)).toString("utf8") : fs.readFileSync(f, "utf8");
  for (const line of raw.split("\n")) {
    if (!line.includes("xingchi")) continue;
    try {
      const j = JSON.parse(line);
      if (j.provider === "xingchi" || j.provider === "xingchiapi") rows.push(j);
    } catch {}
  }
}
rows.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

// 1. Basic & latency
const okMs = rows.filter(r => r.status === 200 && Number.isFinite(r.ms)).map(r => r.ms);
const result = {
  totalRecords: rows.length,
  firstRecord: rows[0]?.t,
  lastRecord: rows.at(-1)?.t,
  ok200: rows.filter(r => r.status === 200).length,
  latencyMs200: { n: okMs.length, p10: pct(okMs, 0.1), p25: pct(okMs, 0.25), p50: pct(okMs, 0.5), p75: pct(okMs, 0.75), p90: pct(okMs, 0.9), p95: pct(okMs, 0.95), p99: pct(okMs, 0.99) },
};

// 2. Error classes
const classes = {
  modelTurnCap: [], sessionReqCap: [], clientRejected: [], cacheLow: [], loopDetected: [],
  atOnce: [], gwConcurrency: [], upstream429: [], serviceUnavailable: [], upstreamFailed: [],
  userInactive: [], nonInteractive: [], chatDisabled: [], toolNeedsResponses: [], safetyOrCyber: [],
  insufficientBalance: [], billingErr: [],
};
for (const r of rows) {
  const e = String(r.err || "");
  if (!e) continue;
  if (/模型已回复\s*\d+\s*轮/.test(e)) classes.modelTurnCap.push(r);
  if (/已达到\s*\d+\s*次请求上限|limit of \d+ requests/.test(e)) classes.sessionReqCap.push(r);
  if (/仅支持最新交互式官方编程客户端|本站 OpenAI 模型仅支持/.test(e)) classes.clientRejected.push(r);
  if (/缓存命中率过低/.test(e)) classes.cacheLow.push(r);
  if (/loop detected|looped back|request_loop_detected/i.test(e)) classes.loopDetected.push(r);
  if (/requests at once|queue none/.test(e)) classes.atOnce.push(r);
  if (/gateway_concurrency_limit|Concurrency limit exceeded for user/.test(e)) classes.gwConcurrency.push(r);
  if (/Upstream rate limit exceeded|rate_limit_exceeded/i.test(e) && r.status === 429) classes.upstream429.push(r);
  if (/Service temporarily unavailable|service temporarily unavailable/i.test(e)) classes.serviceUnavailable.push(r);
  if (/Upstream request failed/.test(e)) classes.upstreamFailed.push(r);
  if (/USER_INACTIVE|User account is not active/.test(e)) classes.userInactive.push(r);
  if (/无头批处理|codex exec/i.test(e)) classes.nonInteractive.push(r);
  if (/chat\/completions.*停用|本站已停用/.test(e)) classes.chatDisabled.push(r);
  if (/requires Responses for tool calls/.test(e)) classes.toolNeedsResponses.push(r);
  if (/cyber_policy|safety filter|flagged as potentially violating/i.test(e)) classes.safetyOrCyber.push(r);
  if (/余额不足|insufficient.*balance/i.test(e)) classes.insufficientBalance.push(r);
  if (/billing_service_error/i.test(e)) classes.billingErr.push(r);
}
result.classCounts = Object.fromEntries(Object.entries(classes).map(([k, v]) => [k, v.length]));

// 3. Model turn cap rejectedAt distribution
const turnN = {};
for (const r of classes.modelTurnCap) {
  const m = String(r.err).match(/模型已回复\s*(\d+)\s*轮/);
  if (m) turnN[m[1]] = (turnN[m[1]] || 0) + 1;
}
result.modelTurnCapRejectedAt = turnN;
result.modelTurnCapByModel = {};
for (const r of classes.modelTurnCap) {
  const k = r.model || "?";
  result.modelTurnCapByModel[k] = (result.modelTurnCapByModel[k] || 0) + 1;
}

// 4. Session request cap: N distribution, same-session subsequent outcomes within 2 min
const sessN = {};
for (const r of classes.sessionReqCap) {
  const m = String(r.err).match(/已达到\s*(\d+)\s*次请求上限|limit of (\d+) requests/);
  const n = m ? (m[1] || m[2]) : "?";
  sessN[n] = (sessN[n] || 0) + 1;
}
result.sessionReqCapN = sessN;
const bySess = new Map();
for (const r of rows) {
  if (!r.session) continue;
  if (!bySess.has(r.session)) bySess.set(r.session, []);
  bySess.get(r.session).push(r);
}
let capSameSess200 = 0, capSameSessAgain = 0;
for (const [s, list] of bySess) {
  const idx = list.findIndex(r => /已达到\s*\d+\s*次请求上限/.test(r.err || ""));
  if (idx === -1) continue;
  const t0 = Date.parse(list[idx].t);
  const after = list.slice(idx + 1).filter(r => Date.parse(r.t) - t0 < 120000);
  if (after.some(r => r.status === 200)) capSameSess200++;
  if (after.some(r => /已达到\s*\d+\s*次请求上限/.test(r.err || ""))) capSameSessAgain++;
}
result.sessionCapSameSessionAfter2min = { distinctSessionsWithCap: classes.sessionReqCap.length ? new Set(classes.sessionReqCap.map(r => r.session)).size : 0, sameSessionHad200Within2min: capSameSess200, sameSessionHitCapAgainWithin2min: capSameSessAgain };

// 5. Cache low penalty: window durations, cache_read/input ratio before penalty
const byHost = new Map();
for (const r of rows) {
  const h = r.host || "?";
  if (!byHost.has(h)) byHost.set(h, []);
  byHost.get(h).push(r);
}
const cachePenalties = [];
for (const [h, list] of byHost) {
  let i = 0;
  while (i < list.length) {
    if (/缓存命中率过低/.test(list[i].err || "")) {
      const start = Date.parse(list[i].t);
      let lastFail = start, j = i, nextOk = null, failCount = 0;
      while (j < list.length && /缓存命中率过低/.test(list[j].err || "") || (j < list.length && Date.parse(list[j].t) - start < 5 * 60_000 && list[j].status !== 200 && /缓存命中率/.test(list[j].err || ""))) {
        lastFail = Date.parse(list[j].t); failCount++; j++;
      }
      for (let k = j; k < Math.min(list.length, j + 50); k++) {
        if (list[k].status === 200) { nextOk = Date.parse(list[k].t); break; }
        if (Date.parse(list[k].t) - start > 3600_000) break;
      }
      // preceding 20 requests cache hit ratio
      const prev = list.slice(Math.max(0, i - 30), i).filter(r => r.status === 200);
      const inSum = prev.reduce((a, r) => a + (r.in || 0), 0);
      const crSum = prev.reduce((a, r) => a + (r.cache_read || 0), 0);
      cachePenalties.push({ host: h.slice(0, 30), start: list[i].t.slice(0, 19), failCount, cooldownSec: nextOk ? Math.round((nextOk - start) / 1000) : null, prevCacheRatio: inSum ? +(crSum / inSum).toFixed(3) : null, prevSampleN: prev.length });
      i = j;
    } else i++;
  }
}
result.cacheLowEpisodes = cachePenalties;
const cd = cachePenalties.map(c => c.cooldownSec).filter(Boolean);
result.cacheLowCooldownSec = { n: cd.length, p25: pct(cd, 0.25), p50: pct(cd, 0.5), p75: pct(cd, 0.75), p90: pct(cd, 0.9), max: cd.length ? Math.max(...cd) : null };

// 6. At-once N values & account concurrency saturation
const atOnceN = {};
for (const r of classes.atOnce) {
  const m = String(r.err).match(/(\d+)\s+requests?\s+at\s+once/);
  if (m) atOnceN[m[1]] = (atOnceN[m[1]] || 0) + 1;
}
result.atOnceLimitN = atOnceN;

// 7. Loop channels
const loopChannels = {};
for (const r of classes.loopDetected) {
  const m = String(r.err).match(/(ext-channel#\d+(?:\([^)]+\))?)/);
  const ch = m ? m[1] : "unknown";
  loopChannels[ch] = (loopChannels[ch] || 0) + 1;
}
result.loopChannels = Object.fromEntries(Object.entries(loopChannels).sort((a, b) => b[1] - a[1]).slice(0, 15));

// 8. Tiers / service_tier: ultrafast vs default success & latency
const byTier = {};
for (const r of rows) {
  const k = r.tier_sent || r.effort || "(none)";
  byTier[k] = byTier[k] || { total: 0, ok: 0, s503: 0, s429: 0, s403: 0 };
  byTier[k].total++;
  if (r.status === 200) byTier[k].ok++;
  if (r.status === 503) byTier[k].s503++;
  if (r.status === 429) byTier[k].s429++;
  if (r.status === 403) byTier[k].s403++;
}
result.byTier = byTier;

// 9. Retry recovery on transient 503: probability request succeeds within N attempts on same session in magpie routing logs
const rdir = path.join(dir, "routing");
const routingFiles = fs.existsSync(rdir) ? fs.readdirSync(rdir).filter(f => f.endsWith(".jsonl")).sort().map(f => path.join(rdir, f)) : [];
let routeTotal = 0, firstTryOk = 0, triesNeededDist = {}, loopFatalAfterRetries = 0;
for (const rf of routingFiles) {
  const txt = fs.readFileSync(rf, "utf8");
  if (!txt.includes("xingchi")) continue;
  for (const line of txt.split("\n")) {
    if (!line.includes("xingchi")) continue;
    try {
      const j = JSON.parse(line);
      if (j.provider !== "xingchi" && !String(j.model || "").startsWith("xingchi")) continue;
      if (!Array.isArray(j.tries) || !j.tries.length) continue;
      routeTotal++;
      if (j.status === 200) {
        const okIdx = j.tries.findIndex(t => t.status === 200);
        const n = okIdx >= 0 ? okIdx + 1 : 1;
        triesNeededDist[n] = (triesNeededDist[n] || 0) + 1;
        if (n === 1) firstTryOk++;
      } else {
        triesNeededDist["fail_final_" + j.status] = (triesNeededDist["fail_final_" + j.status] || 0) + 1;
      }
    } catch {}
  }
}
result.magpieRoutingRetries = { routesWithTries: routeTotal, succeededOnFirstAttempt: firstTryOk, triesDistribution: triesNeededDist };

fs.writeFileSync("<work-dir>", JSON.stringify(result, null, 2), "utf8");
console.log(JSON.stringify(result, null, 2));
