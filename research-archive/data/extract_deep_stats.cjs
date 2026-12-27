const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const dir = "<user-home>/.config/magpie";
const files = [];
if (fs.existsSync(path.join(dir, "usage-archive"))) {
  for (const f of fs.readdirSync(path.join(dir, "usage-archive")).filter(x => x.endsWith(".gz")).sort()) files.push(path.join(dir, "usage-archive", f));
}
files.push(path.join(dir, "usage.jsonl"));

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

function sanitizeMsg(msg) {
  let s = String(msg || "");
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>");
  s = s.replace(/resp_[A-Za-z0-9]+/g, "<response_id>");
  s = s.replace(/\b[0-9a-f]{32}\b/gi, "<hex32>");
  s = s.replace(/\b\d{17,}\b/g, "<longnum>");
  s = s.replace(/(request id[:：]?\s*)[A-Za-z0-9-]+/gi, "$1<id>");
  s = s.replace(/(Try again at )\S+( \S+)?/gi, "$1<time>");
  s = s.replace(/https?:\/\/[^\s,)]+/g, (u) => u.includes("127.0.0.1") ? "<local-url>" : "<url>");
  s = s.replace(/ext-channel#\d+\([^)]+\)/g, (m) => m.replace(/\([^)]+\)/, "(<domain>)"));
  s = s.replace(/01[a-z0-9]{25,}/gi, "<thread-id>");
  return s.trim().slice(0, 450);
}

let total = 0, ok200 = 0;
const statusCounts = {}, errTypeCounts = {}, modelStats = {}, epStats = {}, upstreamStatus = {}, tierServed = {};
const ttftAll = [], ttft200 = [], cacheRatios = [];
const templates = new Map();

for (const f of files) {
  const raw = f.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(f)).toString("utf8") : fs.readFileSync(f, "utf8");
  for (const line of raw.split("\n")) {
    if (!line.includes("xingchi")) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.provider !== "xingchi" && j.provider !== "xingchiapi") continue;
    total++;
    statusCounts[j.status] = (statusCounts[j.status] || 0) + 1;
    if (j.status === 200) ok200++;
    const st = Number.isFinite(j.upstream_status) ? j.upstream_status : "none";
    upstreamStatus[st] = (upstreamStatus[st] || 0) + 1;
    const ts = j.tier_served || "(unset)";
    tierServed[ts] = tierServed[ts] || { total: 0, ok: 0 };
    tierServed[ts].total++;
    if (j.status === 200) tierServed[ts].ok++;

    if (Number.isFinite(j.ttft_ms) && j.status === 200) ttft200.push(j.ttft_ms);
    if (Number.isFinite(j.ttft_ms) && j.ttft_ms > 0) ttftAll.push(j.ttft_ms);
    const cacheIn = (j.in || 0) + (j.cache_read || 0);
    if (j.status === 200 && cacheIn > 10000 && (j.in || 0) > 0 || (j.status === 200 && j.cache_read > 10000)) {
      cacheRatios.push((j.cache_read || 0) / Math.max(1, (j.in || 0) + (j.cache_read || 0)));
    }

    const m = j.model || "(unknown)";
    modelStats[m] = modelStats[m] || { total: 0, ok: 0, s429: 0, s503: 0, s403: 0, s401: 0, s400: 0, ttftMsSum: 0, msSum: 0 };
    modelStats[m].total++;
    if (j.status === 200) modelStats[m].ok++;
    if (j.status === 429) modelStats[m].s429++;
    if (j.status === 503) modelStats[m].s503++;
    if (j.status === 403) modelStats[m].s403++;
    if (j.status === 401) modelStats[m].s401++;
    if (j.status === 400) modelStats[m].s400++;
    if (Number.isFinite(j.ttft_ms)) modelStats[m].ttftMsSum += j.ttft_ms;
    if (Number.isFinite(j.ms)) modelStats[m].msSum += j.ms;

    const ep = j.ep || "(unset)";
    epStats[ep] = (epStats[ep] || 0) + 1;

    if (j.status !== 200) {
      const et = j.err_type || "(none)";
      errTypeCounts[et] = (errTypeCounts[et] || 0) + 1;
      const rawMsg = j.err || "";
      const tpl = sanitizeMsg(rawMsg);
      // strip trailing dynamic numbers for grouping
      const normKey = `${j.status}|${j.upstream_status ?? "-"}|${et}|${tpl.replace(/\d+/g, "N").slice(0, 180)}`;
      let e = templates.get(normKey);
      if (!e) {
        e = { status: j.status, upstream_status: st, err_type: et, count: 0, sample: tpl, msList: [], firstAt: j.t, lastAt: j.t, models: new Set() };
        templates.set(normKey, e);
      }
      e.count++;
      if (Number.isFinite(j.ms)) e.msList.push(j.ms);
      if (j.t < e.firstAt) e.firstAt = j.t;
      if (j.t > e.lastAt) e.lastAt = j.t;
      if (m) e.models.add(m);
    }
  }
}

const errCatalog = [...templates.values()].map(e => ({
  status: e.status,
  upstream_status: e.upstream_status,
  err_type: e.err_type,
  count: e.count,
  ms_p50: pct(e.msList, 0.5),
  ms_p90: pct(e.msList, 0.9),
  first_at: e.firstAt,
  last_at: e.lastAt,
  models: [...e.models],
  sample: e.sample
})).sort((a, b) => b.count - a.count);

for (const m of Object.values(modelStats)) {
  m.ttft_avg_ms = m.ttftMsSum ? Math.round(m.ttftMsSum / m.total) : null;
  m.ms_avg_ms = m.msSum ? Math.round(m.msSum / m.total) : null;
  delete m.ttftMsSum; delete m.msSum;
  m.ok_rate = Number((m.ok / m.total).toFixed(4));
}

const out = {
  generated_from: "offline magpie usage.jsonl + usage-archive/*.gz",
  scope: "provider in [xingchi, xingchiapi]",
  total, ok200, ok_rate: Number((ok200 / total).toFixed(4)),
  status_counts: statusCounts,
  upstream_status_counts: upstreamStatus,
  err_type_counts: errTypeCounts,
  endpoint_counts: epStats,
  tier_served: tierServed,
  ttft_ms_200: { n: ttft200.length, p10: pct(ttft200, 0.1), p25: pct(ttft200, 0.25), p50: pct(ttft200, 0.5), p75: pct(ttft200, 0.75), p90: pct(ttft200, 0.9), p95: pct(ttft200, 0.95), p99: pct(ttft200, 0.99) },
  cache_token_ratio_on_200: { n: cacheRatios.length, p10: pct(cacheRatios, 0.1), p25: pct(cacheRatios, 0.25), p50: pct(cacheRatios, 0.5), p75: pct(cacheRatios, 0.75), p90: pct(cacheRatios, 0.9) },
  by_model: modelStats,
  error_catalog_top: errCatalog.slice(0, 60)
};
fs.writeFileSync("<work-dir>", JSON.stringify(out, null, 2), "utf8");
console.log(JSON.stringify({ total, ok200, status_counts: statusCounts, upstream_status: upstreamStatus, err_type_counts: errTypeCounts, endpoint_counts: epStats, tier_served: tierServed, ttft_ms_200: out.ttft_ms_200, cache_token_ratio_on_200: out.cache_token_ratio_on_200, by_model: modelStats }, null, 2));
console.log("top 30 error samples:");
for (const e of errCatalog.slice(0, 30)) console.log(`[${e.count}x status=${e.status} up=${e.upstream_status} type=${e.err_type} p50=${e.ms_p50}ms] ${e.sample.slice(0, 180)}`);