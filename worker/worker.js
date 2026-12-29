function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Access-Key",
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

async function loadCosts(env) {
  const raw = await env.COSTS_KV.get("costs");
  return raw ? JSON.parse(raw) : [];
}

async function saveCosts(env, costs) {
  await env.COSTS_KV.put("costs", JSON.stringify(costs));
}

async function loadTopups(env) {
  const raw = await env.COSTS_KV.get("topups");
  return raw ? JSON.parse(raw) : [];
}

async function saveTopups(env, topups) {
  await env.COSTS_KV.put("topups", JSON.stringify(topups));
}

// ---- Campanhas table: metrics per level for a period (the list endpoints carry no metrics). ----
const METRIC_RANGES = ["TODAY", "YESTERDAY", "LAST_3_DAYS", "LAST_7_DAYS", "LAST_14_DAYS", "LAST_30_DAYS", "MONTH_TO_DATE"];
async function computeMetricsByLevel(env, range) {
  const out = { campaign: {}, adset: {}, ad: {} };
  const failed = [];
  const tokens = await getAllTokens(env, { visibleOnly: true });
  // NewsBreak now and then refuses an account for a moment (rate limit): ask again a couple of times before giving up on it,
  // so a day never comes back with some accounts silently missing.
  await Promise.all(tokens.map(async ([key, token]) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, attempt * 900));
      try {
        const [c, a, d] = await Promise.all([
          nbFetchReport(token, range, ["CAMPAIGN"], ["IMPRESSION"]),
          nbFetchReport(token, range, ["AD_SET"], ["IMPRESSION"]),
          nbFetchReport(token, range, ["AD"], ["IMPRESSION"]),
        ]);
        for (const r of c) out.campaign[r.campaignId] = nbRowToDoc(r);
        for (const r of a) out.adset[r.adSetId] = nbRowToDoc(r);
        for (const r of d) out.ad[r.adId] = nbRowToDoc(r);
        return;
      } catch (e) { /* try again */ }
    }
    failed.push(key);
  }));
  return { range, ...out, failedAccounts: failed, generatedAt: new Date().toISOString() };
}

// ---- Integrations: API keys pasted in the app (KV) override the server secrets of the same name. ----
const INTEGRATIONS = [
  { key: "VTURB_API_TOKEN", label: "Vturb", hint: "Token da API do Vturb" },
  { key: "REDTRACK_API_KEY", label: "RedTrack", hint: "API key do RedTrack (plataforma de vendas)" },
  { key: "RT_MIRROR_URL", label: "Meu painel RedTrack", hint: "Cole o link do seu painel, o que tem ?k= no final. Com ele o MGID mostra o valor das vendas, sem chave de API." },
];
async function loadIntegrations(env) {
  const raw = await env.COSTS_KV.get("integrations");
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}
// env with the in-app keys layered on top (falls back to the Cloudflare secret when the app has none)
async function keyedEnv(env) {
  const saved = await loadIntegrations(env);
  const e = Object.create(env);
  for (const i of INTEGRATIONS) if (saved[i.key] && saved[i.key].value) e[i.key] = saved[i.key].value;
  return e;
}

const VTURB_BASE = "https://analytics.vturb.net";
const VTURB_PLAYER_ID = "6a83665cf9bdc38fd3f3718a"; // HONEY - RITUAL GATES- DICAPRIO - [42:02] - EM USO
const VTURB_VIDEO_DURATION = 3388;

async function vturbFetch(env, path, options = {}) {
  const resp = await fetch(`${VTURB_BASE}${path}`, {
    ...options,
    headers: {
      "X-Api-Token": env.VTURB_API_TOKEN,
      "X-Api-Version": "v1",
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      ...(options.headers || {}),
    },
  });
  if (!resp.ok) throw new Error(`vturb ${path} -> ${resp.status}`);
  return resp.json();
}

function vturbFmtDate(d) {
  return d.toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

async function vturbStatsByField(env, field, since) {
  const now = new Date();
  return vturbFetch(env, "/sessions/stats_by_field", {
    method: "POST",
    body: JSON.stringify({
      player_id: VTURB_PLAYER_ID,
      start_date: vturbFmtDate(since),
      end_date: vturbFmtDate(now),
      field,
      video_duration: VTURB_VIDEO_DURATION,
    }),
  });
}

async function vturbStats(env) {
  const since24h = new Date(Date.now() - 24 * 3600 * 1000);
  const [live, devices, countries] = await Promise.all([
    vturbFetch(env, `/sessions/live_users?player_id=${VTURB_PLAYER_ID}&minutes=5`),
    vturbStatsByField(env, "device_type", since24h),
    vturbStatsByField(env, "country", since24h),
  ]);
  const liveNow = Array.isArray(live) ? live.reduce((a, d) => a + (d.live_users || 0), 0) : 0;
  return { liveNow, devices, countries, updatedAt: new Date().toISOString() };
}

async function getCached(env, key, ttlSeconds, computeFn, shouldCache) {
  const raw = await env.COSTS_KV.get(key);
  if (raw) {
    try {
      const cached = JSON.parse(raw);
      if (Date.now() - cached.ts < ttlSeconds * 1000) return cached.data;
    } catch {}
  }
  const data = await computeFn();
  if (!shouldCache || shouldCache(data)) await env.COSTS_KV.put(key, JSON.stringify({ ts: Date.now(), data }));
  return data;
}

function round2(x) { return Math.round(x * 100) / 100; }
function round4(x) { return Math.round(x * 10000) / 10000; }

function todayKeySaoPaulo() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function loadLibrary(env) {
  const raw = await env.COSTS_KV.get("library");
  return raw ? JSON.parse(raw) : [];
}
async function saveLibrary(env, items) {
  await env.COSTS_KV.put("library", JSON.stringify(items));
}
// Folder identity is a "/"-joined path of upper-case segments (e.g. "HL/LEVA1");
// "logo" is the special top-level logos folder and cannot have sub-folders.
function normFolderPath(raw) {
  const r = String(raw || "").trim();
  if (r.toLowerCase() === "logo") return "logo";
  return r
    .split("/")
    .map((seg) => seg.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12))
    .filter(Boolean)
    .slice(0, 6)
    .join("/");
}

function libItemCategory(i) {
  return i.category === "logo" ? "logo" : String(i.category || "").toUpperCase();
}

async function loadLinks(env) {
  const raw = await env.COSTS_KV.get("links");
  return raw ? JSON.parse(raw) : {};
}
async function saveLinks(env, links) {
  await env.COSTS_KV.put("links", JSON.stringify(links));
}

async function loadCopyPresets(env) {
  const raw = await env.COSTS_KV.get("copy_presets");
  return raw ? JSON.parse(raw) : [];
}
async function saveCopyPresets(env, items) {
  await env.COSTS_KV.put("copy_presets", JSON.stringify(items));
}

const DEFAULT_NICHES = ["ED", "NP", "BS", "TN", "WL"];

// One top folder per traffic source in the gallery, each with the niche folders inside (NEWSBREAK/ED, MGID/ED ...).
const SOURCE_ROOTS = ["NEWSBREAK", "MGID", "ADSKEEPER", "REVCONTENT", "TABOOLA", "OUTBRAIN"];
// A source folder that does not exist yet is created with a copy of the NewsBreak niche folders; existing ones are never touched.
function withSourceRoots(list) {
  if (list.indexOf("NEWSBREAK") === -1) return { list, changed: false };
  const nb = list.filter((n) => n.indexOf("NEWSBREAK/") === 0 && n.split("/").length === 2).map((n) => n.slice(10));
  const out = list.slice(); let changed = false;
  for (const root of SOURCE_ROOTS) {
    if (out.indexOf(root) !== -1) continue;
    out.push(root); changed = true;
    for (const n of nb) out.push(root + "/" + n);
  }
  return { list: out, changed };
}
async function loadNiches(env) {
  const raw = await env.COSTS_KV.get("niches");
  if (raw) {
    const list = JSON.parse(raw);
    const r = withSourceRoots(list);
    if (r.changed) await env.COSTS_KV.put("niches", JSON.stringify(r.list));
    return r.list;
  }
  await env.COSTS_KV.put("niches", JSON.stringify(DEFAULT_NICHES));
  return DEFAULT_NICHES;
}
async function saveNiches(env, list) {
  await env.COSTS_KV.put("niches", JSON.stringify(list));
}

async function loadCcSettings(env) {
  const raw = await env.COSTS_KV.get("cc_settings");
  return raw ? JSON.parse(raw) : { brandName: "", logoLibraryId: null };
}
async function saveCcSettings(env, settings) {
  await env.COSTS_KV.put("cc_settings", JSON.stringify(settings));
}

async function loadNichePresets(env) {
  const raw = await env.COSTS_KV.get("niche_presets");
  return raw ? JSON.parse(raw) : {};
}
async function saveNichePresets(env, obj) {
  await env.COSTS_KV.put("niche_presets", JSON.stringify(obj));
}

async function loadBrandPresets(env) {
  const raw = await env.COSTS_KV.get("brand_presets");
  return raw ? JSON.parse(raw) : [];
}
async function saveBrandPresets(env, items) {
  await env.COSTS_KV.put("brand_presets", JSON.stringify(items));
}

async function loadAccountSettings(env) {
  const raw = await env.COSTS_KV.get("account_settings");
  return raw ? JSON.parse(raw) : {};
}
async function saveAccountSettings(env, settings) {
  await env.COSTS_KV.put("account_settings", JSON.stringify(settings));
}

const NB_BASE = "https://business.newsbreak.com/business-api/v1";
const NB_TOKEN_ENV = { vini: "NEWSBREAK_TOKEN_VINI", pretorian: "NEWSBREAK_TOKEN_PRETORIAN", neia: "NEWSBREAK_TOKEN_NEIA", alan: "NEWSBREAK_TOKEN_ALAN", troya: "NEWSBREAK_TOKEN_TROYA" };

// All usable [accountKey, token] pairs: the hardcoded 5 (env secrets) plus
// any self-service accounts registered via /accounts (tokens stored in KV).
// An account switched off in "Contas" still shows on the day it was switched off (e.g. restricted today) and disappears
// from the next day on; legacy switched-off accounts (no "since" date) are hidden right away. Their history stays in the records.
function accountVisible(settings, key, today) {
  const s = settings && settings[key];
  if (!s || s.active !== false) return true;
  return !!s.since && s.since === today;
}

// opts.visibleOnly: leave out the accounts that are switched off (live data, metrics, rules). Records/backfill use all.
async function getAllTokens(env, opts) {
  let entries = Object.entries(NB_TOKEN_ENV)
    .map(([key, envVar]) => [key, env[envVar]])
    .filter(([, token]) => !!token);
  const custom = await loadCustomAccounts(env);
  for (const [key, meta] of Object.entries(custom)) {
    if (meta && meta.token && !meta.createOnly) entries.push([key, meta.token]);
  }
  if (opts && opts.visibleOnly) {
    const st = await loadAccountSettings(env), today = todayKeySaoPaulo();
    entries = entries.filter(([key]) => accountVisible(st, key, today));
  }
  return entries;
}

// "TODAY" uses NewsBreak's REALTIME data source (what RedTrack also shows). The default (HOURLY) is the settlement report and stays empty for
// hours on a fresh account, which is why spend showed "–" while the money was already being spent. Other ranges only exist as HOURLY.
async function nbFetchReport(token, dateRange, dimensions, extraMetrics) {
  // dateRange may be { fixed: "YYYY-MM-DD" } = one specific day (today's date is served as TODAY, in real time)
  // ...or { from, to } = a closed span of past days
  let fixed = null, span = null;
  if (dateRange && typeof dateRange === "object") {
    if (dateRange.from) { span = dateRange; dateRange = "FIXED"; }
    else { fixed = dateRange.fixed; dateRange = fixed === todayKeySaoPaulo() ? "TODAY" : "FIXED"; }
  }
  const body = {
    name: "live worker",
    timezone: "America/Sao_Paulo",
    dateRange,
    ...(dateRange === "FIXED" ? { startDate: span ? span.from : fixed, endDate: span ? span.to : fixed } : {}),
    dimensions: dimensions || ["DATE"],
    metrics: ["COST", "CLICK", "CPC", ...(extraMetrics || [])],
    eventMetrics: [
      { eventType: "initiate_checkout", metrics: ["COUNT", "CPA"] },
      { eventType: "complete_payment", metrics: ["COUNT", "CPA", "VALUE"] },
    ],
  };
  const run = async (extra) => {
    const resp = await fetch(`${NB_BASE}/reports/getIntegratedReport`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Access-Token": token },
      body: JSON.stringify({ ...body, ...extra }),
    });
    if (!resp.ok) throw new Error(`nb report -> ${resp.status}`);
    const data = await resp.json();
    if (data.code !== 0 || !data.data) throw new Error(`nb report -> code ${data.code}`);
    return data.data.rows;
  };
  if (dateRange === "TODAY") {
    try { return await run({ dataSource: "REALTIME" }); } catch (e) { /* realtime refused: fall back to the settlement report */ }
  }
  return run({});
}

function nbRowToDoc(r) {
  const ic = (r.eventCount && r.eventCount.initiate_checkout) || 0;
  const venda = (r.eventCount && r.eventCount.complete_payment) || 0;
  const cost = r.costDecimal / 100;
  const fat = ((r.eventValueDecimal && r.eventValueDecimal.complete_payment) || 0) / 100;
  return {
    date: r.date,
    cost: round2(cost),
    click: r.click,
    cpc: r.click ? round4(r.cpcDecimal / 100) : 0,
    ic,
    custoIc: ic ? round2(cost / ic) : null,
    venda,
    faturamento: round2(fat),
    cpa: venda ? round2(cost / venda) : null,
    roas: cost ? round4(fat / cost) : null,
    impression: r.impression || 0,
    cpm: r.impression ? round2((cost / r.impression) * 1000) : null,
    ctr: r.impression ? round2((r.click / r.impression) * 100) : null,
    partial: true,
  };
}

// Ad accounts added by hand (Contas > lista manual) may have no name saved. Ask NewsBreak for the real name through the org listing
// (the same call that already returns "[Agency Aurora] Troya"...). Names are never invented: if NewsBreak does not tell, it stays blank.
async function nbFillNames(env, token, accountKey, custom, list) {
  const isBlank = (a) => !a.name || a.name === a.id;
  if (!list.some(isBlank)) return list;
  let cache = {};
  try { cache = JSON.parse((await env.COSTS_KV.get("adacc_names")) || "{}"); } catch {}
  list = list.map((a) => (isBlank(a) && cache[a.id] ? { ...a, name: cache[a.id] } : a));
  const blank = list.filter(isBlank);
  if (!blank.length) return list;
  // don't hit NewsBreak on every page load when it has nothing to tell: retry every 10 minutes
  const triedAt = Number(await env.COSTS_KV.get("adacc_names_try:" + accountKey)) || 0;
  if (Date.now() - triedAt < 600000) return list;
  await env.COSTS_KV.put("adacc_names_try:" + accountKey, String(Date.now()));
  const cands = [custom[accountKey] && custom[accountKey].orgId, ...Object.values(NB_ORG_ID_FALLBACK)].filter(Boolean);
  const tried = new Set(), found = {};
  for (const org of cands) {
    if (tried.has(org)) continue;
    tried.add(org);
    try {
      for (const a of await nbGetAdAccountsForToken(token, accountKey, org)) if (a.name) found[a.id] = a.name;
    } catch {}
    if (blank.every((a) => found[a.id])) break;
  }
  const out = list.map((a) => ((!a.name || a.name === a.id) && found[a.id] ? { ...a, name: found[a.id] } : a));
  if (Object.keys(found).some((id) => blank.find((a) => a.id === id))) {
    let cur = {}; try { cur = JSON.parse((await env.COSTS_KV.get("adacc_names")) || "{}"); } catch {}
    for (const a of blank) if (found[a.id]) cur[a.id] = found[a.id];
    await env.COSTS_KV.put("adacc_names", JSON.stringify(cur));
  }
  return out;
}

// Ad accounts NewsBreak lists for the token's organization, with the same 5-minute cache as /nb/ad-accounts (shared key), so the live view
// does not hit NewsBreak every few seconds. Falls back to the last good list when NewsBreak does not answer.
async function nbListedAdAccounts(env, key, token, custom) {
  const ck = "adacc:" + key;
  let cached = null;
  try { cached = JSON.parse((await env.COSTS_KV.get(ck)) || "null"); } catch {}
  if (cached && Array.isArray(cached.data) && Date.now() - cached.ts < 300000) return cached.data;
  try {
    const raw = await nbGetAdAccountsForToken(token, key, custom[key] && custom[key].orgId);
    const accounts = await nbFillNames(env, token, key, custom, raw);
    await env.COSTS_KV.put(ck, JSON.stringify({ ts: Date.now(), data: accounts }));
    return accounts;
  } catch (e) {
    return cached && Array.isArray(cached.data) ? cached.data : [];
  }
}

// Ad accounts to read in the live view for an account WITHOUT a manual list. The report-based list below only knows ad accounts that already
// have settled spend in the last 30 days (that report is empty for hours on a brand-new ad account), so a new ad account was invisible: its
// campaigns never reached Campanhas, Rejeições or the rules. Union it with the accounts NewsBreak lists directly.
async function nbLiveAdAccounts(env, key, token, custom) {
  let out = {}, reportErr = null;
  try { out = await nbGetAdAccounts(token); } catch (e) { reportErr = e; }
  const listed = await nbListedAdAccounts(env, key, token, custom);
  if (reportErr && !listed.length) throw reportErr; // keep the old behaviour: nothing could be read -> the account counts as failed
  for (const a of listed) if (a && a.id && (!out[a.id] || out[a.id] === a.id)) out[a.id] = a.name || a.id;
  return out;
}

async function nbGetAdAccounts(token) {
  const rows = await nbFetchReport(token, "LAST_30_DAYS", ["AD_ACCOUNT"]);
  const seen = {};
  for (const r of rows) seen[r.adAccountId] = r.adAccount || r.adAccountId;
  return seen;
}

async function nbGetList(path, token, adAccountId) {
  let rows = [];
  let page = 1;
  while (true) {
    const qs = new URLSearchParams({ adAccountId, pageNo: String(page), pageSize: "500" });
    const resp = await fetch(`${NB_BASE}/${path}/getList?${qs}`, {
      headers: { "Content-Type": "application/json", "Access-Token": token },
    });
    if (!resp.ok) throw new Error(`nb ${path} getList -> ${resp.status}`);
    const data = (await resp.json()).data;
    rows = rows.concat(data.list);
    if (!data.hasNext) break;
    page++;
  }
  return rows;
}

function nbMetricsFor(map, id) {
  const m = map && map[id];
  if (!m) return { todayCost: null, todayClick: null, todayVenda: null, todayCpa: null };
  return {
    todayCost: m.cost, todayClick: m.click, todayVenda: m.venda, todayCpa: m.cpa,
    todayIc: m.ic, todayCustoIc: m.custoIc, todayFat: m.faturamento, todayImpr: m.impression,
    todayCpm: m.cpm, todayCtr: m.ctr, todayCpc: m.cpc,
  };
}

async function nbBuildCampaignsForAccount(token, accountKey, adAccountId, adAccountName, campaignMetrics, adsetMetrics, adMetrics) {
  const [rawCampaigns, rawAdsets, rawAds] = await Promise.all([
    nbGetList("campaign", token, adAccountId),
    nbGetList("ad-set", token, adAccountId),
    nbGetList("ad", token, adAccountId),
  ]);

  const adsetsByCampaign = {};
  for (const a of rawAdsets) {
    if (a.onlineStatus === "DELETED") continue;
    (adsetsByCampaign[a.campaignId] = adsetsByCampaign[a.campaignId] || []).push(a);
  }
  const adsByAdset = {};
  for (const a of rawAds) {
    if (a.onlineStatus === "DELETED") continue;
    (adsByAdset[a.adSetId] = adsByAdset[a.adSetId] || []).push(a);
  }

  const campaigns = [];
  for (const c of rawCampaigns) {
    if (c.onlineStatus === "DELETED") continue;
    const myAdsets = adsetsByCampaign[c.id] || [];
    const adsetSummaries = [];
    let anyAdsetReallyOn = false;
    for (const a of myAdsets) {
      const myAds = adsByAdset[a.id] || [];
      const adsOn = myAds.filter((ad) => ad.status === "ON").length;
      const adsetReallyOn = a.status === "ON" && adsOn > 0;
      if (adsetReallyOn) anyAdsetReallyOn = true;
      adsetSummaries.push({
        id: a.id, name: a.name, status: a.status, onlineStatus: a.onlineStatus,
        budget: a.budget != null ? a.budget / 100 : null,
        budgetType: a.budgetType, adsOn, adsTotal: myAds.length, reallyActive: adsetReallyOn,
        ads: myAds.map((ad) => {
          const content = (ad.creative && ad.creative.content) || {};
          return {
            id: ad.id, name: ad.name, status: ad.status, onlineStatus: ad.onlineStatus, auditStatus: ad.auditStatus,
            creativeType: ad.creative && ad.creative.type, assetUrl: content.assetUrl, headline: content.headline,
            ...(ad.auditStatus === "REJECTED" ? {
              statusTxt: ad.statusTxt || "", description: content.description, brandName: content.brandName,
              callToAction: content.callToAction, clickThroughUrl: content.clickThroughUrl, logoUrl: content.logoUrl,
            } : {}),
            ...nbMetricsFor(adMetrics, ad.id),
          };
        }),
        ...nbMetricsFor(adsetMetrics, a.id),
      });
    }
    const reallyActive = c.status === "ON" && anyAdsetReallyOn;
    const activeBudget = adsetSummaries.filter((a) => a.reallyActive && a.budget).reduce((s, a) => s + a.budget, 0);
    campaigns.push({
      id: c.id, name: c.name, accountKey, adAccountId, adAccountName,
      objective: c.objective, activeBudget: activeBudget ? round2(activeBudget) : null,
      status: c.status, onlineStatus: c.onlineStatus,
      adSetsOn: adsetSummaries.filter((a) => a.status === "ON").length,
      adSetsTotal: adsetSummaries.length, reallyActive, adSets: adsetSummaries,
      ...nbMetricsFor(campaignMetrics, c.id),
    });
  }
  return campaigns;
}

const REDTRACK_SOURCE_MAP = { VINI: "vini", PRETORIAN: "pretorian", NEIA: "neia", ALAN: "alan", TROYA: "troya" };

function redtrackAccountKey(source) {
  const upper = (source || "").toUpperCase();
  for (const [needle, key] of Object.entries(REDTRACK_SOURCE_MAP)) {
    if (upper.includes(needle)) return key;
  }
  return null;
}

async function rtFetchReport(env, dateFrom, dateTo, group) {
  const qs = new URLSearchParams({
    api_key: env.REDTRACK_API_KEY,
    group: group || "source,date",
    date_from: dateFrom,
    date_to: dateTo,
    timezone: "America/Sao_Paulo",
  });
  if (String(group || "").indexOf("sub1") !== -1) qs.set("per", "1000"); // one line per campaign and day: do not let the page size cut it
  const resp = await fetch(`https://api.redtrack.io/report?${qs}`);
  if (!resp.ok) throw new Error(`redtrack report -> ${resp.status}`);
  return resp.json();
}

async function rtFetchRegionReport(env, dateFrom, dateTo) {
  const qs = new URLSearchParams({
    api_key: env.REDTRACK_API_KEY,
    group: "region",
    date_from: dateFrom,
    date_to: dateTo,
    timezone: "America/Sao_Paulo",
  });
  const resp = await fetch(`https://api.redtrack.io/report?${qs}`);
  if (!resp.ok) throw new Error(`redtrack region report -> ${resp.status}`);
  return resp.json();
}

// The user's own RedTrack panel (a read-only mirror that logs in to RedTrack). Its link carries the access key.
function rtMirrorOf(env) {
  try { const u = new URL(env.RT_MIRROR_URL || ""); const k = u.searchParams.get("k"); return u.protocol === "https:" && k ? { base: u.origin, k } : null; } catch { return null; }
}
async function rtMirrorReport(m, from, to, group, sub1) {
  const qs = new URLSearchParams({ k: m.k, from, to, group });
  if (sub1) { qs.set("fk", "sub1"); qs.set("fv", sub1); }
  const resp = await fetch(`${m.base}/api/report?${qs}`);
  if (!resp.ok) throw new Error(`painel redtrack -> ${resp.status}`);
  const j = await resp.json();
  if (!j || !Array.isArray(j.rows)) throw new Error("painel redtrack -> resposta sem linhas");
  return j.rows; // { key, purchases, revenue, ... }
}
// the panel sums a period, so ask one day at a time and keep each day: closed days are rarely asked again
// RedTrack is a shared account with a request limit: one question at a time, and a long period fills up over a few reads.
const rtMirrorBusy = {};
async function rtMirrorDay(env, m, day, fresh) {
  const ck = "rtm:" + day;
  let hit = null;
  try { hit = JSON.parse((await env.COSTS_KV.get(ck)) || "null"); } catch { /* ignore a broken entry */ }
  if (hit && Date.now() - hit.ts <= fresh) return { hit };
  try {
    const busy = (env.__pid || "") + "|" + day;
    rtMirrorBusy[busy] = rtMirrorBusy[busy] || (async () => {
      const rows = await rtMirrorReport(m, day, day, "sub1");
      const got = { ts: Date.now(), rows: rows.filter((r) => /^\d{3,25}$/.test(String(r.key)) && (r.purchases || r.revenue)).map((r) => [String(r.key), Number(r.purchases) || 0, Number(r.revenue) || 0]) };
      await env.COSTS_KV.put(ck, JSON.stringify(got), { expirationTtl: 3456000 });
      return got;
    })().finally(() => { delete rtMirrorBusy[busy]; });
    return { hit: await rtMirrorBusy[busy], asked: true };
  } catch (e) { return { hit, asked: true, error: String((e && e.message) || e).slice(0, 80) }; }
}
async function rtMirrorDays(env, m, from, to) {
  const today = todayKeySaoPaulo(), yesterday = shiftDayKeySP(today, -1);
  const map = {}, list = dashDayList(from, to).slice(-35).reverse(); // newest first
  let stale = false, missing = 0, error = null, asked = 0;
  for (const day of list) {
    // after an error, or after 12 questions, only what is already kept
    const fresh = error || asked >= 12 ? Infinity : day >= today ? 90000 : day === yesterday ? 1800000 : 43200000;
    let got;
    if (fresh === Infinity) {
      let hit = null;
      try { hit = JSON.parse((await env.COSTS_KV.get("rtm:" + day)) || "null"); } catch { /* ignore */ }
      got = { hit };
    } else got = await rtMirrorDay(env, m, day, fresh);
    if (got.asked) asked++;
    if (got.error) error = got.error;
    if (!got.hit) { missing++; continue; }
    if (got.error) stale = true;
    for (const [id, venda, fat] of got.hit.rows || []) map[id + "|" + day] = { venda, fat };
  }
  // half a period would look like lost sales: say it is not complete yet instead
  if (missing) return { map: null, error: error || "painel redtrack: ainda lendo os dias anteriores" };
  return stale ? { map, stale: true } : { map };
}

// Sales as RedTrack sees them, matched to the campaign that made them: both tracking links carry sub1 = campaign id
// (NewsBreak __CAMPAIGN_ID__, MGID {campaign_id}). Cached and shared so RedTrack is asked as little as possible.
// null = RedTrack not connected here. map null = connected but not answering and nothing kept.
// fromPanel: only MGID reads the user's panel (it sends sales without value); NewsBreak's pixel already matches RedTrack.
async function rtCampaignDays(env, from, to, fromPanel) {
  const ke = await keyedEnv(env), mirror = fromPanel ? rtMirrorOf(ke) : null;
  if (mirror) return rtMirrorDays(env, mirror, from, to);
  if (!ke.REDTRACK_API_KEY) return null;
  const ck = "rtcd:" + from + ":" + to;
  let hit = null;
  try { hit = JSON.parse((await env.COSTS_KV.get(ck)) || "null"); } catch { /* ignore a broken entry */ }
  if (hit && Date.now() - hit.ts < 120000) return { map: hit.map };
  try {
    const map = {};
    for (const r of await rtFetchReport(ke, from, to, "sub1,date")) {
      const id = String(r.sub1 != null ? r.sub1 : "").trim(), day = String(r.date || "").slice(0, 10);
      if (!/^\d{3,25}$/.test(id) || !day) continue;
      const x = map[id + "|" + day] || (map[id + "|" + day] = { venda: 0, fat: 0 });
      x.venda += Number(r.convtype1) || 0; x.fat += Number(r.revenuetype1) || 0;
    }
    await env.COSTS_KV.put(ck, JSON.stringify({ ts: Date.now(), map }), { expirationTtl: 86400 });
    return { map };
  } catch (e) {
    return hit ? { map: hit.map, stale: true } : { map: null, error: String((e && e.message) || e).slice(0, 80) };
  }
}
// NewsBreak accounts that RedTrack does not tell apart by source name (PARETO's): their sales come campaign by campaign.
async function rtByCampaignOwner(env, from, to) {
  const rt = await rtCampaignDays(env, from, to);
  if (!rt || !rt.map) return null;
  const owner = {};
  try { for (const m of Object.values(JSON.parse((await env.COSTS_KV.get("rk_meta")) || "{}"))) if (m.c && m.k) owner[m.c] = m.k; } catch { /* no ad index yet */ }
  try { const j = JSON.parse((await env.COSTS_KV.get("live_campanhas")) || "{}"); for (const c of (j.data || j).campaigns || []) owner[c.id] = c.accountKey; } catch { /* no snapshot */ }
  const sums = {};
  for (const [k, x] of Object.entries(rt.map)) {
    const [id, day] = k.split("|"), acc = owner[id];
    if (!acc) continue;
    const o = sums[acc + "|" + day] || (sums[acc + "|" + day] = { venda: 0, faturamento: 0 });
    o.venda += x.venda; o.faturamento = round2(o.faturamento + x.fat);
  }
  const known = new Set(Object.values(owner)), named = new Set(Object.values(REDTRACK_SOURCE_MAP));
  return (accountKey, day) => (named.has(accountKey) || !known.has(accountKey)) ? null : (sums[accountKey + "|" + day] || { venda: 0, faturamento: 0 });
}

// Daily history per account (the shape of data.json's "accounts"), straight from NewsBreak (+ RedTrack when a key exists), so accounts that the
// hourly GitHub sync does not cover (PARETO has none) still fill Dashboard > Ontem / 7 dias / Este mês. Today is NOT here: it is live.
async function computeHistory(env) {
  const today = todayKeySaoPaulo();
  const ke = await keyedEnv(env);
  const rt = {};
  if (ke.REDTRACK_API_KEY) {
    try {
      const from = new Date(Date.now() - 31 * 86400000).toISOString().slice(0, 10);
      for (const r of await rtFetchReport(ke, from, today)) {
        const key = redtrackAccountKey(r.source), day = r.date && String(r.date).slice(0, 10);
        if (!key || !day) continue;
        const cur = rt[key + "|" + day] || { venda: 0, faturamento: 0 };
        cur.venda += r.convtype1 || 0; cur.faturamento += r.revenuetype1 || 0;
        rt[key + "|" + day] = cur;
      }
    } catch { /* RedTrack down: NewsBreak's own sales numbers stay */ }
  }
  const byCampaign = await rtByCampaignOwner(env, new Date(Date.now() - 31 * 86400000).toISOString().slice(0, 10), today);
  const accounts = {};
  const tokens = await getAllTokens(env, { visibleOnly: true });
  await Promise.all(tokens.map(async ([key, token]) => {
    try {
      const rows = await nbFetchReport(token, "LAST_30_DAYS", ["DATE"], ["IMPRESSION"]);
      const byDay = {};
      for (const r of rows) {
        const day = rkDayOf(r.date);
        if (!day || day >= today) continue;
        const doc = nbRowToDoc(r);
        doc.date = day;
        if (day < today) delete doc.partial;
        const x = rt[key + "|" + day] || (byCampaign && byCampaign(key, day));
        if (x) {
          doc.venda = x.venda; doc.faturamento = round2(x.faturamento);
          doc.cpa = x.venda ? round2(doc.cost / x.venda) : null;
          doc.roas = doc.cost ? round4(x.faturamento / doc.cost) : null;
          doc.vendaSource = "redtrack";
        }
        byDay[day] = doc;
      }
      accounts[key] = byDay;
    } catch { /* this account unreadable now: it just adds nothing */ }
  }));
  return { generatedAt: new Date().toISOString(), accounts };
}

// NewsBreak now and then refuses for a moment (request limit): ask again before giving up
async function dashRetry(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) { if (i >= 2) throw e; await new Promise((r) => setTimeout(r, 1200 * (i + 1))); }
  }
}
// Dashboard > Tudo: NewsBreak per campaign AND per day between two days, each campaign with its niche
// (same order as the ranking: niche in the campaign name -> marked by hand -> the system's default niche).
async function dashNbNames(env) {
  const names = {};
  try { for (const m of Object.values(JSON.parse((await env.COSTS_KV.get("rk_meta")) || "{}"))) if (m.c && m.cn) names[m.c] = m.cn; } catch { /* no ad index yet */ }
  try { const j = JSON.parse((await env.COSTS_KV.get("live_campanhas")) || "{}"); for (const c of (j.data || j).campaigns || []) names[c.id] = c.name; } catch { /* no snapshot */ }
  return names;
}
async function computeDashNb(env, from, to) {
  const today = todayKeySaoPaulo(), yesterday = shiftDayKeySP(today, -1);
  const names = await dashNbNames(env);
  const codes = await rkNicheCodes(env), nicheMap = await rkLoadNicheMap(env);
  let defNiche = String((await env.COSTS_KV.get("rk_default_niche")) || "").toUpperCase();
  if (!codes.has(defNiche)) defNiche = "";
  const camps = {}, days = [], failedAccounts = [];
  const add = (accountKey, r, day) => {
    if (!r.campaignId || !day) return;
    const d = nbRowToDoc(r), id = String(r.campaignId);
    const c = camps[id] = camps[id] || { accountKey, id, name: r.campaign || r.campaignName || names[id] || "", cost: 0, click: 0, ic: 0, venda: 0, faturamento: 0 };
    c.cost = round2(c.cost + d.cost); c.click += d.click || 0; c.ic += d.ic; c.venda += d.venda; c.faturamento = round2(c.faturamento + d.faturamento);
    days.push({ c: id, date: day, cost: d.cost, click: d.click || 0, impression: d.impression || 0, ic: d.ic, venda: d.venda, faturamento: d.faturamento });
  };
  const staleAccounts = [];
  await Promise.all((await getAllTokens(env, { visibleOnly: true })).map(async ([key, token]) => {
    const lastKey = "dashnb_last:" + key + ":" + from + ":" + to;
    try {
      const rows = await dashRetry(async () => {
        const out = [], end = to < today ? to : yesterday;
        for (let a = from; a <= end; a = shiftDayKeySP(a, 30)) { // NewsBreak takes at most 30 days per request with the DATE cut
          const b = shiftDayKeySP(a, 29);
          for (const r of await nbFetchReport(token, { from: a, to: b < end ? b : end }, ["DATE", "CAMPAIGN"], ["IMPRESSION"])) out.push([rkDayOf(r.date), r]);
        }
        if (to >= today) for (const r of await nbFetchReport(token, "TODAY", ["CAMPAIGN"], ["IMPRESSION"])) out.push([today, r]);
        return out;
      });
      await env.COSTS_KV.put(lastKey, JSON.stringify(rows), { expirationTtl: 86400 });
      rows.forEach(([day, r]) => add(key, r, day));
    } catch {
      const old = JSON.parse((await env.COSTS_KV.get(lastKey)) || "null"); // the last good reading beats leaving the account out
      if (old) { staleAccounts.push(key); old.forEach(([day, r]) => add(key, r, day)); } else failedAccounts.push(key);
    }
  }));
  // sales and revenue: RedTrack when it is connected
  const rt = await rtCampaignDays(env, from, to);
  if (rt && rt.map) {
    const seen = new Set();
    for (const d of days) { const k = d.c + "|" + d.date, x = rt.map[k]; seen.add(k); d.venda = x ? x.venda : 0; d.faturamento = x ? round2(x.fat) : 0; }
    for (const [k, x] of Object.entries(rt.map)) { // a sale on a day the campaign had no delivery still counts
      const [c, date] = k.split("|");
      if (!seen.has(k) && camps[c]) days.push({ c, date, cost: 0, click: 0, impression: 0, ic: 0, venda: x.venda, faturamento: round2(x.fat) });
    }
    for (const c of Object.values(camps)) { c.venda = 0; c.faturamento = 0; }
    for (const d of days) { const c = camps[d.c]; if (c) { c.venda += d.venda; c.faturamento = round2(c.faturamento + d.faturamento); } }
  }
  const campaigns = Object.values(camps).map((c) => {
    const byName = String(c.name || "").split(" - ")[0].trim().toUpperCase();
    return { ...c, niche: codes.has(byName) ? byName : (nicheMap[c.id] || defNiche) };
  });
  return { from, to, campaigns, days, failedAccounts, staleAccounts, revenueSource: rt && rt.map ? "redtrack" : "pixel", rtConnected: !!rt, rtError: rt ? rt.error || (rt.stale ? "stale" : null) : null, generatedAt: new Date().toISOString() };
}

const dashDayList = (from, to) => { const out = []; for (let d = from; d <= to && out.length < 62; d = shiftDayKeySP(d, 1)) out.push(d); return out; };

// Dashboard > Tudo: MGID per campaign and per day.
async function computeDashMgid(env, from, to) {
  const conns = await mgidConns(env);
  const rtc = await rtCampaignDays(env, from, to, true), rt = rtc && rtc.map;
  const campaigns = [], days = [], accounts = [];
  const today = todayKeySaoPaulo(), yesterday = shiftDayKeySP(today, -1);
  await Promise.all(conns.map(async (conn) => {
    const lastKey = "dashmg_last:" + conn.id + ":" + from + ":" + to;
    try {
      const camps = await mgidCampaigns(conn);
      let rows = null, cut = "date";
      try {
        const rep = await mgidReport(conn, from, to, ["date", "campaignId"]);
        if (!rep.length || rep[0].date || rep[0].day) rows = rep.map((r) => [String(r.date || r.day).slice(0, 10), r]);
        else cut = "sem data: " + Object.keys(rep[0]).join(",");
      } catch (e) {
        if (/-> 429/.test(String(e && e.message))) throw e; // over the request limit: asking 14 more times would only make it worse
        cut = String((e && e.message) || e).slice(0, 160);
      }
      if (!rows) { // day by day, one at a time, keeping the closed days so the next round asks only for what is missing
        rows = [];
        for (const d of dashDayList(from, to).slice(-31)) {
          const ck = "dashmg:" + conn.id + ":" + d;
          let list = d < today ? JSON.parse((await env.COSTS_KV.get(ck)) || "null") : null;
          if (!list) {
            list = await mgidReport(conn, d, d, ["campaignId"]);
            if (d < today) await env.COSTS_KV.put(ck, JSON.stringify(list), { expirationTtl: d < yesterday ? 86400 : 1800 });
          }
          for (const r of list) rows.push([d, r]);
        }
      }
      const mine = { campaigns: camps.map((c) => ({ accountId: conn.id, id: c.id, name: c.name })), days: [] };
      for (const [date, r] of rows) {
        const m = mgMetrics(r), id = String(r.campaignId), x = rt && rt[id + "|" + date];
        mine.days.push({ c: id, date, cost: m.spent, click: m.clicks, impression: m.impressions, ic: m.ic, venda: rt ? (x ? x.venda : 0) : m.conversions, faturamento: rt ? round2(x ? x.fat : 0) : m.revenue });
      }
      await env.COSTS_KV.put(lastKey, JSON.stringify(mine), { expirationTtl: 86400 });
      accounts.push({ id: conn.id, name: conn.name, ok: true, cut });
      campaigns.push(...mine.campaigns); days.push(...mine.days);
    } catch (e) {
      const error = String((e && e.message) || e).slice(0, 160);
      const old = JSON.parse((await env.COSTS_KV.get(lastKey)) || "null"); // the last good reading beats leaving the account out
      accounts.push({ id: conn.id, name: conn.name, ok: false, stale: !!old, error });
      if (old) { campaigns.push(...old.campaigns); days.push(...old.days); }
    }
  }));
  return { from, to, revenueSource: rt ? "redtrack" : "mgid", rtConnected: !!rtc, rtError: rtc ? rtc.error || (rtc.stale ? "stale" : null) : null, accounts, campaigns, days, generatedAt: new Date().toISOString() };
}

// Dashboard > Tudo, hour by hour (Brasília). `sample` lists the field names of one report row, to diagnose an unreadable hour.
function dashHour(r) {
  const v = r.hour != null ? r.hour : r.hourOfDay != null ? r.hourOfDay : r.date;
  if (v == null) return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{1,2})(?::\d\d)?$/) || s.match(/[T ](\d{1,2})(?::|$)/) || s.match(/^\d{4}-?\d\d-?\d\d-(\d\d)$/) || s.match(/^\d{8}(\d\d)$/);
  const h = m ? Number(m[1]) : NaN;
  return h >= 0 && h <= 23 ? h : null;
}
async function computeDashHours(env, from, to) {
  const today = todayKeySaoPaulo(), yesterday = shiftDayKeySP(today, -1);
  const rows = [], failed = [], sample = {};
  let unread = 0;
  const push = (src, campaignId, r, m) => {
    const hour = dashHour(r);
    if (hour == null) { unread++; return; }
    rows.push({ src, c: String(campaignId || ""), hour, ...m });
  };
  const note = (src, list) => { if (!sample[src] && list[0]) sample[src] = Object.fromEntries(Object.entries(list[0]).filter(([k, v]) => typeof v !== "object" && /date|hour|time|day/i.test(k)).concat([["keys", Object.keys(list[0]).join(",")]])); };
  // NewsBreak gives the HOUR cut for one day per request only: ask day by day, and keep the days already closed
  const days = dashDayList(from, to).slice(-14);
  await Promise.all((await getAllTokens(env, { visibleOnly: true })).map(async ([key, token]) => {
    for (const day of days) {
      try {
        const ck = "dashhr:" + key + ":" + day, old = day < yesterday;
        let list = day < today ? JSON.parse((await env.COSTS_KV.get(ck)) || "null") : null;
        if (!list) {
          const raw = await dashRetry(() => nbFetchReport(token, { fixed: day }, ["HOUR", "CAMPAIGN"]));
          note("newsbreak", raw);
          list = raw.map((r) => { const d = nbRowToDoc(r); return { c: r.campaignId, hour: r.hour, cost: d.cost, ic: d.ic, venda: d.venda, faturamento: d.faturamento }; });
          if (day < today) await env.COSTS_KV.put(ck, JSON.stringify(list), { expirationTtl: old ? 86400 : 1800 });
        }
        for (const r of list) push("newsbreak", r.c, { hour: r.hour }, { cost: r.cost, ic: r.ic, venda: r.venda, faturamento: r.faturamento });
      } catch (e) { failed.push("NewsBreak"); sample.newsbreakError = String((e && e.message) || e).slice(0, 120); }
    }
  }));
  await Promise.all((await mgidConns(env)).map(async (conn) => {
    const lastKey = "dashhr_last:" + conn.id + ":" + days[0] + ":" + to;
    let rep = null;
    try {
      rep = await mgidReport(conn, days[0], to, ["hour", "campaignId"]);
      note("mgid", rep);
      await env.COSTS_KV.put(lastKey, JSON.stringify(rep), { expirationTtl: 86400 });
    } catch (e) {
      sample.mgidError = String((e && e.message) || e).slice(0, 120);
      rep = JSON.parse((await env.COSTS_KV.get(lastKey)) || "null");
      if (!rep) failed.push("MGID");
    }
    for (const r of rep || []) { const m = mgMetrics(r); push("mgid", r.campaignId, r, { cost: m.spent, ic: m.ic, venda: m.conversions, faturamento: m.revenue }); }
  }));
  // sales by hour from RedTrack when it is connected and answers with the hour; otherwise the sources' own numbers stay
  let salesFrom = "pixel";
  const ke = await keyedEnv(env), mirror = rtMirrorOf(ke);
  let rtError = null;
  if (ke.REDTRACK_API_KEY && rows.length) {
    try {
      const bySrc = {};
      for (const r of rows) bySrc[r.c] = r.src;
      const sales = [];
      for (const r of await rtFetchReport(ke, days[0], to, "sub1,hour_of_day")) {
        const id = String(r.sub1 != null ? r.sub1 : "").trim(), h = Number(r.hour_of_day != null ? r.hour_of_day : r.hour);
        if (bySrc[id] && h >= 0 && h <= 23 && (r.hour_of_day != null || r.hour != null)) sales.push({ src: bySrc[id], c: id, hour: h, cost: 0, ic: 0, venda: Number(r.convtype1) || 0, faturamento: Number(r.revenuetype1) || 0 });
      }
      if (sales.length) { for (const r of rows) { r.venda = 0; r.faturamento = 0; } rows.push(...sales); salesFrom = "redtrack"; }
    } catch { /* keep the sources' numbers */ }
  }
  if (mirror && rows.some((r) => r.src === "mgid")) {
    try {
      const mine = new Set(rows.filter((r) => r.src === "mgid").map((r) => r.c));
      const rtc = await rtCampaignDays(env, days[0], to, true);
      if (rtc && rtc.map) {
        const sold = {};
        for (const [k, x] of Object.entries(rtc.map)) { const id = k.split("|")[0]; if (mine.has(id)) sold[id] = (sold[id] || 0) + x.venda; }
        const ids = Object.keys(sold).sort((a, b) => sold[b] - sold[a]).slice(0, 15), sales = [];
        for (const id of ids) {
          for (const r of await rtMirrorReport(mirror, days[0], to, "hour_of_day", id)) {
            const h = parseInt(r.key, 10);
            if (h >= 0 && h <= 23) sales.push({ src: "mgid", c: id, hour: h, cost: 0, ic: 0, venda: Number(r.purchases) || 0, faturamento: Number(r.revenue) || 0 });
          }
        }
        if (sales.length) { for (const r of rows) if (r.src === "mgid") { r.venda = 0; r.faturamento = 0; } rows.push(...sales); }
      } else if (rtc && rtc.error) rtError = rtc.error;
    } catch { /* keep MGID's own numbers */ }
  }
  return { rtError, from, to, rows, salesFrom, failed: [...new Set(failed)], unread, sample, generatedAt: new Date().toISOString() };
}

async function computeVendasPorEstado(env, dateFrom, dateTo) {
  const rows = await rtFetchRegionReport(env, dateFrom, dateTo);
  const states = rows
    .map((r) => ({ region: r.region, vendas: r.convtype1 || 0, faturamento: round2(r.revenuetype1 || 0) }))
    .filter((s) => s.vendas > 0)
    .sort((a, b) => b.vendas - a.vendas);
  const totalVendas = states.reduce((a, s) => a + s.vendas, 0);
  const totalFaturamento = round2(states.reduce((a, s) => a + s.faturamento, 0));
  return { dateFrom, dateTo, states, totalVendas, totalFaturamento, generatedAt: new Date().toISOString() };
}

async function computeLivePainel(env) {
  const today = todayKeySaoPaulo();
  let rtByAccount = {};
  try {
    const rtRows = await rtFetchReport(env, today, today);
    for (const r of rtRows) {
      const key = redtrackAccountKey(r.source);
      if (!key) continue;
      rtByAccount[key] = { venda: r.convtype1 || 0, faturamento: round2(r.revenuetype1 || 0) };
    }
  } catch (e) {
    // RedTrack down: fall back to NB's own venda/faturamento below instead of failing the whole response.
  }

  const byCampaign = await rtByCampaignOwner(env, today, today);
  const accounts = {};
  const subAccountCosts = {};
  const failedAccounts = [];
  const tokenEntries = await getAllTokens(env, { visibleOnly: true });
  await Promise.all(
    tokenEntries.map(async ([key, token]) => {
      try {
        const [rows, subRows] = await Promise.all([
          nbFetchReport(token, "TODAY"),
          nbFetchReport(token, "TODAY", ["AD_ACCOUNT"]),
        ]);
        const r = rows[0];
        const doc = r
          ? nbRowToDoc(r)
          : { date: today, cost: 0, click: 0, cpc: 0, ic: 0, custoIc: null, venda: 0, faturamento: 0, cpa: null, roas: null, partial: true };
        const rt = rtByAccount[key] || (byCampaign && byCampaign(key, today));
        if (rt) {
          doc.venda = rt.venda;
          doc.faturamento = rt.faturamento;
          doc.cpa = rt.venda ? round2(doc.cost / rt.venda) : null;
          doc.roas = doc.cost ? round4(rt.faturamento / doc.cost) : null;
          doc.vendaSource = "redtrack";
        }
        accounts[key] = doc;
        for (const sr of subRows) {
          subAccountCosts[sr.adAccountId] = { name: sr.adAccount || sr.adAccountId, cost: round2(sr.costDecimal / 100) };
        }
      } catch (e) {
        failedAccounts.push(key);
      }
    })
  );

  return { date: today, accounts, subAccountCosts, failedAccounts, generatedAt: new Date().toISOString() };
}

async function computeLiveCampanhas(env) {
  const failedAccounts = [];
  const tokenEntries = await getAllTokens(env, { visibleOnly: true });
  const custom = await loadCustomAccounts(env);
  let blankNames = {};
  try { blankNames = JSON.parse((await env.COSTS_KV.get("adacc_names")) || "{}"); } catch {}
  const perAccount = await Promise.all(
    tokenEntries.map(async ([key, token]) => {
      const attempt = async () => {
        const manual = custom[key] && custom[key].manualAccounts;
        const extra = ["IMPRESSION"];
        const [adAccounts, campaignRows, adsetRows, adRows] = await Promise.all([
          manual && manual.length
            ? Object.fromEntries(manual.map((a) => [a.id, a.name]))
            : nbLiveAdAccounts(env, key, token, custom),
          nbFetchReport(token, "TODAY", ["CAMPAIGN"], extra).catch(() => []),
          nbFetchReport(token, "TODAY", ["AD_SET"], extra).catch(() => []),
          nbFetchReport(token, "TODAY", ["AD"], extra).catch(() => []),
        ]);
        // real names that /nb/ad-accounts found for accounts added by hand without a name
        for (const id of Object.keys(adAccounts)) { if ((!adAccounts[id] || adAccounts[id] === id) && blankNames[id]) adAccounts[id] = blankNames[id]; }
        const campaignMetrics = {};
        for (const r of campaignRows) campaignMetrics[r.campaignId] = nbRowToDoc(r);
        const adsetMetrics = {};
        for (const r of adsetRows) adsetMetrics[r.adSetId] = nbRowToDoc(r);
        const adMetrics = {};
        for (const r of adRows) adMetrics[r.adId] = nbRowToDoc(r);
        const perAdAccount = await Promise.all(
          Object.entries(adAccounts).map(([adAccountId, adAccountName]) =>
            nbBuildCampaignsForAccount(token, key, adAccountId, adAccountName, campaignMetrics, adsetMetrics, adMetrics)
          )
        );
        return perAdAccount.flat();
      };
      try {
        return await attempt();
      } catch (e) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          return await attempt();
        } catch (e2) {
          failedAccounts.push(key);
          return [];
        }
      }
    })
  );
  // NewsBreak sometimes does not answer for a minute or two. An account that failed keeps its last good campaigns (marked stale) for up to
  // 20 minutes, so a page opened during the hiccup still shows the accounts instead of an empty list. Stale rows never trigger rules.
  const campaigns = perAccount.flat();
  const accountTs = {};
  const now = Date.now();
  for (const [key] of tokenEntries) if (!failedAccounts.includes(key)) accountTs[key] = now;
  if (failedAccounts.length) {
    try {
      const last = JSON.parse((await env.COSTS_KV.get("live_last_good")) || "null");
      if (last && Array.isArray(last.campaigns)) {
        for (const key of failedAccounts) {
          const ts = (last.accountTs && last.accountTs[key]) || last.ts || 0;
          if (now - ts > 20 * 60 * 1000) continue;
          accountTs[key] = ts;
          for (const c of last.campaigns) if (c.accountKey === key) campaigns.push({ ...c, stale: true });
        }
      }
    } catch { /* no fallback available */ }
  }
  return { campaigns, failedAccounts, accountTs, generatedAt: new Date().toISOString() };
}

// ---- NewsBreak campaign-creation proxy (keeps real tokens server-side) ----

async function loadCustomAccounts(env) {
  const raw = await env.COSTS_KV.get("custom_accounts");
  return raw ? JSON.parse(raw) : {};
}
async function saveCustomAccounts(env, accounts) {
  await env.COSTS_KV.put("custom_accounts", JSON.stringify(accounts));
  // the ad-account lists are cached (see /nb/ad-accounts); any change to the accounts makes them stale
  for (const k of Object.keys(accounts || {})) await env.COSTS_KV.delete("adacc:" + k);
}

async function tokenForAccountKey(env, accountKey) {
  const envVar = NB_TOKEN_ENV[accountKey];
  if (envVar && env[envVar]) return env[envVar];
  const custom = await loadCustomAccounts(env);
  if (custom[accountKey] && custom[accountKey].token) return custom[accountKey].token;
  throw new Error(`no token configured for ${accountKey}`);
}

async function nbApi(token, path, options = {}) {
  const isForm = options.body instanceof FormData;
  const resp = await fetch(`${NB_BASE}/${path}`, {
    ...options,
    headers: {
      "Access-Token": token,
      ...(isForm ? {} : { "Content-Type": "application/json" }),
      ...(options.headers || {}),
    },
  });
  let data;
  try {
    data = await resp.json();
  } catch {
    throw new Error(`nb ${path} -> ${resp.status} (non-JSON response)`);
  }
  if (data.code !== 0) {
    const listMsg = Array.isArray(data.errList) ? data.errList.map((e) => e.msg).join("; ") : null;
    const err = new Error(data.errMsg || listMsg || `nb ${path} -> code ${data.code}`);
    err.nbRaw = data;
    throw err;
  }
  return data.data;
}

async function nbGetAdminOrgs(token) {
  const data = await nbApi(token, "org/admin-orgs", { method: "GET" });
  return data.list || [];
}

// Fallback org id for tokens whose user isn't ORG_ADMIN (org/admin-orgs
// returns an empty list for them even though they can list ad accounts
// within their own org). Discovered from an existing campaign's orgId.
const NB_ORG_ID_FALLBACK = { alan: "2018483047221407745", troya: "2018483047221407745" };

async function nbGetAdAccountsForToken(token, accountKey, orgIdOverride) {
  let orgs = await nbGetAdminOrgs(token);
  if (!orgs.length && orgIdOverride) {
    orgs = [{ id: orgIdOverride }];
  } else if (!orgs.length && NB_ORG_ID_FALLBACK[accountKey]) {
    orgs = [{ id: NB_ORG_ID_FALLBACK[accountKey] }];
  }
  if (!orgs.length) return [];
  const qs = orgs.map((o) => `orgIds=${encodeURIComponent(o.id)}`).join("&");
  const data = await nbApi(token, `ad-account/getGroupsByOrgIds?${qs}`, { method: "GET" });
  const accounts = [];
  for (const org of data.list || []) {
    for (const acc of org.adAccounts || []) {
      accounts.push({ id: acc.id, name: acc.name });
    }
  }
  return accounts;
}

async function nbGetAdSetList(token, adAccountId, pageSize) {
  const qs = new URLSearchParams({ adAccountId, pageNo: "1", pageSize: String(pageSize || 20) });
  const data = await nbApi(token, `ad-set/getList?${qs}`, { method: "GET" });
  return data.list || [];
}

async function nbFindTrackingId(token, adAccountId) {
  const adSets = await nbGetAdSetList(token, adAccountId, 50);
  const withTracking = adSets.filter((a) => a.trackingId);
  if (!withTracking.length) return null;
  withTracking.sort((a, b) => Number(b.createTime || 0) - Number(a.createTime || 0));
  return withTracking[0].trackingId;
}

async function nbCreateCampaign(token, { adAccountId, name, objective, status }) {
  const body = { adAccountId, name, objective };
  if (status) body.status = status;
  return nbApi(token, "campaign/create", { method: "POST", body: JSON.stringify(body) });
}

async function nbCreateAdSet(token, fields) {
  return nbApi(token, "ad-set/create", { method: "POST", body: JSON.stringify(fields) });
}

// ---- Ad Manager web session (only for ad accounts that require a "Product URL") ----
// NewsBreak's public API cannot send the Product URL, but the Ad Manager's own endpoint can. It does not take the API token: it takes the
// web login (a JWT in the cookie "nb_nova_t", valid 7 days). The user pastes it once in Integrações; it is kept per account key, never shown or logged.
const NOVA = "https://nova.newsbreak.com/api/v1";
function jwtExpMs(t) {
  try { const p = JSON.parse(atob(String(t).split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); return p.exp ? p.exp * 1000 : null; } catch { return null; }
}
async function novaSessions(env) { try { return JSON.parse((await env.COSTS_KV.get("nova_sessions")) || "{}"); } catch { return {}; } }
async function novaFetch(token, path, init) {
  const resp = await fetch(NOVA + path, { ...(init || {}), headers: { Accept: "application/json", Authorization: "Bearer " + token, ...((init && init.headers) || {}) } });
  let j = {}; try { j = await resp.json(); } catch {}
  if (!resp.ok || j.code !== 0) { const e = new Error(j.errMsg || ("nova " + resp.status)); e.novaCode = j.code; throw e; }
  return j.data;
}
// Creates an image/GIF ad through the Ad Manager endpoint, with the Product URL. fields = the same body the public API would get.
async function novaCreateAd(env, accountKey, adAccountId, fields, extra) {
  const sessions = await novaSessions(env), ss = sessions[accountKey];
  const needMsg = "Esta conta exige URL de produto. Cole a sessão do Ad Manager em Integrações > NewsBreak (vale 7 dias) e tente de novo.";
  if (!ss || !ss.token) throw new Error(needMsg);
  if (ss.exp && ss.exp < Date.now()) throw new Error("A sessão do Ad Manager desta conta venceu. Cole uma nova em Integrações > NewsBreak e tente de novo.");
  const cr = fields.creative || {};
  if (!["IMAGE", "GIF"].includes(cr.type)) throw new Error("Esta conta exige URL de produto, e por enquanto isso só funciona com imagem ou GIF (não vídeo).");
  if (!extra.assetMediaId) throw new Error("Faltou o código da mídia enviada; envie o criativo de novo.");
  let m = {};
  try { m = await novaFetch(ss.token, "/admin/" + adAccountId + "/media/" + extra.assetMediaId); } catch { /* size comes from the library; fall back below */ }
  const body = {
    name: fields.name, type: cr.type, productUrl: extra.productUrl, imageType: cr.type, adSetId: fields.adSetId,
    nativeCreative: { width: m.width || 400, height: m.height || 712, assetMediaId: String(extra.assetMediaId), brandName: cr.brandName, clickThroughUrl: cr.clickThroughUrl, headline: cr.headline, description: cr.description, callToAction: cr.callToAction, assetUrl: cr.assetUrl, type: cr.type, ...(cr.logoUrl ? { logoUrl: cr.logoUrl } : {}) },
  };
  const out = await novaFetch(ss.token, "/admin/ads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { id: out && out.id, via: "ad-manager" };
}

// One push when an Ad Manager session is about to expire (under 24 h) and another when it has expired; never repeated for the same session.
async function pushNovaExpiry(env) {
  const sessions = await novaSessions(env);
  let warned = {}; try { warned = JSON.parse((await env.COSTS_KV.get("nova_warned")) || "{}"); } catch {}
  const custom = await loadCustomAccounts(env), now = Date.now(), next = { ...warned }, lines = [];
  for (const [k, v] of Object.entries(sessions)) {
    if (!v.exp) continue;
    const left = v.exp - now, stage = left <= 0 ? "expired" : left < 24 * 3600 * 1000 ? "soon" : null, was = warned[k];
    if (!stage) { if (was && was.exp !== v.exp) delete next[k]; continue; }
    if (was && was.exp === v.exp && (was.stage === stage || was.stage === "expired")) continue;
    const label = (custom[k] && custom[k].label) || k;
    lines.push(stage === "expired" ? label + ": a sessão do Ad Manager venceu. Cole uma nova em Integrações." : label + ": a sessão do Ad Manager vence em " + Math.max(1, Math.round(left / 3600000)) + " h. Cole uma nova em Integrações.");
    next[k] = { exp: v.exp, stage };
  }
  if (!lines.length) return { sent: 0 };
  const r = await sendPush(env, "Sessão do Ad Manager", lines.join("\n"), "session");
  if (r.ok) await env.COSTS_KV.put("nova_warned", JSON.stringify(next));
  return { sent: r.ok ? lines.length : 0 };
}

// NewsBreak link lock (same rule as the front): never save or publish a link with a cut or missing tracking parameter.
function nbLinkPairs(url){
  return String(url || '').trim().split('#')[0].split('?').slice(1).join('?').split('&').filter(Boolean).map(p => { const i = p.indexOf('='); return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)]; });
}
function nbLinkNeed(extra){
  const base = ['sub1=__CAMPAIGN_ID__', 'sub2=__CAMPAIGN_NAME__', 'sub3=__FLIGHT_ID__', 'sub4=__FLIGHT_NAME__', 'sub5=__CREATIVE_ID__', 'sub6=__CREATIVE_NAME__', 'sub7=__OS__', 'sub8=__IS_LAT__', 'ref_id=__CALLBACK_PARAM__'];
  return (extra || []).filter(x => base.indexOf(x) === -1).concat(base);
}
function nbLinkCheck(url, extra){
  const u = String(url || '').trim();
  if (!/^https?:\/\/[^\s\/?#]+\.[^\s\/?#]+/i.test(u)) return 'o link precisa começar com https:// e ter o domínio';
  if (/\s/.test(u)) return 'o link tem espaço ou quebra de linha no meio';
  const pairs = nbLinkPairs(u);
  for (const [k, v] of pairs) if (v.replace(/__[A-Z]+(?:_[A-Z]+)*__/g, '').indexOf('__') !== -1) return 'o parâmetro "' + k + '" está cortado: "' + v + '"';
  const missing = [];
  for (const item of nbLinkNeed(extra)) {
    const k = item.slice(0, item.indexOf('=')), got = pairs.filter(p => p[0] === k);
    if (!got.length) missing.push(item);
    else if (got.some(p => k + '=' + p[1] !== item)) return '"' + k + '" está errado: o certo é "' + item + '"';
  }
  if (missing.length === 1) return 'falta "' + missing[0] + '"';
  if (missing.length) return 'faltam ' + missing.length + ' parâmetros: ' + missing.map(x => x.split('=')[0]).join(', ');
  for (const [k, v] of pairs) {
    if (k === 'cmpid' && !/^[0-9a-f]{24}$/i.test(v)) return 'o "cmpid" está incompleto';
    if (k === 'hpid' && !/^[0-9a-f]{32}$/i.test(v)) return 'o "hpid" está incompleto';
  }
  return '';
}
function nbLinkProblem(url){ return nbLinkCheck(url); }

async function nbCreateAd(token, fields) {
  return nbApi(token, "ad/create", { method: "POST", body: JSON.stringify(fields) });
}

async function nbSetCampaignStatus(token, campaignId, status) {
  return nbApi(token, `campaign/updateStatus/${campaignId}`, { method: "PUT", body: JSON.stringify({ status }) });
}
async function nbSetAdSetStatus(token, adSetId, status) {
  return nbApi(token, `ad-set/updateStatus/${adSetId}`, { method: "PUT", body: JSON.stringify({ status }) });
}
async function nbSetAdStatus(token, adId, status) {
  return nbApi(token, `ad/updateStatus/${adId}`, { method: "PUT", body: JSON.stringify({ status }) });
}
async function nbSetAdSetBudget(token, adSetId, budgetCents, budgetType) {
  const body = { budget: budgetCents };
  if (budgetType) body.budgetType = budgetType;
  return nbApi(token, `ad-set/update/${adSetId}`, { method: "PUT", body: JSON.stringify(body) });
}

function concatUint8(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

// Strips EXIF/IPTC/comment metadata from a JPEG by dropping APP1 (EXIF/XMP),
// APP13 (Photoshop IPTC) and COM segments. Pure marker-level surgery — the
// entropy-coded image data after SOS is copied verbatim, so pixels never
// get re-encoded.
function stripJpegMetadata(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
  const chunks = [buf.subarray(0, 2)];
  let i = 2;
  const standalone = (m) => m === 0x01 || (m >= 0xd0 && m <= 0xd7);
  const dropMarkers = new Set([0xe1, 0xed, 0xfe]); // APP1 (EXIF/XMP), APP13 (Photoshop/IPTC), COM
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; } // fill byte before real marker
    if (marker === 0xd9) { chunks.push(buf.subarray(i, i + 2)); return concatUint8(chunks); }
    if (standalone(marker)) { chunks.push(buf.subarray(i, i + 2)); i += 2; continue; }
    if (i + 3 >= buf.length) break;
    const len = (buf[i + 2] << 8) | buf[i + 3];
    const segEnd = i + 2 + len;
    if (segEnd > buf.length) break;
    if (marker === 0xda) { // start of scan — header plus everything after is image data, copy as-is
      chunks.push(buf.subarray(i, segEnd));
      chunks.push(buf.subarray(segEnd));
      return concatUint8(chunks);
    }
    if (!dropMarkers.has(marker)) chunks.push(buf.subarray(i, segEnd));
    i = segEnd;
  }
  return buf; // unexpected structure — return original rather than risk a corrupt file
}

// Strips text/metadata chunks (tEXt, zTXt, iTXt, eXIf, tIME) from a PNG.
// Critical chunks (IHDR/PLTE/IDAT/IEND) and color-affecting ancillary ones
// (gAMA/iCCP/sRGB/etc.) are left untouched.
function stripPngMetadata(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 8 || !sig.every((b, idx) => buf[idx] === b)) return buf;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const td = (o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  const chunks = [buf.subarray(0, 8)];
  let i = 8;
  const drop = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);
  while (i + 8 <= buf.length) {
    const len = dv.getUint32(i);
    const type = td(i + 4);
    const chunkEnd = i + 12 + len;
    if (chunkEnd > buf.length) break;
    if (!drop.has(type)) chunks.push(buf.subarray(i, chunkEnd));
    i = chunkEnd;
    if (type === "IEND") break;
  }
  return concatUint8(chunks);
}

// Strips EXIF/XMP RIFF chunks from a WebP, rewriting the outer RIFF size.
function stripWebpMetadata(buf) {
  if (buf.length < 12) return buf;
  const td = (o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (td(0) !== "RIFF" || td(8) !== "WEBP") return buf;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const chunks = [];
  let i = 12;
  const drop = new Set(["EXIF", "XMP "]);
  while (i + 8 <= buf.length) {
    const fourcc = td(i);
    const size = dv.getUint32(i + 4, true);
    const padded = size + (size % 2);
    const chunkEnd = i + 8 + padded;
    if (chunkEnd > buf.length) break;
    if (!drop.has(fourcc)) chunks.push(buf.subarray(i, chunkEnd));
    i = chunkEnd;
  }
  const body = concatUint8(chunks);
  const out = new Uint8Array(12 + body.length);
  out.set(buf.subarray(0, 4), 0);
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  out.set(buf.subarray(8, 12), 8);
  out.set(body, 12);
  return out;
}

function gifSkipSubBlocks(buf, i) {
  while (i < buf.length) {
    const size = buf[i];
    i += 1;
    if (size === 0) return i; // terminator block
    i += size;
  }
  return i;
}

// Strips Comment Extensions and the XMP-in-GIF Application Extension
// ("XMP DataXMP") from a GIF. Frame data, the NETSCAPE2.0 loop extension
// and everything else that affects rendering is copied through untouched —
// we only ever drop whole extension blocks we've fully identified as pure
// metadata, never image data sub-blocks.
function stripGifMetadata(buf) {
  if (buf.length < 13 || buf[0] !== 0x47 || buf[1] !== 0x49 || buf[2] !== 0x46) return buf; // "GIF"
  const chunks = [buf.subarray(0, 13)];
  let i = 13;
  const packed = buf[10];
  if (packed & 0x80) {
    const gctSize = 3 * Math.pow(2, (packed & 0x07) + 1);
    chunks.push(buf.subarray(i, i + gctSize));
    i += gctSize;
  }
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x3b) { chunks.push(buf.subarray(i, i + 1)); return concatUint8(chunks); } // trailer
    if (b === 0x21) { // extension introducer
      const label = buf[i + 1];
      if (label === 0xfe) { // comment extension — drop
        i = gifSkipSubBlocks(buf, i + 2);
        continue;
      }
      if (label === 0xf9) { // graphic control extension — fixed size, keep
        const size = buf[i + 2];
        const end = i + 3 + size + 1;
        chunks.push(buf.subarray(i, end));
        i = end;
        continue;
      }
      if (label === 0x01) { // plain text extension — keep
        const size = buf[i + 2];
        const end = gifSkipSubBlocks(buf, i + 3 + size);
        chunks.push(buf.subarray(i, end));
        i = end;
        continue;
      }
      if (label === 0xff) { // application extension — drop only the XMP metadata block
        const size = buf[i + 2];
        const idStart = i + 3;
        const end = gifSkipSubBlocks(buf, idStart + size);
        let appId = "";
        for (let k = 0; k < size; k++) appId += String.fromCharCode(buf[idStart + k]);
        if (appId !== "XMP DataXMP") chunks.push(buf.subarray(i, end));
        i = end;
        continue;
      }
      return buf; // unknown extension label — bail, don't risk corruption
    }
    if (b === 0x2c) { // image descriptor — always keep, frame data
      const segStart = i;
      const imgPacked = buf[i + 9];
      let j = i + 10;
      if (imgPacked & 0x80) j += 3 * Math.pow(2, (imgPacked & 0x07) + 1);
      j += 1; // LZW minimum code size
      j = gifSkipSubBlocks(buf, j);
      chunks.push(buf.subarray(segStart, j));
      i = j;
      continue;
    }
    return buf; // unexpected byte — bail, don't risk corruption
  }
  return buf; // no trailer found — fallback to original
}

// Strips any metadata we know how to parse safely for the given content
// type. Falls back to the original bytes untouched (video, GIF, or any
// parse failure) rather than risk sending NewsBreak a corrupt asset.
function stripMetadataBytes(bytes, contentType) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    if (contentType === "image/jpeg" || contentType === "image/jpg") return stripJpegMetadata(buf);
    if (contentType === "image/png") return stripPngMetadata(buf);
    if (contentType === "image/webp") return stripWebpMetadata(buf);
    if (contentType === "image/gif") return stripGifMetadata(buf);
  } catch (e) {
    return buf;
  }
  return buf;
}

async function nbUploadAsset(token, { adAccountId, bytes, filename, contentType, mediaName }) {
  // NewsBreak sometimes answers with a gateway error (502 / non-JSON) for a perfectly good upload:
  // retry those transport failures (not real NB errors) a couple of times, rebuilding the form each time.
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const form = new FormData();
    form.append("asset", new Blob([bytes], { type: contentType }), filename);
    form.append("adAccountId", adAccountId);
    if (mediaName) {
      form.append("saveToMediaLibrary", "true");
      form.append("mediaName", mediaName);
    }
    try {
      return await nbApi(token, "ad/uploadAssets", { method: "POST", body: form });
    } catch (e) {
      // NewsBreak rejects re-uploading identical content to the same ad account,
      // but still hands back the existing asset's url/id in the error payload —
      // reuse it instead of failing, since the user legitimately reuses creatives.
      const existing = e.nbRaw && e.nbRaw.data;
      if (existing && existing.assetUrl) return existing;
      if (e.nbRaw) throw e; // a real NB answer: don't retry
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function triggerSync(env) {
  const cooldownKey = "lastSyncTrigger";
  const last = await env.COSTS_KV.get(cooldownKey);
  const now = Date.now();
  if (last && now - Number(last) < 90 * 1000) {
    return { ok: false, error: "cooldown", retryInMs: 90 * 1000 - (now - Number(last)) };
  }
  const resp = await fetch(
    "https://api.github.com/repos/leosantan4/newsbreak/actions/workflows/sync.yml/dispatches",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "newbreak-costs-api-worker",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    }
  );
  if (resp.status !== 204) {
    const text = await resp.text();
    return { ok: false, error: "github_dispatch_failed", status: resp.status, detail: text };
  }
  await env.COSTS_KV.put(cooldownKey, String(now));
  return { ok: true };
}

// ---- Push alerts for rejected ads (Pushcut). Inert until someone is added in Notificações. ----
function pushReason(txt) {
  const raw = String(txt || "").trim();
  const t = raw.toLowerCase();
  if (!raw) return "motivo não informado";
  if (/celebrit/.test(t)) return "uso de celebridade";
  if (/sexual|adult|nudity|nude/.test(t)) return "conteúdo sexual/adulto";
  if (/before.{0,12}after/.test(t)) return "antes e depois";
  if (/miracle|cure|medical|health claim|weight loss/.test(t)) return "alegação de saúde";
  if (/misleading|deceptive|clickbait|sensational/.test(t)) return "enganoso/sensacionalista";
  if (/landing page|website|destination/.test(t)) return "página de destino";
  if (/trademark|copyright/.test(t)) return "marca/direitos autorais";
  const clean = raw.replace(/^violation of advertising policy\s*[-–:]\s*/i, "").split(/(?<=[.!?])\s/)[0];
  return clean.length > 80 ? clean.slice(0, 77) + "…" : clean;
}

// campaign ON + ad set ON + ad ON + REJECTED (same rule as the Rejeições tab)
function rejectedActiveAds(data) {
  const out = [];
  for (const c of (data && data.campaigns) || []) {
    if (c.status !== "ON") continue;
    for (const s of c.adSets || []) {
      if (s.status !== "ON") continue;
      for (const ad of s.ads || []) {
        if (ad.auditStatus === "REJECTED" && ad.status === "ON") {
          out.push({ id: ad.id, name: ad.name, acc: c.accountKey, account: c.adAccountName || c.accountKey, reason: pushReason(ad.statusTxt) });
        }
      }
    }
  }
  return out;
}

// ---- Push recipients: only people added in Notificações (each pastes their own Pushcut URL). The old server default is no longer used. ----
const PUSH_TYPES = ["rejections", "rules", "balance", "sales", "session"];
// A different Pushcut sound for each type, so the phone says what happened. "" = leave whatever is set inside the Pushcut app.
const PUSH_SOUND_DEFAULT = { sales: "jobDone", rejections: "problem", rules: "question", balance: "loud", session: "subtle" };
const PUSH_SOUND_OPTIONS = ["", "system", "jobDone", "problem", "question", "loud", "lasers", "subtle", "vibrateOnly"];
function soundsOf(saved) {
  const out = {};
  // besides the ready-made ones, a sound imported in the Pushcut app is called by its name
  const okName = (v) => typeof v === "string" && (PUSH_SOUND_OPTIONS.includes(v) || (v.trim().length > 0 && v.length <= 60));
  for (const t of PUSH_TYPES) out[t] = saved && okName(saved[t]) ? saved[t] : PUSH_SOUND_DEFAULT[t];
  return out;
}
async function loadRecipients(env) {
  const raw = await env.COSTS_KV.get("push_recipients");
  if (!raw) return [];
  try { return JSON.parse(raw); } catch { return []; }
}
function validPushUrl(u) {
  try { const x = new URL(String(u)); return x.protocol === "https:" && x.hostname === "api.pushcut.io" && x.pathname.length > 8; } catch { return false; }
}
function maskPushUrl(u) {
  try {
    const x = new URL(u);
    const seg = x.pathname.split("/").filter(Boolean);
    if (seg.length) seg[0] = "••••••";
    return x.origin + "/" + seg.join("/");
  } catch { return "••••••"; }
}
function recipientWants(r, type) {
  if (r.enabled === false) return false;
  const t = r.types || {};
  return type === "test" ? true : t[type] !== false;
}
async function pushTargets(env, type, onlyId) {
  const out = [];
  for (const r of await loadRecipients(env)) {
    if (onlyId) { if (r.id === onlyId) out.push({ id: r.id, url: r.url, sounds: soundsOf(r.sounds) }); }
    else if (recipientWants(r, type)) out.push({ id: r.id, url: r.url, sounds: soundsOf(r.sounds) });
  }
  return out;
}

async function sendPush(env, title, text, type, onlyId, soundType, play) {
  const targets = await pushTargets(env, type || "test", onlyId);
  if (!targets.length) return { ok: false, error: "not_configured" };
  const results = await Promise.all(targets.map(async (t) => {
    try {
      const resp = await fetch(t.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, text, sound: (typeof play === "string" ? play : t.sounds[soundType || type]) || undefined }) });
      return { id: t.id, ok: resp.ok, status: resp.status };
    } catch (e) { return { id: t.id, ok: false, error: "network" }; }
  }));
  const okCount = results.filter((r) => r.ok).length;
  const result = { ok: okCount > 0, sent: okCount, failed: results.length - okCount, status: (results.find((r) => !r.ok) || results[0]).status };
  await env.COSTS_KV.put("push_last", JSON.stringify({ at: Date.now(), title, ...result }));
  if (!result.ok) await logErrorOnce(env, "push:" + (type || "test"), { src: "sistema", type: "erro", label: "Notificação não enviada", detail: type || "", err: "o Pushcut recusou ou não respondeu (status " + result.status + ")" });
  return result;
}

// A rejected ad notifies three times: right away, 10 minutes later and 30 minutes after the first alert. Then it stays quiet while it stays rejected;
// if it leaves the list (paused, fixed, ignored) and is rejected again, the cycle starts over.
const REJ_ALERT_AT_MIN = [0, 10, 30];
async function pushRejectedAlerts(env, data) {
  if (!(await pushTargets(env, "rejections")).length) return;
  const now = Date.now();
  const raw = await env.COSTS_KV.get("push_state");
  const state = raw ? JSON.parse(raw) : {};
  let ignored = {};
  try { ignored = JSON.parse((await env.COSTS_KV.get("rej_ignored")) || "{}"); } catch {}
  const active = rejectedActiveAds(data).filter((a) => !ignored[a.id]); // ads the user chose to ignore never notify
  const failed = new Set((data && data.failedAccounts) || []);
  const next = {};
  for (const [id, st] of Object.entries(state)) { if (st && st.acc && failed.has(st.acc)) next[id] = st; } // account unreadable now: keep what we knew
  const fresh = [];
  const reminders = [];
  for (const ad of active) {
    const prev = state[ad.id];
    if (!prev) { fresh.push(ad); next[ad.id] = { first: now, last: now, n: 1, acc: ad.acc }; continue; }
    const elapsedMin = (now - prev.first) / 60000;
    // alerts already sent: older entries had no counter, so infer it from their age instead of repeating anything
    let n = Number(prev.n) || (elapsedMin >= REJ_ALERT_AT_MIN[2] ? 3 : elapsedMin >= REJ_ALERT_AT_MIN[1] ? 2 : 1);
    if (n < REJ_ALERT_AT_MIN.length && elapsedMin >= REJ_ALERT_AT_MIN[n]) { reminders.push(ad); n++; next[ad.id] = { first: prev.first, last: now, n, acc: ad.acc }; }
    else next[ad.id] = { ...prev, n, acc: ad.acc };
  }
  const line = (a) => a.account + " · " + a.name + " — " + a.reason;
  let sentOk = true;
  if (fresh.length) {
    const r = await sendPush(env, (fresh.length > 1 ? "Anúncios recusados (" + fresh.length + ")" : "Anúncio recusado"), fresh.slice(0, 6).map(line).join("\n"), "rejections");
    sentOk = sentOk && r.ok;
    if (!r.ok) fresh.forEach((a) => { delete next[a.id]; }); // try again next minute
  }
  if (reminders.length) {
    const r = await sendPush(env, "Ainda recusado" + (reminders.length > 1 ? "s (" + reminders.length + ")" : ""), reminders.slice(0, 6).map(line).join("\n"), "rejections");
    if (!r.ok) reminders.forEach((a) => { next[a.id] = state[a.id]; }); // try again next minute
  }
  await env.COSTS_KV.put("push_state", JSON.stringify(next)); // ads that left the list are forgotten, so a new rejection alerts again
}

// ---------------------------------------------------------------------------------------------
// Rules engine: evaluates every AD SET (never the campaign) on lifetime (last 30 days) metrics and acts.
// Metrics: cost ($), ic (initiate_checkout count), sales (complete_payment count), cpic (cost / ic).
// ---------------------------------------------------------------------------------------------
const RULE_METRICS = ["cost", "ic", "sales", "cpic", "cpc", "cpm", "ctr", "clicks", "impressions", "cpa", "roas", "revenue"];
const RULE_OPS = [">", ">=", "<", "<=", "="];
const RULE_ACTIONS = ["pause_adset", "set_budget", "notify"];
const DEFAULT_RULES = [
  { id: "r1", name: "Gasto > $50 sem checkout", enabled: true, scope: {}, margin: 5, action: { type: "pause_adset" },
    conditions: [{ metric: "cost", op: ">", value: 50 }, { metric: "ic", op: "<", value: 1 }] },
  { id: "r2", name: "Gasto ≥ $100, IC ≤ 1, sem venda", enabled: true, scope: {}, margin: 5, action: { type: "pause_adset" },
    conditions: [{ metric: "cost", op: ">=", value: 100 }, { metric: "ic", op: "<=", value: 1 }, { metric: "sales", op: "=", value: 0 }] },
  { id: "r3", name: "Gasto ≥ $150 sem venda", enabled: true, scope: {}, margin: 5, action: { type: "pause_adset" },
    conditions: [{ metric: "cost", op: ">=", value: 150 }, { metric: "sales", op: "=", value: 0 }] },
  { id: "r5", name: "Gasto ≥ $350, 1 venda, custo/IC ≥ $75", enabled: true, scope: {}, margin: 0, action: { type: "pause_adset" },
    conditions: [{ metric: "cost", op: ">=", value: 350 }, { metric: "sales", op: "=", value: 1 }, { metric: "cpic", op: ">=", value: 75 }] },
  { id: "r4", name: "Escalar: gasto ≥ $10 com checkout e venda → orçamento $1000", enabled: true, scope: {}, margin: 0, action: { type: "set_budget", budget: 1000 },
    conditions: [{ metric: "cost", op: ">=", value: 10 }, { metric: "ic", op: ">=", value: 1 }, { metric: "sales", op: ">=", value: 1 }] },
];

async function loadRules(env) {
  const raw = await env.COSTS_KV.get("rules");
  if (raw) { try { return JSON.parse(raw); } catch {} }
  await env.COSTS_KV.put("rules", JSON.stringify(DEFAULT_RULES));
  return DEFAULT_RULES.map((r) => ({ ...r }));
}
async function saveRules(env, rules) { await env.COSTS_KV.put("rules", JSON.stringify(rules)); }

function cleanRule(b, existingId) {
  const name = String((b && b.name) || "").trim().slice(0, 120);
  if (!name) return { error: "name_required" };
  const conditions = Array.isArray(b.conditions) ? b.conditions : [];
  if (!conditions.length || conditions.length > 8) return { error: "conditions_invalid" };
  const cleanConds = [];
  for (const c of conditions) {
    if (!c || RULE_METRICS.indexOf(c.metric) === -1 || RULE_OPS.indexOf(c.op) === -1 || !isFinite(Number(c.value))) return { error: "condition_invalid" };
    cleanConds.push({ metric: c.metric, op: c.op, value: Number(c.value), join: c.join === "or" ? "or" : "and" });
  }
  const a = b.action || {};
  if (RULE_ACTIONS.indexOf(a.type) === -1) return { error: "action_invalid" };
  const action = { type: a.type };
  if (a.type === "set_budget") {
    const bud = Number(a.budget);
    if (!isFinite(bud) || bud < 1 || bud > 100000) return { error: "budget_invalid" };
    action.budget = bud;
  }
  const s = b.scope || {};
  const scope = {};
  for (const k of ["accountKey", "adAccountId", "campaignId", "niche"]) if (s[k]) scope[k] = String(s[k]).slice(0, 80);
  for (const k of ["adAccountIds", "campaignIds", "niches"]) {
    if (Array.isArray(s[k]) && s[k].length) scope[k] = s[k].slice(0, 100).map((x) => String(x).slice(0, 120));
  }
  const margin = Math.max(0, Math.min(50, Number(b.margin) || 0));
  return { rule: { id: existingId || String(b.id || crypto.randomUUID()).slice(0, 60), name, enabled: b.enabled !== false, scope, margin, action, notify: b.notify !== false, conditions: cleanConds } };
}

function nicheOfName(name) {
  const m = String(name || "").split(" - ")[0].trim().toUpperCase();
  return m;
}

function ruleScopeOk(scope, ctx) {
  if (!scope) return true;
  if (scope.accountKey && scope.accountKey !== ctx.accountKey) return false;
  if (scope.adAccountId && scope.adAccountId !== ctx.adAccountId) return false;
  if (Array.isArray(scope.adAccountIds) && scope.adAccountIds.length && scope.adAccountIds.indexOf(ctx.adAccountId) === -1) return false;
  if (scope.campaignId && scope.campaignId !== ctx.campaignId) return false;
  if (scope.niche && String(scope.niche).toUpperCase() !== nicheOfName(ctx.campaignName)) return false;
  if (Array.isArray(scope.campaignIds) && scope.campaignIds.length && scope.campaignIds.indexOf(ctx.campaignId) === -1) return false;
  if (Array.isArray(scope.niches) && scope.niches.length && scope.niches.map((n) => String(n).toUpperCase()).indexOf(nicheOfName(ctx.campaignName)) === -1) return false;
  return true;
}

function ruleMetric(m, mt) {
  if (m === "cost") return mt.cost;
  if (m === "ic") return mt.ic;
  if (m === "sales") return mt.venda;
  if (m === "cpic") return mt.ic > 0 ? mt.cost / mt.ic : null;
  if (m === "cpc") return mt.click > 0 ? mt.cost / mt.click : null;
  if (m === "cpm") return mt.impression > 0 ? (mt.cost / mt.impression) * 1000 : null;
  if (m === "ctr") return mt.impression > 0 ? (mt.click / mt.impression) * 100 : null;
  if (m === "clicks") return mt.click || 0;
  if (m === "impressions") return mt.impression || 0;
  if (m === "cpa") return mt.venda > 0 ? mt.cost / mt.venda : null;
  if (m === "roas") return mt.cost > 0 ? (mt.faturamento || 0) / mt.cost : null;
  if (m === "revenue") return mt.faturamento || 0;
  return null;
}

function condOk(c, mt, margin) {
  const v = ruleMetric(c.metric, mt);
  if (v == null) return false;
  let th = Number(c.value);
  if (c.metric === "cost" && (c.op === ">" || c.op === ">=")) th -= Number(margin) || 0; // act early: the NB numbers lag
  return c.op === ">" ? v > th : c.op === ">=" ? v >= th : c.op === "<" ? v < th : c.op === "<=" ? v <= th : Math.abs(v - th) < 0.005;
}

// Conditions are chained with E (and) / OU (or); AND binds tighter than OR: "A E B OU C" = (A and B) or C.
function ruleMatches(rule, mt) {
  const groups = [];
  rule.conditions.forEach((c, i) => {
    if (i === 0 || c.join === "or") groups.push([c]); else groups[groups.length - 1].push(c);
  });
  return groups.some((g) => g.every((c) => condOk(c, mt, rule.margin)));
}

// Lifetime (last 30 days) metrics per ad set, per account key.
// Past days come from the settlement (HOURLY) report, which lags and is EMPTY for ad sets created today; so today is never taken from it:
// lifetime = previous days (settlement) + today (REALTIME). Without this an ad set spending today looked like $0 and no rule ever fired.
async function fetchLifetimeAdsetMetrics(env, errs) {
  const out = {};
  const tokens = await getAllTokens(env, { visibleOnly: true });
  const today = todayKeySaoPaulo();
  await Promise.all(tokens.map(async ([key, token]) => {
    try {
      const [past, now] = await Promise.all([
        nbFetchReport(token, "LAST_30_DAYS", ["DATE", "AD_SET"], ["IMPRESSION"]),
        nbFetchReport(token, "TODAY", ["AD_SET"], ["IMPRESSION"]),
      ]);
      const map = {};
      const add = (r) => {
        const d = nbRowToDoc(r), m = map[r.adSetId] || (map[r.adSetId] = { cost: 0, click: 0, ic: 0, venda: 0, faturamento: 0, impression: 0 });
        m.cost = round2(m.cost + d.cost); m.click += d.click || 0; m.ic += d.ic || 0; m.venda += d.venda || 0; m.faturamento = round2(m.faturamento + d.faturamento); m.impression += d.impression || 0;
      };
      for (const r of past) if (rkDayOf(r.date) !== today) add(r);
      for (const r of now) add(r);
      out[key] = map;
    } catch (e) { /* account unreadable this minute: its ad sets are skipped */ if (errs) errs.push(key + ': ' + String((e && e.message) || e)); }
  }));
  return out;
}

// Decide what every rule would do right now. Pure: does not touch NewsBreak.
function planRules(data, life, rules, state) {
  const plan = [];
  let evaluated = 0;
  const active = rules.filter((r) => r.enabled);
  for (const c of (data && data.campaigns) || []) {
    if (c.stale || c.status !== "ON" || !life[c.accountKey]) continue;
    for (const s of c.adSets || []) {
      if (s.status !== "ON") continue;
      evaluated++;
      const mt = life[c.accountKey][s.id] || { cost: 0, ic: 0, venda: 0 };
      const ctx = { accountKey: c.accountKey, adAccountId: c.adAccountId, campaignId: c.id, campaignName: c.name };
      const hits = active.filter((r) => ruleScopeOk(r.scope, ctx) && ruleMatches(r, mt));
      const done = (r) => state[r.id + ":" + s.id];
      const base = { accountKey: c.accountKey, accountLabel: c.adAccountName || c.accountKey, campaignId: c.id, campaign: c.name, adsetId: s.id, adset: s.name,
        metrics: { cost: mt.cost, ic: mt.ic, sales: mt.venda }, budget: s.budget, budgetType: s.budgetType };
      // pause beats budget; notify rules are independent
      const pause = hits.find((r) => r.action.type === "pause_adset" && (!done(r) || mt.cost >= done(r).cost + 10));
      if (pause) plan.push({ ...base, rule: pause, kind: "pause_adset" });
      else {
        const budgetRule = hits.find((r) => r.action.type === "set_budget" && !done(r) && !(Number(s.budget) >= r.action.budget));
        if (budgetRule) plan.push({ ...base, rule: budgetRule, kind: "set_budget" });
      }
      for (const r of hits) if (r.action.type === "notify" && !done(r)) plan.push({ ...base, rule: r, kind: "notify" });
    }
  }
  return { plan, evaluated };
}

// Pausing an ad set by a rule goes down and up the tree: its ads are paused too, and the campaign is paused when no ad set is left running
// (1-1-1: everything stops; 1-2-1 / 1-3-1: the campaign keeps running while another ad set is still on).
async function cascadePause(token, data, campaignId, adsetId, pausedNow) {
  const c = ((data && data.campaigns) || []).find((x) => x.id === campaignId);
  if (!c) return "";
  const s = (c.adSets || []).find((x) => x.id === adsetId);
  let nAds = 0, campOff = false;
  const notes = [];
  for (const ad of (s && s.ads) || []) {
    if (ad.status !== "ON") continue;
    try { await nbSetAdStatus(token, ad.id, "OFF"); nAds++; ad.status = "OFF"; } catch (e) { notes.push("anúncio não pausou"); }
  }
  if (c.status === "ON" && !(c.adSets || []).some((x) => x.status === "ON" && !pausedNow.has(x.id))) {
    try { await nbSetCampaignStatus(token, c.id, "OFF"); campOff = true; c.status = "OFF"; } catch (e) { notes.push("campanha não pausou"); }
  }
  return " + " + nAds + " anúncio" + (nAds === 1 ? "" : "s") + (campOff ? " + campanha" : "") + (notes.length ? " (" + notes.join(", ") + ")" : "");
}

// Ad sets a pause rule already stopped before this existed (their ads / campaign were left running): tidy them once.
async function tidyRulePaused(env, data, rules, state, log) {
  const pauseIds = new Set(rules.filter((r) => r.action && r.action.type === "pause_adset").map((r) => r.id));
  const ruled = new Set();
  for (const k of Object.keys(state)) { const i = k.lastIndexOf(":"); if (i > 0 && pauseIds.has(k.slice(0, i))) ruled.add(k.slice(i + 1)); }
  let changed = 0;
  for (const c of (data && data.campaigns) || []) {
    if (c.stale) continue;
    const sets = c.adSets || [];
    const mine = sets.filter((x) => ruled.has(x.id) && x.status === "OFF" && !state["tidy:" + x.id]);
    const needCamp = c.status === "ON" && sets.length && sets.every((x) => x.status === "OFF") && sets.some((x) => ruled.has(x.id));
    if (!mine.length && !needCamp) continue;
    let token; try { token = await tokenForAccountKey(env, c.accountKey); } catch { continue; }
    for (const x of mine) {
      const pausedNow = new Set(sets.filter((y) => y.status === "OFF").map((y) => y.id));
      const d = await cascadePause(token, data, c.id, x.id, pausedNow);
      state["tidy:" + x.id] = { at: Date.now() };
      changed++;
      log.unshift({ at: Date.now(), ruleId: "tidy", ruleName: "Arrumação (regra que já tinha pausado)", accountKey: c.accountKey, account: c.adAccountName || c.accountKey, campaign: c.name, adset: x.name, adsetId: x.id, metrics: {}, action: "pause_adset", result: "ok", detail: "conjunto já pausado" + d });
    }
    if (needCamp && c.status === "ON") {
      try { await nbSetCampaignStatus(token, c.id, "OFF"); c.status = "OFF"; changed++; log.unshift({ at: Date.now(), ruleId: "tidy", ruleName: "Arrumação (regra que já tinha pausado)", accountKey: c.accountKey, account: c.adAccountName || c.accountKey, campaign: c.name, adset: "", adsetId: "", metrics: {}, action: "pause_adset", result: "ok", detail: "campanha pausada: nenhum conjunto ligado" }); } catch {}
    }
  }
  return changed;
}

async function runRulesEngine(env, data) {
  // no master switch any more: each rule has its own on/off (enabled); paused rules never act
  const rules = await loadRules(env);
  const life = await fetchLifetimeAdsetMetrics(env);
  const stateRaw = await env.COSTS_KV.get("rules_state");
  const state = stateRaw ? JSON.parse(stateRaw) : {};
  const { plan, evaluated } = planRules(data, life, rules, state);
  const logRaw = await env.COSTS_KV.get("rules_log");
  const log = logRaw ? JSON.parse(logRaw) : [];
  const lines = [];
  const logBatch = [];
  const pausedNow = new Set();
  for (const p of plan) {
    const entry = { at: Date.now(), ruleId: p.rule.id, ruleName: p.rule.name, accountKey: p.accountKey, account: p.accountLabel, campaign: p.campaign, adset: p.adset, adsetId: p.adsetId, metrics: p.metrics, action: p.kind, result: "ok", detail: "" };
    try {
      if (p.kind === "pause_adset") {
        const token = await tokenForAccountKey(env, p.accountKey);
        await nbSetAdSetStatus(token, p.adsetId, "OFF");
        pausedNow.add(p.adsetId);
        entry.detail = "conjunto pausado" + (await cascadePause(token, data, p.campaignId, p.adsetId, pausedNow));
      } else if (p.kind === "set_budget") {
        await nbSetAdSetBudget(await tokenForAccountKey(env, p.accountKey), p.adsetId, Math.round(p.rule.action.budget * 100), p.budgetType || "DAILY");
        entry.detail = "orçamento $" + (p.budget != null ? p.budget : "?") + " → $" + p.rule.action.budget;
      } else entry.detail = "aviso";
      state[p.rule.id + ":" + p.adsetId] = { at: Date.now(), cost: p.metrics.cost };
      const mm = "gasto $" + p.metrics.cost + ", IC " + p.metrics.ic + ", vendas " + p.metrics.sales;
      if (p.rule.notify !== false || p.kind === "notify") lines.push((p.kind === "pause_adset" ? "Pausado: " : p.kind === "set_budget" ? "Orçamento $" + p.rule.action.budget + ": " : "Aviso: ") + p.accountLabel + " · " + p.adset + " — " + mm + " (" + p.rule.name + ")");
    } catch (e) {
      entry.result = "erro";
      entry.detail = String((e && e.message) || e).slice(0, 200);
      lines.push("FALHOU (" + (p.kind === "pause_adset" ? "pausar" : p.kind === "set_budget" ? "mudar orçamento" : "avisar") + "): " + p.accountLabel + " · " + p.adset + " (" + p.rule.name + ")");
    }
    log.unshift(entry);
    logBatch.push({ src: "regra", type: "regras", label: entry.result === "erro" ? "Regra falhou" : (p.kind === "pause_adset" ? "Regra pausou o conjunto" : p.kind === "set_budget" ? "Regra mudou o orçamento" : "Regra avisou"), item: p.adset, account: p.accountLabel, detail: p.rule.name + " · gasto US$" + p.metrics.cost + ", checkouts " + p.metrics.ic + ", vendas " + p.metrics.sales + (entry.detail ? " · " + entry.detail : ""), ok: entry.result !== "erro", err: entry.result === "erro" ? entry.detail : "" });
  }
  let tidied = 0;
  const logLenBefore = log.length;
  try { tidied = await tidyRulePaused(env, data, rules, state, log); } catch (e) { /* tidy is best effort */ }
  for (const t of log.slice(0, Math.max(0, log.length - logLenBefore))) logBatch.push({ src: "regra", type: "regras", label: "Regra: arrumação do que já tinha pausado", item: t.adset || t.campaign, account: t.account, detail: t.detail });
  await logEvents(env, logBatch);
  if (tidied) { await env.COSTS_KV.put("rules_state", JSON.stringify(state)); await env.COSTS_KV.put("rules_log", JSON.stringify(log.slice(0, 200))); await env.COSTS_KV.delete("live_campanhas"); }
  if (plan.length) {
    await env.COSTS_KV.put("rules_state", JSON.stringify(state));
    await env.COSTS_KV.put("rules_log", JSON.stringify(log.slice(0, 200)));
    await env.COSTS_KV.delete("live_campanhas");
    if (lines.length) await sendPush(env, "Regras: " + lines.length + (lines.length === 1 ? " ação" : " ações"), lines.slice(0, 6).join("\n"), "rules");
  }
  return { ran: true, evaluated, actions: plan.length };
}

// ---------------------------------------------------------------------------------------------
// Taboola (Backstage API): OAuth client-credentials. Step 1 = connection only (token + accounts). `env` must be keyedEnv(env).
// ---------------------------------------------------------------------------------------------
const TABOOLA_BASE = "https://backstage.taboola.com/backstage";

// Several Taboola logins can be connected (KV "connections": { taboola: [{ id, name, clientId, clientSecret, accountId, createdAt }] }).
async function loadConnections(env) {
  const raw = await env.COSTS_KV.get("connections");
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}
async function saveConnections(env, all) {
  await env.COSTS_KV.put("connections", JSON.stringify(all));
  await env.COSTS_KV.delete("taboola_status");
  await env.COSTS_KV.delete("mgid_status");
}

async function taboolaToken(env, conn, force) {
  if (!conn || !conn.clientId || !conn.clientSecret) throw new Error("taboola_not_configured");
  const kvKey = `taboola_token:${conn.id}`;
  const cid = String(conn.clientId).slice(-6) + String(conn.clientSecret).slice(-4);
  if (!force) {
    const raw = await env.COSTS_KV.get(kvKey);
    if (raw) { try { const t = JSON.parse(raw); if (t.cid === cid && t.exp > Date.now() + 60000) return t.token; } catch {} }
  }
  const resp = await fetch(`${TABOOLA_BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: conn.clientId, client_secret: conn.clientSecret, grant_type: "client_credentials" }).toString(),
  });
  if (!resp.ok) throw new Error(`taboola token -> ${resp.status}`);
  const j = await resp.json();
  if (!j || !j.access_token) throw new Error("taboola token -> sem access_token");
  const ttl = Math.max(300, (Number(j.expires_in) || 43200) - 120);
  await env.COSTS_KV.put(kvKey, JSON.stringify({ token: j.access_token, exp: Date.now() + ttl * 1000, cid }), { expirationTtl: ttl });
  return j.access_token;
}

async function taboolaFetch(env, conn, path, options = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await taboolaToken(env, conn, attempt > 0);
    const resp = await fetch(`${TABOOLA_BASE}${path}`, { ...options, headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(options.headers || {}) } });
    if (resp.status === 401 && attempt === 0) continue; // token expired/revoked: get a new one once
    if (!resp.ok) throw new Error(`taboola ${path} -> ${resp.status}`);
    return resp.json();
  }
  throw new Error("taboola auth -> 401");
}

async function taboolaAccounts(env, conn) {
  const j = await taboolaFetch(env, conn, "/api/1.0/users/current/allowed-accounts");
  const list = Array.isArray(j) ? j : (j && (j.results || j.accounts)) || [];
  return list.map((a) => ({ id: a.account_id || a.id, name: a.name || a.account_id || a.id, currency: a.currency || null, timezone: a.time_zone_name || null, active: a.is_active !== false, type: String(a.type || (Array.isArray(a.partner_types) ? a.partner_types.join(",") : "") || "").toUpperCase() || null }));
}

// Never expose the secret: only name + last 4 of the Client ID.
function publicConnection(c) {
  return { id: c.id, name: c.name, accountId: c.accountId || "", clientIdTail: String(c.clientId || "").slice(-4), createdAt: c.createdAt || null };
}

// ---- Taboola read layer (step B): advertiser accounts -> campaigns -> items, plus sites (= the "ad sets" of Taboola) ----
const TB_DATE = /^\d{4}-\d{2}-\d{2}$/;
function tbNum(x) { const n = Number(x); return isFinite(n) ? n : 0; }

async function taboolaReport(env, conn, acct, report, dim, params) {
  const qs = new URLSearchParams(params || {});
  return taboolaFetch(env, conn, `/api/1.0/${encodeURIComponent(acct)}/reports/${report}/dimensions/${dim}?${qs}`);
}

// Advertiser accounts under the connection's network account (the network itself holds no campaigns). Cached 1h.
async function taboolaAdvertisers(env, conn) {
  const key = `taboola_adv2:${conn.id}`;
  return getCached(env, key, 3600, async () => {
    let list = [], failed = null;
    try { const j = await taboolaFetch(env, conn, `/api/1.0/${encodeURIComponent(conn.accountId)}/advertisers`); list = Array.isArray(j) ? j : (j && j.results) || []; }
    catch (e) { failed = e; }
    const out = list.map((a) => ({ id: a.account_id || a.id, name: a.name || a.account_id, currency: a.currency || "USD", timezone: a.time_zone_name || null, active: a.is_active !== false }));
    if (out.length) return out;
    // a login that is a plain advertiser account (not a network) has no accounts under it: the account itself runs the campaigns
    let own = [];
    try { own = (await taboolaAccounts(env, conn)).filter((a) => a.id === conn.accountId && !/NETWORK/.test(a.type || "")); } catch (e) { throw failed || e; }
    if (!own.length && failed) throw failed;
    return own.map((a) => ({ id: a.id, name: a.name, currency: a.currency || "USD", timezone: a.timezone, active: a.active }));
  });
}

// Every advertiser account across all connected logins, with the connection that reaches it.
async function taboolaAllAdvertisers(env) {
  const conns = (await loadConnections(env)).taboola || [];
  const out = [], seen = new Set();
  for (const c of conns) {
    try {
      for (const a of await taboolaAdvertisers(env, c)) { if (!seen.has(a.id)) { seen.add(a.id); out.push({ ...a, conn: c }); } }
    } catch (e) { /* this login is unreachable right now: the others still load */ }
  }
  return out;
}

function tbMetrics(r) {
  const spent = tbNum(r.spent), clicks = tbNum(r.clicks), impressions = tbNum(r.impressions != null ? r.impressions : r.visible_impressions), conversions = tbNum(r.cpa_actions_num);
  return { spent: round2(spent), clicks, impressions, cpc: clicks ? round4(spent / clicks) : 0, ctr: impressions ? round4(clicks / impressions * 100) : 0, cpm: impressions ? round2(spent / impressions * 1000) : 0, conversions, cpa: conversions ? round2(spent / conversions) : null, revenue: round2(tbNum(r.conversions_value)) };
}

function tbCampaign(c, acct) {
  return {
    id: String(c.id), account: acct.id, accountName: acct.name, name: c.name || String(c.id),
    status: c.status || (c.is_active === false ? "PAUSED" : "RUNNING"), active: c.is_active !== false,
    approval: c.approval_state || null, rejectReason: (c.policy_review && c.policy_review.reject_reason) || null,
    bidType: c.bid_type || c.bid_strategy || null, bid: c.cpc != null ? tbNum(c.cpc) : null,
    strategy: c.bid_strategy || null, cpaGoal: c.cpa_goal != null ? tbNum(c.cpa_goal) : null,
    dailyCap: c.daily_cap != null ? tbNum(c.daily_cap) : null, spendingLimit: c.spending_limit != null ? tbNum(c.spending_limit) : null, spendingModel: c.spending_limit_model || null,
    groupId: c.campaign_group_id != null ? String(c.campaign_group_id) : (c.campaign_groups && Array.isArray(c.campaign_groups.linked_groups) && c.campaign_groups.linked_groups[0] ? String(c.campaign_groups.linked_groups[0].id) : null),
    startDate: c.start_date || null, country: Array.isArray(c.country_targeting && c.country_targeting.value) ? c.country_targeting.value : null, branding: c.branding_text || null,
  };
}

// ---------- Taboola: campaign groups (the level above the campaign: group > campaign > ads/sites) ----------
// The list comes with most fields empty (objective, is_active...): only the single GET has them, so "active" falls back to the status.
function tbGroup(g) {
  return { id: String(g.id), name: g.name || String(g.id), status: g.status || null, active: g.is_active == null ? g.status !== "PAUSED" : g.is_active !== false, objective: g.marketing_objective || null, method: g.budget_distribution_method || null };
}
async function taboolaGroups(env, a) {
  const j = await taboolaFetch(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/campaigns_group`);
  const list = Array.isArray(j) ? j : (j && Array.isArray(j.results) ? j.results : []);
  return list.filter((g) => g && g.id != null && g.status !== "TERMINATED").map(tbGroup);
}
const TB_GROUP_OBJ = ["ONLINE_PURCHASES", "LEADS_GENERATION", "DRIVE_WEBSITE_TRAFFIC"];
const TB_CTAS = ["LEARN_MORE", "SHOP_NOW"];
// A new group the way the account's own group is set up in Taboola (checked on a real one, 2026-12-29): no budget on the group,
// each campaign keeps its own ("manually set budgets per campaign"), success metric CPA.
async function tbCreateGroup(env, adv, name, objective) {
  const path = `/api/1.0/${encodeURIComponent(adv.id)}/campaigns_group`;
  const base = { name, marketing_objective: objective, spending_limit_model: "NONE", budget_distribution_method: "CUSTOM" };
  const kpi = objective === "DRIVE_WEBSITE_TRAFFIC" ? null : "CPA";
  if (!kpi) return taboolaSend(env, adv.conn, path, "POST", base);
  try { return await taboolaSend(env, adv.conn, path, "POST", { ...base, kpi }); }
  catch (err) { if (err.status !== 400 || !/kpi/i.test((err.field || "") + " " + (err.detail || ""))) throw err; return taboolaSend(env, adv.conn, path, "POST", base); }
}

// ---------- Taboola: creating campaigns and ads ----------
const TB_STRATS = ["MAX_CONVERSIONS", "TARGET_CPA", "SMART", "FIXED"];
const TB_OBJECTIVES = ["ONLINE_PURCHASES", "LEADS_GENERATION", "DRIVE_WEBSITE_TRAFFIC"];
const TB_PLATFORMS = ["DESK", "PHON", "TBLT"];
const TB_DAYNAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
// like taboolaWrite, but returns Taboola's answer and, when it refuses, keeps its message and the field it points at
async function taboolaSend(env, conn, path, method, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await taboolaToken(env, conn, attempt > 0);
    const resp = await fetch(`${TABOOLA_BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (resp.status === 401 && attempt === 0) continue;
    const text = await resp.text().catch(() => "");
    let j = null; try { j = text ? JSON.parse(text) : null; } catch { j = null; }
    if (!resp.ok) {
      const err = new Error(`taboola ${method} -> ${resp.status}`);
      err.status = resp.status; err.field = (j && j.offending_field) || null;
      err.detail = String((j && (j.message || j.error_description || j.error)) || text || "").replace(/\s+/g, " ").slice(0, 300);
      err.retryAfter = Number(resp.headers.get("Retry-After")) || null;
      throw err;
    }
    return j;
  }
  throw Object.assign(new Error("taboola auth -> 401"), { status: 401, detail: "" });
}
function tbRefused(err) { return { status: (err && err.status) || null, field: (err && err.field) || null, detail: (err && err.detail) || String((err && err.message) || err).slice(0, 200), retryAfter: (err && err.retryAfter) || null }; }
function tbRefusedText(err) { const r = tbRefused(err); return `taboola ${r.status || ""}${r.field ? " [" + r.field + "]" : ""} ${r.detail}`.replace(/\s+/g, " ").trim(); }
function tbCleanItems(list) {
  if (!Array.isArray(list) || list.length > 20) return null;
  const out = [];
  for (const t of list) {
    const title = String((t && t.title) || "").trim(), description = String((t && t.description) || "").trim();
    if (!title || title.length > 200 || description.length > 300 || !mgOkLibUrl(t && t.imageUrl)) return null;
    out.push({ title, description, imageUrl: String(t.imageUrl), name: String((t && t.name) || "").trim().slice(0, 100) });
  }
  return out;
}
// one request creates the whole batch (the link is not crawled: title and image are the ones sent). Taboola allows 8 of these a minute.
async function tbSendItems(env, adv, campaignId, url, items, cta) {
  // the button and the ad name are extras: if Taboola refuses one of them, the ads go up without it (and the page says so)
  const use = { cta: !!cta, name: items.some((t) => t.name) };
  const build = () => items.map((t) => ({ url, thumbnail_url: t.imageUrl, title: t.title, ...(t.description ? { description: t.description } : {}), ...(use.cta ? { cta: { cta_type: cta } } : {}), ...(use.name && t.name ? { custom_data: { creative_name: t.name } } : {}) }));
  const path = `/api/1.0/${encodeURIComponent(adv.id)}/campaigns/${encodeURIComponent(campaignId)}/items/mass`;
  let j, ctaDropped = false, nameDropped = false;
  for (let tries = 0; ; tries++) {
    try { j = await taboolaSend(env, adv.conn, path, "POST", { collection: build() }); break; }
    catch (err) {
      const about = (err.field || "") + " " + (err.detail || "");
      if (err.status !== 400 || tries >= 2) throw err;
      if (use.cta && /cta/i.test(about)) { use.cta = false; ctaDropped = true; }
      else if (use.name) { use.name = false; nameDropped = true; } // any other refusal: one try without the name before giving up
      else throw err;
    }
  }
  const res = j && Array.isArray(j.results) ? j.results : null;
  return { created: res ? res.length : items.length, ctaDropped, nameDropped, items: (res || []).map((r) => ({ id: String(r.id), url: r.url || null, status: r.status || null })) };
}
// the hours grid of the form -> Taboola rules. A day without a rule runs all day, so a day with no hour marked is excluded.
function tbScheduleRules(dayparting) {
  if (!Array.isArray(dayparting) || !dayparting.length) return [];
  const rules = [], seen = new Set();
  for (const d of dayparting) {
    const day = String((d && d.day) || "").toLowerCase();
    if (!TB_DAYNAMES.includes(day) || seen.has(day) || !Array.isArray(d.ranges)) return null;
    seen.add(day);
    for (const r of d.ranges) {
      const a = Number(r && r.startHour), b = Number(r && r.endHour);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b > 24 || a >= b) return null;
      rules.push({ type: "INCLUDE", day: day.toUpperCase(), from_hour: a, until_hour: b });
    }
  }
  for (const day of TB_DAYNAMES) if (!seen.has(day)) rules.push({ type: "EXCLUDE", day: day.toUpperCase(), from_hour: 0, until_hour: 24 });
  return rules;
}
function tbCampaignBody(body, adv) {
  const bad = (e) => ({ error: e });
  const name = String(body.name || "").trim(), branding = String(body.brandingText || "").trim();
  const daily = Number(body.dailyBudget), strategy = String(body.strategy || "");
  const objective = body.objective == null ? "ONLINE_PURCHASES" : String(body.objective);
  if (!name || name.length > 200) return bad("invalid_name");
  if (!branding || branding.length > 60) return bad("invalid_branding");
  if (!isFinite(daily) || daily < 1 || daily > 1000000) return bad("invalid_budget");
  if (!TB_STRATS.includes(strategy)) return bad("invalid_strategy");
  if (!TB_OBJECTIVES.includes(objective)) return bad("invalid_objective");
  if (strategy === "TARGET_CPA" && objective === "DRIVE_WEBSITE_TRAFFIC") return bad("invalid_objective");
  const countries = body.countries;
  if (!Array.isArray(countries) || !countries.length || countries.length > 60 || !countries.every((c) => /^[A-Z]{2}$/.test(String(c)))) return bad("invalid_countries");
  const plats = body.platforms == null ? [] : body.platforms;
  if (!Array.isArray(plats) || !plats.every((x) => TB_PLATFORMS.includes(x)) || new Set(plats).size !== plats.length) return bad("invalid_platforms");
  for (const k of ["startDate", "endDate"]) if (body[k] != null && body[k] !== "" && !TB_DATE.test(String(body[k]))) return bad("invalid_dates");
  if (body.startDate && body.endDate && body.endDate < body.startDate) return bad("invalid_dates");
  const rules = tbScheduleRules(body.schedule || []);
  if (!rules) return bad("invalid_schedule");
  const tracking = String(body.trackingCode || "").trim().replace(/^[?&]/, "");
  if (tracking.length > 3000) return bad("invalid_tracking");
  // "por dia" for the user = a hard daily cap and no other limit, the way the account's own campaigns are set up in Taboola
  // (daily_cap + STRICT delivery + spending_limit_model NONE; checked against real campaigns on 2026-12-29).
  const camp = {
    name, branding_text: branding, bid_strategy: strategy, marketing_objective: objective, is_active: body.paused !== true,
    spending_limit_model: "NONE", daily_cap: Number(daily.toFixed(2)), daily_ad_delivery_model: "STRICT",
    country_targeting: { type: "INCLUDE", value: countries.map(String) },
  };
  if (plats.length && plats.length < TB_PLATFORMS.length) camp.platform_targeting = { type: "INCLUDE", value: plats };
  if (strategy === "FIXED" || strategy === "SMART") { const cpc = Number(body.cpc); if (!isFinite(cpc) || cpc <= 0 || cpc > 1000) return bad("invalid_cpc"); camp.cpc = Number(cpc.toFixed(3)); }
  if (strategy === "TARGET_CPA") { const g = Number(body.cpaGoal); if (!isFinite(g) || g <= 0 || g > 100000) return bad("invalid_cpa"); camp.cpa_goal = Number(g.toFixed(2)); }
  if (body.startDate) camp.start_date = String(body.startDate);
  if (body.endDate) camp.end_date = String(body.endDate);
  if (rules.length) camp.activity_schedule = { mode: "CUSTOM", rules, time_zone: adv.timezone || null };
  // always sent, even empty: left out, Taboola fills in "utm_source=taboola&utm_medium=referral" by itself and repeats what the link already carries
  camp.tracking_code = tracking;
  // "Limit spend on low-performing sites (SpendGuard)": always off (Taboola turns it on by itself on a campaign made through the API)
  camp.is_spend_guard_active = "DISABLE";
  // one conversion of the account's pixel picked for this campaign (a campaign made by hand comes with rules: [] = every conversion the account counts)
  if (body.conversionRule != null && body.conversionRule !== "") {
    const cr = String(body.conversionRule); if (!/^\d{1,20}$/.test(cr)) return bad("invalid_conversion");
    camp.conversion_rules = { rules: [{ id: Number(cr) }] };
  }
  return { camp };
}
// Today's numbers: the realtime report (5-minute data, "not accurate for billing") instead of the hourly one. It allows few requests
// (tier 4: 150 an hour per view), so each account's answer is kept for 2 minutes; any failure falls back to the hourly report.
function tbIsToday(from, to) { return from === to && to === todayKeySaoPaulo(); }
async function taboolaRealtime(env, a, report, dim, day, extra) {
  const params = { start_date: `${day}T00:00:00`, end_date: `${day}T23:59:59`, ...(extra || {}) };
  return getCached(env, `tb_rt:${report}:${dim}:${a.id}:${day}:${(extra && extra.campaign) || ""}`, 120, () => taboolaReport(env, a.conn, a.id, report, dim, params));
}
async function taboolaDayReport(env, a, from, to, std, rt, extra) {
  if (tbIsToday(from, to)) {
    try { const rep = await taboolaRealtime(env, a, rt[0], rt[1], to, extra); if (rep && Array.isArray(rep.results)) return { rep, live: true }; } catch (e) { /* hourly report below */ }
  }
  return { rep: await taboolaReport(env, a.conn, a.id, std[0], std[1], { start_date: from, end_date: to, ...(extra || {}) }), live: false };
}
// sales as RedTrack sees them, by Taboola campaign id (the tracking code sends sub1={campaign_id}); null = RedTrack not connected or failed
async function tbRtSales(env, from, to) {
  try { return await getCached(env, `tb_rtsales:${from}:${to}`, 300, async () => ({ map: await rtMgidSales(env, from, to, "sub1") })).then((x) => x && x.map); } catch { return null; }
}
// Purchase and Checkout counted apart, per row of a report (campaign, site or ad). Realtime reports have no per-event columns,
// so this always comes from the hourly report (for today it runs a few hours behind). null = the account has no such pixel events, or the columns did not come.
async function tbSplitBy(env, a, from, to, report, dim, keyOf, extra) {
  try {
    const conv = await tbrConvRules(env, a);
    if (!conv.sale.length && !conv.ic.length) return null;
    const rep = await getCached(env, `tb_split:${report}:${dim}:${a.id}:${from}:${to}:${(extra && extra.campaign) || ""}`, to >= todayKeySaoPaulo() ? 300 : 900, () => taboolaReport(env, a.conn, a.id, report, dim, { start_date: from, end_date: to, include_multi_conversions: "true", ...(extra || {}) }));
    const sc = tbrDynColumns(rep, conv.sale), ic = tbrDynColumns(rep, conv.ic);
    if (!sc && !ic) return null;
    const map = {};
    for (const r of (rep && rep.results) || []) {
      const k = keyOf(r); if (k == null) continue;
      const cur = map[k] || (map[k] = { sales: 0, ic: 0 });
      if (sc) for (const id of sc) cur.sales += tbrDynValue(r, id);
      if (ic) for (const id of ic) cur.ic += tbrDynValue(r, id);
    }
    // mixed = Taboola's own total adds something besides the purchase (a checkout), so the total is not "sales"
    return { map, hasSale: !!sc, hasIc: !!ic, mixed: conv.ic.some((x) => x.total) };
  } catch { return null; }
}
function tbApplySplit(row, split, key) {
  if (!split) { row.ic = null; return; }
  const hit = split.map[key] || { sales: 0, ic: 0 };
  row.ic = split.hasIc ? hit.ic : null;
  if (split.hasSale && split.mixed && row.salesFrom !== "redtrack") { row.conversions = hit.sales; row.cpa = hit.sales ? round2(row.spent / hit.sales) : null; row.salesFrom = "pixel_purchase"; }
}
// site number -> technical name (what Taboola wants when blocking). Kept per account; a number not seen yet is looked up once in the publishers list.
async function tbSiteKeys(env, a, known, wanted) {
  const key = `tb_pubkeys:${a.id}`;
  let c = null; try { c = JSON.parse((await env.COSTS_KV.get(key)) || "null"); } catch { c = null; }
  if (!c || !c.map) c = { map: {}, miss: {} };
  let dirty = false;
  for (const id of Object.keys(known || {})) if (known[id] && c.map[id] !== known[id]) { c.map[id] = known[id]; dirty = true; }
  const need = (wanted || []).filter((id) => !c.map[id] && !(c.miss[id] && Date.now() - c.miss[id] < 21600000));
  if (need.length) {
    const want = new Set(need.map(String));
    try {
      await tbrEachResult(await taboolaRaw(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/allowed-publishers/`), (txt) => {
        if (!want.size) return;
        let p; try { p = JSON.parse(txt); } catch { return; }
        if (p && p.account_id && p.id != null && want.has(String(p.id))) { c.map[String(p.id)] = p.account_id; want.delete(String(p.id)); }
      });
      for (const id of want) c.miss[id] = Date.now();
      dirty = true;
    } catch { /* the list did not come: those rows stay without the switch this time */ }
  }
  if (dirty) await env.COSTS_KV.put(key, JSON.stringify(c));
  return c.map;
}
async function computeTaboolaOverview(env, from, to) {
  const advs = (await taboolaAllAdvertisers(env)).filter((a) => a.active !== false);
  let updatedAt = null, live = false;
  const accounts = await Promise.all(advs.map(async (a) => {
    try {
      const camps = await taboolaFetch(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/campaigns/`);
      const raw = (camps && camps.results) || [];
      const byId = {};
      if (raw.length) { // an account without campaigns has nothing to report: no request spent on it
        const got = await taboolaDayReport(env, a, from, to, ["campaign-summary", "campaign_breakdown"], ["realtime-campaign-summary", "by_campaign"]);
        const rep = got.rep; if (got.live) live = true;
        if (rep && rep["last-used-rawdata-update-time"]) updatedAt = updatedAt && updatedAt > rep["last-used-rawdata-update-time"] ? updatedAt : rep["last-used-rawdata-update-time"];
        for (const r of (rep && rep.results) || []) byId[String(r.campaign != null ? r.campaign : r.campaign_id)] = tbMetrics(r);
      }
      const list = raw.map((c) => ({ ...tbCampaign(c, a), ...(byId[String(c.id)] || tbMetrics({})) }));
      let groups = []; try { groups = await taboolaGroups(env, a); } catch (e) { groups = []; }
      const gname = {}; for (const g of groups) gname[g.id] = g.name;
      for (const c of list) c.groupName = c.groupId ? (gname[c.groupId] || null) : null;
      const split = raw.length ? await tbSplitBy(env, a, from, to, "campaign-summary", "campaign_breakdown", (r) => String(r.campaign != null ? r.campaign : r.campaign_id)) : null;
      return { id: a.id, name: a.name, currency: a.currency, ok: true, campaigns: list, groups, split };
    } catch (err) {
      const m = String((err && err.message) || err); const st = (m.match(/-> (\d{3})/) || [])[1];
      return { id: a.id, name: a.name, ok: false, status: st ? Number(st) : null, campaigns: [], groups: [] };
    }
  }));
  let revenueSource = "taboola";
  if (accounts.some((a) => a.campaigns.length)) {
    const rt = await tbRtSales(env, from, to);
    if (rt) for (const a of accounts) for (const c of a.campaigns) {
      const hit = rt[c.id]; if (!hit) continue;
      revenueSource = "redtrack";
      c.conversions = hit.venda; c.revenue = round2(hit.fat); c.cpa = hit.venda ? round2(c.spent / hit.venda) : null; c.salesFrom = "redtrack";
    }
  }
  let eventSplit = false;
  for (const a of accounts) { const sp = a.split; delete a.split; if (sp) eventSplit = true; for (const c of a.campaigns) tbApplySplit(c, sp, c.id); }
  for (const a of accounts) {
    const list = a.campaigns;
    a.total = tbMetrics({ spent: list.reduce((x, c) => x + c.spent, 0), clicks: list.reduce((x, c) => x + c.clicks, 0), impressions: list.reduce((x, c) => x + c.impressions, 0), cpa_actions_num: list.reduce((x, c) => x + c.conversions, 0), conversions_value: list.reduce((x, c) => x + c.revenue, 0) });
  }
  return { from, to, dataUpdatedAt: updatedAt, realtime: live, revenueSource, eventSplit, generatedAt: new Date().toISOString(), accounts };
}
async function computeTaboolaSites(env, from, to, acctId, campaignId, fast) {
  const advs = (await taboolaAllAdvertisers(env)).filter((a) => (!acctId || a.id === acctId) && a.active !== false);
  const sites = [];
  let updatedAt = null, live = false, note = "";
  await Promise.all(advs.map(async (a) => {
    try {
      let rep, rows;
      if (tbIsToday(from, to)) {
        try { rep = await taboolaRealtime(env, a, "realtime-campaign-summary", "by_site", to, campaignId ? { campaign: campaignId } : null); if (!rep || !Array.isArray(rep.results)) rep = null; } catch (e) { rep = null; }
      }
      if (rep) { rows = rep.results; live = true; }
      else if (campaignId) {
        rep = await taboolaReport(env, a.conn, a.id, "campaign-summary", "campaign_site_day_breakdown", { start_date: from, end_date: to, campaign: campaignId });
        const agg = new Map();
        for (const r of (rep && rep.results) || []) {
          const k = String(r.site_id || r.site);
          const cur = agg.get(k) || { site_id: r.site_id, site: r.site, site_name: r.site_name, spent: 0, clicks: 0, impressions: 0, cpa_actions_num: 0, conversions_value: 0 };
          cur.spent += tbNum(r.spent); cur.clicks += tbNum(r.clicks); cur.impressions += tbNum(r.impressions); cur.cpa_actions_num += tbNum(r.cpa_actions_num); cur.conversions_value += tbNum(r.conversions_value);
          agg.set(k, cur);
        }
        rows = [...agg.values()];
      } else {
        rep = await taboolaReport(env, a.conn, a.id, "campaign-summary", "site_breakdown", { start_date: from, end_date: to });
        rows = (rep && rep.results) || [];
      }
      if (rep && rep["last-used-rawdata-update-time"]) updatedAt = updatedAt && updatedAt > rep["last-used-rawdata-update-time"] ? updatedAt : rep["last-used-rawdata-update-time"];
      const mine = rows.map((r) => ({ account: a.id, accountName: a.name, campaign: campaignId || null, siteId: String(r.site_id || r.site), site: r.site_name || r.site || String(r.site_id), key: r.site ? String(r.site) : null, ic: null, ...tbMetrics(r) }));
      // not the quick first answer: what is needed to switch a site on/off (inside the campaign picked, or in the whole account when none is)
      if (!fast && mine.length) {
        const known = {}; for (const x of mine) if (x.key) known[x.siteId] = x.key;
        try {
          const [keys, camp, acctBlocked, split] = await Promise.all([
            tbSiteKeys(env, a, known, mine.filter((x) => !x.key).map((x) => x.siteId)),
            campaignId ? taboolaFetch(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/campaigns/${encodeURIComponent(campaignId)}`) : null,
            taboolaBlockedAtAccount(env, a.conn, a.id),
            campaignId ? tbSplitBy(env, a, from, to, "campaign-summary", "campaign_site_day_breakdown", (r) => String(r.site_id || r.site), { campaign: campaignId })
              : tbSplitBy(env, a, from, to, "campaign-summary", "site_breakdown", (r) => String(r.site_id || r.site), {}),
          ]);
          const pt = camp && camp.publisher_targeting, excl = new Set(pt && pt.type === "EXCLUDE" && Array.isArray(pt.value) ? pt.value.map((v) => String(v).toLowerCase()) : []);
          for (const x of mine) {
            if (!x.key && keys[x.siteId]) x.key = keys[x.siteId];
            x.sourceId = x.key ? x.siteId : null; // null = no technical name found: cannot be switched from here
            x.blockedAccount = !!x.key && acctBlocked.has(x.key.toLowerCase());
            x.blocked = x.blockedAccount || (!!x.key && excl.has(x.key.toLowerCase()));
            tbApplySplit(x, split, x.siteId);
          }
        } catch (e) { note = "O Taboola não respondeu a lista de sites bloqueados agora."; }
      }
      sites.push(...mine);
    } catch (err) { /* one account failing does not hide the others */ }
  }));
  sites.sort((x, y) => y.spent - x.spent);
  return { from, to, campaign: campaignId || null, dataUpdatedAt: updatedAt, realtime: live, fast: !!fast, note: note || undefined, sites };
}

// Items (ads) of one campaign, with approval state and the metrics of the period.
async function computeTaboolaItems(env, from, to, acctId, campaignId) {
  const a = (await taboolaAllAdvertisers(env)).find((x) => x.id === acctId);
  if (!a) return { items: [], error: "account_not_found" };
  const [items, got] = await Promise.all([
    taboolaFetch(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/campaigns/${encodeURIComponent(campaignId)}/items/`),
    taboolaDayReport(env, a, from, to, ["top-campaign-content", "item_breakdown"], ["realtime-top-campaign-content", "by_item"], { campaign: campaignId }).catch(() => null),
  ]);
  const rep = got && got.rep;
  const byItem = {};
  for (const r of (rep && rep.results) || []) byItem[String(r.item != null ? r.item : r.item_id)] = tbMetrics(r);
  const list = ((items && items.results) || []).map((i) => ({
    id: String(i.id), account: a.id, campaign: String(campaignId), title: i.title || i.description || String(i.id), url: i.url || null, thumbnail: i.thumbnail_url || null,
    status: i.status || null, active: i.is_active !== false, approval: i.approval_state || null, rejectReason: (i.policy_review && i.policy_review.reject_reason) || null,
    ...(byItem[String(i.id)] || tbMetrics({})),
  }));
  const split = list.length ? await tbSplitBy(env, a, from, to, "top-campaign-content", "item_breakdown", (r) => String(r.item != null ? r.item : r.item_id), { campaign: campaignId }) : null;
  for (const x of list) tbApplySplit(x, split, x.id);
  return { from, to, dataUpdatedAt: (rep && rep["last-used-rawdata-update-time"]) || null, realtime: !!(got && got.live), items: list };
}

// ---------------------------------------------------------------------------------------------
// MGID (REST API v2, https://api.mgid.com/v2/ads/docs): Bearer token + the Client ID shown in the MGID Ads dashboard (plain number).
// campaign > teasers (= the ads). Sites = sources/widgets (statistics/reports). Several clients can be connected (KV "connections": { mgid: [...] }).
// (The old v1 API used a separate "client API ID"; tokens/IDs from Settings > API of the new dashboard only work on v2.)
// ---------------------------------------------------------------------------------------------
const MGID_BASE = "https://api.mgid.com/v2/ads";
// The statistics API wants the period WITH an offset (docs example -07:00) and counts days in the account's timezone (Pacific, same as the NewsBreak side).
const MG_TZ = "America/Sao_Paulo"; // timezone set in the MGID account (changed from Los Angeles on 2026-12-04); statistics days and campaign hours follow it
function mgOffsetFor(dateStr) {
  const part = (new Intl.DateTimeFormat("en-US", { timeZone: MG_TZ, timeZoneName: "shortOffset" }).formatToParts(new Date(dateStr + "T12:00:00Z")).find((x) => x.type === "timeZoneName") || {}).value || "GMT-8";
  const m = part.match(/GMT([+-])(\d+)(?::(\d+))?/);
  return m ? m[1] + String(m[2]).padStart(2, "0") + ":" + (m[3] || "00") : "-08:00";
}
function mgShiftDate(d, n) { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
// the app builds "Hoje", "Ontem", "7 dias" on the São Paulo calendar; the MGID account lives on Pacific time, which can still be on the previous day
function mgDayShift() { const la = new Date().toLocaleDateString("en-CA", { timeZone: MG_TZ }), sp = todayKeySaoPaulo(); return Math.round((Date.parse(la) - Date.parse(sp)) / 86400000); }

function mgErrText(j) {
  if (!j) return "";
  const e = j.error || j.errors;
  if (!e) return "";
  if (typeof e === "string") return e.slice(0, 200);
  if (Array.isArray(e)) return e.map((x) => String(x)).join(" ").slice(0, 200);
  const d = e.details ? " " + JSON.stringify(e.details).slice(0, 160) : "";
  return ((e.code ? e.code + ": " : "") + (e.message || "") + d).slice(0, 220);
}
// query: plain object; arrays become key[]=a&key[]=b, nested objects key[sub]=v (the API's bracket notation)
function mgQuery(q) {
  const parts = [];
  const add = (k, v) => { if (v == null) return; if (Array.isArray(v)) v.forEach((x) => parts.push(`${encodeURIComponent(k + "[]")}=${encodeURIComponent(x)}`)); else if (typeof v === "object") Object.entries(v).forEach(([a, b]) => add(`${k}[${a}]`, b)); else parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`); };
  Object.entries(q || {}).forEach(([k, v]) => add(k, v));
  return parts.join("&");
}
async function mgidFetch(conn, path, options = {}) {
  const method = options.method || "GET";
  const headers = { Authorization: `Bearer ${conn.token}`, Accept: "application/json" };
  let body;
  if (options.body) { headers["Content-Type"] = "application/json"; body = JSON.stringify(options.body); }
  const url = `${MGID_BASE}${path}${options.query ? (path.includes("?") ? "&" : "?") + mgQuery(options.query) : ""}`;
  const resp = await fetch(url, { method, headers, body });
  const text = await resp.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch {}
  if (!resp.ok) throw new Error(`mgid ${path.split("?")[0]} -> ${resp.status}${mgErrText(j) ? " " + mgErrText(j) : ""}`);
  return j;
}

// money comes as a number, a string or { amount, currency }
function mgNum(x) {
  if (x && typeof x === "object") x = x.amount;
  const n = Number(x);
  return isFinite(n) ? n : 0;
}
function mgMetrics(r) {
  const spent = mgNum(r.spent), clicks = mgNum(r.clicks), impressions = mgNum(r.impressions), conversions = mgNum(r.conversionsBuy != null ? r.conversionsBuy : r.conversions), ic = mgNum(r.conversionsDecision != null ? r.conversionsDecision : r.ic);
  return {
    spent: round2(spent), clicks, impressions, ic,
    cpc: clicks ? round4(spent / clicks) : 0, ctr: impressions ? round4(clicks / impressions * 100) : 0, cpm: impressions ? round2(spent / impressions * 1000) : 0,
    conversions, cpa: conversions ? round2(spent / conversions) : null, revenue: round2(mgNum(r.revenue)),
  };
}

// statistics/reports: dimensions (max 3) and metrics (comma separated); date range in the account timezone, 90 days at most
async function mgidReport(conn, from, to, dims, extra = {}) {
  const rows = [];
  for (let page = 0; page < 12; page++) {
    const filters = { dateRange: { dateFrom: `${from}T00:00:00${mgOffsetFor(from)}`, dateTo: `${to}T23:59:59${mgOffsetFor(to)}` } };
    if (extra.campaigns && extra.campaigns.length) filters.campaigns = extra.campaigns;
    if (extra.teasers && extra.teasers.length) filters.teasers = extra.teasers;
    const j = await mgidFetch(conn, `/account/${encodeURIComponent(conn.clientId)}/statistics/reports`, {
      query: { metrics: "clicks,impressions,spent,cpc,ctr,revenue,conversionsBuy,conversionsDecision", dimensions: dims.join(","), limit: 1000, offset: page * 1000, filters },
    });
    const data = (j && j.data) || [];
    rows.push(...data);
    const total = Number(j && j.meta && j.meta.total);
    if (data.length < 1000 || (isFinite(total) && rows.length >= total)) break;
  }
  return rows;
}

const MG_LIMIT_REASONS = ["outOfClientFunds", "exceededFundsLimit", "exceededClicksLimit", "exceededTodayFundsLimit", "exceededTodayClicksLimit", "exceededClientDailyBudget", "exceededClientTotalBudget", "exceededUnverifiedDailyLimit", "exceededCompleteViewsLimit", "exceededImpressionsLimit", "fulfilled"];
function mgCampaign(c, conn) {
  const st = c.status || {}, lim = c.limits || {}, bid = c.bidding || {};
  const reason = st.reason || null;
  return {
    id: String(c.id), connection: conn.id, accountName: conn.name, name: c.name || c.showName || String(c.id), showName: c.showName || "",
    statusName: st.name || null, reason, running: st.name === "active", limited: MG_LIMIT_REASONS.indexOf(reason) !== -1,
    blockedByClient: reason === "clientManuallyPaused" || (st.name === "paused" && !reason),
    type: c.type || null, createdAt: c.createdAt || null, startDate: (c.schedule && c.schedule.startDate) || null, endDate: (c.schedule && c.schedule.endDate) || null,
    limitType: lim.limitType || null, dailyBudget: lim.dailyLimit != null ? Number(lim.dailyLimit) : null, overallBudget: lim.overallLimit != null ? Number(lim.overallLimit) : null,
    bidStrategy: bid.strategy || null, bid: bid.price != null ? Number(bid.price) : null,
  };
}
async function mgidCampaigns(conn) {
  const out = [];
  for (let offset = 0; offset < 5000; offset += 100) {
    const j = await mgidFetch(conn, `/account/${encodeURIComponent(conn.clientId)}/campaigns`, { query: { limit: 100, offset, filters: { fields: ["name", "showName", "type", "status", "bidding", "limits", "schedule", "createdAt"] } } });
    const list = (j && j.data) || [];
    out.push(...list);
    const total = Number(j && j.meta && j.meta.total);
    if (list.length < 100 || (isFinite(total) && out.length >= total)) break;
  }
  return out.map((c) => mgCampaign(c, conn));
}
function mgidPublic(c) { return { id: c.id, name: c.name, tool: "mgid", clientId: c.clientId || "", tokenTail: String(c.token || "").slice(-4), createdAt: c.createdAt || null }; }
async function mgidConns(env) { return (await loadConnections(env)).mgid || []; }


// sales + revenue per MGID campaign / ad as RedTrack sees them: the tracking link carries sub1={campaign_id} and sub2={teaser_id}.
// null when RedTrack is not connected or fails (the MGID numbers stay as they are then).
async function rtMgidSales(env, from, to, group) {
  try {
    const ke = await keyedEnv(env), mirror = rtMirrorOf(ke);
    if (mirror) {
      const out = {};
      for (const r of await rtMirrorReport(mirror, from, to, group)) {
        const k = String(r.key || "").trim();
        if (/^\d{3,20}$/.test(k)) out[k] = { venda: Number(r.purchases) || 0, fat: Number(r.revenue) || 0 };
      }
      return out;
    }
    if (!ke.REDTRACK_API_KEY) return null;
    const map = {};
    for (const r of await rtFetchReport(ke, from, to, group)) {
      const k = String(r[group] != null ? r[group] : "").trim();
      if (!/^\d{3,20}$/.test(k)) continue;
      const cur = map[k] || (map[k] = { venda: 0, fat: 0 });
      cur.venda += Number(r.convtype1) || 0; cur.fat += Number(r.revenuetype1) || 0;
    }
    return map;
  } catch { return null; }
}
async function computeMgidOverview(env, from, to) {
  const conns = await mgidConns(env);
  const rt = await rtMgidSales(env, from, to, "sub1");
  const accounts = await Promise.all(conns.map(async (conn) => {
    try {
      const [camps, rep] = await Promise.all([mgidCampaigns(conn), mgidReport(conn, from, to, ["campaignId"])]);
      const byId = {};
      for (const r of rep) byId[String(r.campaignId)] = mgMetrics(r);
      const list = camps.map((c) => ({ ...c, ...(byId[c.id] || mgMetrics({})) }));
      if (rt) list.forEach((c) => { const x = rt[c.id]; c.revenue = round2(x ? x.fat : 0); c.rtVenda = x ? x.venda : 0; });
      const total = mgMetrics({ spent: list.reduce((x, c) => x + c.spent, 0), clicks: list.reduce((x, c) => x + c.clicks, 0), impressions: list.reduce((x, c) => x + c.impressions, 0), conversionsBuy: list.reduce((x, c) => x + c.conversions, 0), conversionsDecision: list.reduce((x, c) => x + (c.ic || 0), 0), revenue: list.reduce((x, c) => x + c.revenue, 0) });
      return { id: conn.id, name: conn.name, ok: true, campaigns: list, total };
    } catch (err) {
      const m = String((err && err.message) || err); const st = (m.match(/-> (\d{3})/) || [])[1];
      return { id: conn.id, name: conn.name, ok: false, status: st ? Number(st) : null, error: m.slice(0, 160), campaigns: [], total: mgMetrics({}) };
    }
  }));
  return { from, to, generatedAt: new Date().toISOString(), revenueSource: rt ? "redtrack" : "mgid", accounts };
}

function mgTeaser(t, conn) {
  const code = (t.status && t.status.code) || null;
  const blockedByClient = !!t.whetherToBlockByClient;
  const reasons = (t.status && t.status.reasonIfDropKarantin) || [];
  return {
    id: String(t.id), connection: conn.id, campaign: String(t.campaignId), title: t.title || String(t.id), advertText: t.advertText || "", url: t.url || null, image: t.imageLink || null,
    status: code, blockedByClient, running: code === "active" && !blockedByClient, blocked: blockedByClient || code === "blocked" || code === "paused", rejected: code === "rejected", moderation: code === "onModeration", draft: code === "clientDraft",
    rejectReason: Array.isArray(reasons) && reasons.length ? reasons.join("; ") : null, price: t.priceOfClick != null ? Number(t.priceOfClick) : null,
  };
}
async function computeMgidTeasers(env, from, to, connId, campaignId) {
  const conn = (await mgidConns(env)).find((c) => c.id === connId);
  if (!conn) return { teasers: [], error: "connection_not_found" };
  const fields = ["title", "advertText", "url", "imageLink", "priceOfClick", "status", "campaignId", "whetherToBlockByClient", "blockedBy"];
  const page = async (offset) => { const j = await mgidFetch(conn, `/account/${encodeURIComponent(conn.clientId)}/teasers`, { query: { limit: 100, offset, filters: { campaignIds: [campaignId], fields } } }); return j || {}; };
  // the report and the list do not depend on each other, and the list pages after the first can go together
  const listP = (async () => {
    const first = await page(0), list = [...((first && first.data) || [])];
    const total = Number(first.meta && first.meta.total);
    if (list.length >= 100 && isFinite(total) && total > list.length) {
      const offs = []; for (let o = 100; o < Math.min(total, 3000); o += 100) offs.push(o);
      for (let i = 0; i < offs.length; i += 6) (await Promise.all(offs.slice(i, i + 6).map(page))).forEach((j) => list.push(...((j && j.data) || [])));
    } else if (list.length >= 100) {
      for (let o = 100; o < 3000; o += 100) { const j = await page(o), d = (j && j.data) || []; list.push(...d); if (d.length < 100) break; }
    }
    return list;
  })();
  const repP = mgidReport(conn, from, to, ["teaserId"], { campaigns: [campaignId] }).catch(() => []);
  const rtP = rtMgidSales(env, from, to, "sub2");
  const [list, rep, rt] = await Promise.all([listP, repP, rtP]);
  const byId = {};
  for (const r of rep) byId[String(r.teaserId)] = mgMetrics(r);
  return { from, to, revenueSource: rt ? "redtrack" : "mgid", teasers: list.map((t) => { const o = { ...mgTeaser(t, conn), ...(byId[String(t.id)] || mgMetrics({})) }; if (rt) { const x = rt[String(t.id)]; o.revenue = round2(x ? x.fat : 0); o.rtVenda = x ? x.venda : 0; } return o; }) };
}
// per campaign: the ids behind the source names (the report only says the name) and what the campaign's sources filter currently does
async function mgidSourceFilter(conn, campaignId) {
  const cl = encodeURIComponent(conn.clientId), ids = new Set(); let filterType = "off";
  for (let page = 0; page < 20; page++) {
    const j = await mgidFetch(conn, `/account/${cl}/campaigns/${campaignId}/sources/filters`, { query: { limit: 1000, offset: page * 1000 } });
    filterType = (j && j.filterType) || "off";
    const data = (j && j.data) || [];
    data.forEach((x) => { if (x && x.sourceId != null) ids.add(Number(x.sourceId)); });
    const total = Number(j && j.meta && j.meta.total);
    if (data.length < 1000 || (isFinite(total) && ids.size >= total)) break;
  }
  return { filterType, ids };
}
async function mgidSourceIds(conn, campaignId, from, to) {
  const cl = encodeURIComponent(conn.clientId), map = new Map();
  const walk = (list) => (list || []).forEach((x) => { if (x && x.sourceId != null && x.sourceName) map.set(String(x.sourceName).trim().toLowerCase(), Number(x.sourceId)); if (x && x.children && x.children.length) walk(x.children); });
  for (let page = 0; page < 12; page++) {
    const j = await mgidFetch(conn, `/account/${cl}/campaigns/${campaignId}/sources/selective-bidding-statistics`, { query: { limit: 1000, offset: page * 1000, filters: { dateRange: { dateFrom: `${from}T00:00:00${mgOffsetFor(from)}`, dateTo: `${to}T23:59:59${mgOffsetFor(to)}` } } } });
    const data = (j && j.data) || [];
    walk(data);
    const total = Number(j && j.meta && j.meta.total);
    if (data.length < 1000 || (isFinite(total) && map.size >= total)) break;
  }
  return map;
}
async function computeMgidSites(env, from, to, connId, campaignId, fast) {
  const conns = (await mgidConns(env)).filter((c) => !connId || c.id === connId);
  const sites = []; let filterType = null, note = null;
  await Promise.all(conns.map(async (conn) => {
    try {
      const repP = mgidReport(conn, from, to, ["source"], campaignId ? { campaigns: [campaignId] } : {});
      let ids = null, flt = null;
      if (campaignId && !fast) {
        // best effort: without the ids the list still shows, the switches are just off (runs together with the report)
        try { [ids, flt] = await Promise.all([mgidSourceIds(conn, campaignId, from, to), mgidSourceFilter(conn, campaignId)]); filterType = flt.filterType; }
        catch (e) { note = String((e && e.message) || e).slice(0, 160); }
      }
      const rep = await repP;
      for (const r of rep) {
        const name = String(r.source != null && r.source !== "" ? r.source : "—"), sid = ids ? ids.get(name.trim().toLowerCase()) : undefined;
        const row = { connection: conn.id, accountName: conn.name, site: name, ...mgMetrics(r) };
        if (campaignId) { row.campaign = String(campaignId); row.sourceId = fast ? undefined : sid != null ? sid : null; row.blocked = sid != null && flt ? (flt.filterType === "except" ? flt.ids.has(sid) : flt.filterType === "only" ? !flt.ids.has(sid) : false) : false; }
        sites.push(row);
      }
    } catch (e) { /* one client failing does not hide the others */ }
  }));
  sites.sort((x, y) => y.spent - x.spent);
  return { from, to, campaign: campaignId || null, filterType, note, sites, partial: !!fast };
}
// every write of a campaign needs its current name/auto-launch/bidding back (the API requires them), so the campaign is read first

// ---- MGID: criar campanha (imagens da galeria -> media library, campanha, anúncios = teasers) ----
function mgOkLibUrl(u) {
  try { const x = new URL(String(u)); return x.protocol === "https:" && /\.workers\.dev$/.test(x.hostname) && /^(\/p\/[a-z0-9-]+)?\/library\/[^\/]{1,120}\/file$/.test(x.pathname); } catch { return false; }
}
function mgIdOf(r) { const v = r && (r.id != null ? r.id : (r.data && r.data.id)); return v != null ? String(v) : ""; }
// one teaser at a time; a failure of one does not stop the others (the caller shows which ones failed and can retry only those)
async function mgidCreateTeasers(conn, campaignId, url, teasers, cta) {
  const cl = encodeURIComponent(conn.clientId), media = {}, created = [], failed = [];
  for (let i = 0; i < teasers.length; i++) {
    const t = teasers[i];
    let stage = "imagem";
    try {
      if (i) await new Promise((r) => setTimeout(r, 700)); // do not fire them back to back
      let mid = media[t.imageUrl];
      if (!mid) {
        const m = await mgidFetch(conn, `/account/${cl}/media`, { method: "POST", body: { url: t.imageUrl } });
        mid = mgIdOf(m);
        if (!mid) throw new Error("mgid media -> sem id na resposta");
        media[t.imageUrl] = mid;
      }
      stage = "anúncio";
      const body = { campaignId: Number(campaignId), url, title: t.title, mediaId: Number(mid) };
      if (t.description) body.description = t.description;
      if (cta) body.callToActionId = cta;
      const r = await mgidFetch(conn, `/account/${cl}/teasers`, { method: "POST", body });
      created.push({ i, id: mgIdOf(r) });
    } catch (e) { failed.push({ i, error: stage + ": " + String((e && e.message) || e).replace(/^mgid \S+ -> /, "").slice(0, 200) }); }
  }
  return { created, failed };
}
function mgCleanTeasers(list) {
  if (!Array.isArray(list) || !list.length || list.length > 40) return null;
  const out = [];
  for (const t of list) {
    const title = String((t && t.title) || "").trim(), description = String((t && t.description) || "").trim();
    if (!title || title.length > 200 || description.length > 300 || !mgOkLibUrl(t && t.imageUrl)) return null;
    out.push({ title, description, imageUrl: String(t.imageUrl) });
  }
  return out;
}
const mgOkUrl = (u) => { try { const x = new URL(String(u)); return x.protocol === "https:" && String(u).length <= 2000; } catch { return false; } };

async function mgidPatchCampaign(conn, id, change) {
  const cl = encodeURIComponent(conn.clientId);
  const cur = await mgidFetch(conn, `/account/${cl}/campaigns/${id}`);
  if (!cur || cur.id == null) throw new Error("mgid campaign -> 404");
  const body = { name: cur.name, isAutoLaunchAdsAfterApproval: cur.isAutoLaunchAdsAfterApproval, bidding: cur.bidding, ...change(cur) };
  await mgidFetch(conn, `/account/${cl}/campaigns/${id}`, { method: "PATCH", body });
}

// ---- Taboola rules: (1) block_pattern = account-level blocklist by site NAME; (2) site_optimize = per-campaign site rules. ----
// Mode (KV taboola_engine_mode): "off" | "notify" (default: only logs/warns what it WOULD do) | "on" (acts).
const TBR_METRICS = ["cost", "clicks", "impressions", "sales", "ic", "conversions", "cpa", "cpc", "ctr"];
const TBR_MONEY = ["cost", "cpa", "cpc"]; // compared in the account's own currency
const TBR_OPS = [">", ">=", "<", "<=", "="];
const TBR_ACTIONS = ["block_site", "notify"];

async function tbrLoadRules(env) {
  const raw = await env.COSTS_KV.get("taboola_rules");
  if (!raw) return [];
  // name rules saved before impressions existed: the first impression counts too (whichever comes first)
  try { return JSON.parse(raw).map((r) => (r && r.type === "block_pattern" && r.minImpressions === undefined ? { ...r, minImpressions: 1 } : r)); } catch { return []; }
}
// 2026-12-29: the user asked to drop the Desligado / Só avisar / Agir switch. The engine always acts; each rule has its own on/off.
// The "notify"/"off" branches below are kept dormant (KV taboola_engine_mode is no longer read).
async function tbrMode(env) {
  return "on";
}

function tbrClean(b, existingId) {
  const type = b && b.type;
  if (type !== "block_pattern" && type !== "site_optimize") return { error: "type_invalid" };
  const name = String(b.name || "").trim().slice(0, 120);
  if (!name) return { error: "name_required" };
  const rule = { id: existingId || String(b.id || crypto.randomUUID()).slice(0, 60), type, name, enabled: b.enabled !== false, notify: b.notify !== false, accounts: [] };
  if (Array.isArray(b.accounts)) rule.accounts = b.accounts.slice(0, 20).map((x) => String(x).slice(0, 120));
  if (type === "block_pattern") {
    // a pasted list: one per line, or split by comma, semicolon or tab; a repeated name counts once
    const seenPat = new Set(), pats = [];
    for (const raw of (Array.isArray(b.patterns) ? b.patterns : [b.patterns]).flatMap((x) => String(x == null ? "" : x).split(/[\n\r,;\t]+/))) {
      const x = raw.trim().slice(0, 120), k = tbrNorm(x);
      if (k.replace(/^\*/, "").length < 2 || seenPat.has(k)) continue;
      seenPat.add(k); pats.push(x);
    }
    if (!pats.length) return { error: "patterns_invalid" };
    if (pats.length > TBR_MAX_PATTERNS) return { error: "patterns_too_many" };
    const lim = (v, max) => { const n = Math.round(Number(v)); return isFinite(n) && n >= 1 && n <= max ? n : 0; };
    rule.patterns = pats;
    rule.match = TBR_MATCH.indexOf(b.match) === -1 ? "starts" : b.match;
    rule.minClicks = lim(b.minClicks, 1000);
    rule.minImpressions = b.minImpressions === undefined ? 1 : lim(b.minImpressions, 1000000); // a page opened before this field existed sends none
    if (!rule.minClicks && !rule.minImpressions) rule.minClicks = 1;
  } else {
    const conds = Array.isArray(b.conditions) ? b.conditions : [];
    if (!conds.length || conds.length > 8) return { error: "conditions_invalid" };
    rule.conditions = [];
    for (const c of conds) {
      if (!c || TBR_METRICS.indexOf(c.metric) === -1 || TBR_OPS.indexOf(c.op) === -1 || !isFinite(Number(c.value))) return { error: "condition_invalid" };
      rule.conditions.push({ metric: c.metric, op: c.op, value: Number(c.value), join: c.join === "or" ? "or" : "and" });
    }
    const act = b.action && b.action.type;
    if (TBR_ACTIONS.indexOf(act) === -1) return { error: "action_invalid" };
    rule.action = { type: act };
    // money conditions are in ONE currency: accounts in another currency are skipped by this rule
    rule.currency = /^[A-Z]{3}$/.test(String(b.currency || "")) ? String(b.currency) : null;
    if (act !== "notify") rule.notify = false;
  }
  return { rule };
}

// returns the first pattern ("prefix") that the site name/id contains, or "" when none does
// one spelling for a site name and for what the user typed: "UME - ADU - US" and "ume-adu-us" both read "ume-adu-us"
function tbrNorm(x) { return String(x == null ? "" : x).toLowerCase().trim().replace(/\s*-\s*/g, "-").replace(/\s+/g, " "); }
const TBR_MAX_PATTERNS = 2000;
// the pattern (as typed) that one of the names STARTS with; "*text" asks for "contains" instead.
// A rule can carry a pasted list of 2,000 names, so the patterns are filed by their first two letters and read once.
const TBR_MATCHERS = new WeakMap();
const TBR_MATCH = ["starts", "contains", "exact"];
// mode: "starts" (default; "*text" inside it still means contains), "contains" or "exact".
function tbrMatcher(patterns, mode) {
  mode = TBR_MATCH.indexOf(mode) === -1 ? "starts" : mode;
  let byMode = TBR_MATCHERS.get(patterns);
  if (!byMode) { byMode = {}; TBR_MATCHERS.set(patterns, byMode); }
  if (byMode[mode]) return byMode[mode];
  const starts = new Map(), inside = new Map(), exact = new Map();
  const file = (map, q, p) => { const k = q.slice(0, 2), l = map.get(k); if (l) l.push([q, p]); else map.set(k, [[q, p]]); };
  for (const p of patterns) {
    let q = tbrNorm(p);
    const star = q.startsWith("*");
    if (star) q = q.slice(1);
    if (q.length < 2) continue;
    if (mode === "exact") { if (!exact.has(q)) exact.set(q, p); }
    else if (mode === "contains" || star) file(inside, q, p);
    else file(starts, q, p);
  }
  const m = (names) => {
    for (const raw of names) {
      if (!raw) continue;
      const n = tbrNorm(raw);
      if (mode === "exact") { const p = exact.get(n); if (p) return p; continue; }
      const l = starts.get(n.slice(0, 2));
      if (l) for (const [q, p] of l) if (n.startsWith(q)) return p;
      // "contains": the patterns are filed by their first two letters, so each position of the name is one lookup
      if (inside.size) for (let i = 0; i + 2 <= n.length; i++) { const c = inside.get(n.substr(i, 2)); if (c) for (const [q, p] of c) if (n.startsWith(q, i)) return p; }
    }
    return "";
  };
  byMode[mode] = m;
  return m;
}
function tbrPatternHit(patterns, names, mode) { return tbrMatcher(patterns, mode)(names); }
function tbrHash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + "." + s.length; }
function tbrNameMatch(rule, row) { return tbrPatternHit(rule.patterns, [row.site, row.site_name], rule.match); }
// Taboola's answer as it comes, for lists too big to read in one piece
async function taboolaRaw(env, conn, path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await taboolaToken(env, conn, attempt > 0);
    const resp = await fetch(`${TABOOLA_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    if (resp.status === 401 && attempt === 0) continue;
    if (!resp.ok) throw new Error(`taboola ${path} -> ${resp.status}`);
    return resp;
  }
  throw new Error("taboola auth -> 401");
}
// walks {"results":[{...},{...}]} as it arrives and hands over one entry at a time (the publisher list has 100k+ entries)
async function tbrEachResult(resp, onItem) {
  const reader = resp.body.getReader(), dec = new TextDecoder();
  let buf = "", i = 0, depth = 0, inStr = false, esc = false, start = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (inStr) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) inStr = false; continue; }
      if (c === 34) inStr = true;
      else if (c === 123) { depth++; if (depth === 2) start = i; }
      else if (c === 125) { if (depth === 2 && start >= 0) { onItem(buf.slice(start, i + 1)); start = -1; } depth--; }
    }
    const keep = start >= 0 ? start : buf.length;
    buf = buf.slice(keep); i -= keep; if (start >= 0) start = 0;
  }
}
// the sites of an account whose name a rule is after: { site number: technical name }. Today's report gives the number and
// the display name; the block needs the technical name. Kept for 6 h; read again (at most once an hour) when a number is missing.
async function tbrPublisherIndex(env, a, rules, needIds) {
  const pats = tbrHash(rules.map((r) => (r.match || "starts") + ":" + [...new Set(r.patterns.map(tbrNorm))].sort().join("|")).sort().join("||")), key = `tbr_pubs:${a.id}`;
  let c = null; try { c = JSON.parse((await env.COSTS_KV.get(key)) || "null"); } catch { c = null; }
  if (c && c.pats !== pats) c = null;
  const age = c ? Date.now() - c.ts : Infinity;
  if (c && age < 21600000 && (age < 3600000 || !(needIds || []).some((id) => !c.data[id]))) return c.data;
  const data = {}; let total = 0;
  await tbrEachResult(await taboolaRaw(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/allowed-publishers/`), (txt) => {
    let p; try { p = JSON.parse(txt); } catch { return; }
    if (!p || !p.account_id || p.id == null) return;
    total++;
    const names = [p.account_id, p.name];
    if (rules.some((r) => tbrPatternHit(r.patterns, names, r.match))) data[p.id] = p.account_id;
  });
  if (!total) throw new Error("taboola publishers -> lista vazia");
  await env.COSTS_KV.put(key, JSON.stringify({ ts: Date.now(), pats, total, data }));
  return data;
}
function tbrCond(c, m) {
  const v = m[c.metric]; if (v === null || v === undefined) return false;
  if (c.op === ">") return v > c.value; if (c.op === ">=") return v >= c.value; if (c.op === "<") return v < c.value; if (c.op === "<=") return v <= c.value;
  return v === c.value;
}
function tbrMatches(rule, m) {
  const groups = [];
  rule.conditions.forEach((c, i) => { if (i === 0 || c.join === "or") groups.push([c]); else groups[groups.length - 1].push(c); });
  return groups.some((g) => g.every((c) => tbrCond(c, m)));
}
// ---- sale and checkout (IC) read apart ----
// "Conversões" (cpa_actions_num) is whatever the pixel rules marked "include in total" add up to (on the real accounts: start_checkout + make_purchase),
// so a rule about SALES cannot use it. Pixel rules of the account, by kind:
async function tbrConvRules(env, a) {
  return getCached(env, `tbr_conv:${a.id}`, 600, async () => {
    const j = await taboolaFetch(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/universal_pixel/conversion_rule`);
    const act = ((j && j.results) || []).filter((r) => String(r.status || "").toUpperCase() === "ACTIVE");
    const pick = (cat) => act.filter((r) => String(r.category || "").toUpperCase() === cat).map((r) => ({ id: String(r.id), name: String(r.display_name || r.event_name || ""), total: r.include_in_total_conversions === true }));
    return { sale: pick("MAKE_PURCHASE"), ic: pick("START_CHECKOUT") };
  });
}
// Columns of a report asked with include_multi_conversions=true that hold the COUNT of the given pixel rules.
// The docs give no example of these "custom conversion columns", so this reads tolerantly (column tied to the rule by its number or its name,
// money/rate columns left out) and answers null when it cannot tell: an unknown number never makes a rule act.
function tbrDynColumns(rep, rules) {
  if (!rules || !rules.length) return null;
  const cols = ((rep && rep.metadata && rep.metadata.dynamic_fields) || []).filter((f) => f && f.id != null);
  const text = (f) => (String(f.id) + " " + String(f.caption || f.name || "")).toLowerCase();
  const out = [];
  for (const r of rules) {
    // real shape (seen on a live account, 2026-12-29): caption "<event name>: Conversions", "…: Conversions (Clicks)", "…: CPA"…, ids unrelated to the rule;
    // each row brings dynamic_fields: [{ id, value }]. The exact "<name>:" start wins, so "purchase" never takes the columns of "purchase_upsell".
    const cap = (f) => String(f.caption || f.name || "").toLowerCase(), nm = r.name.toLowerCase();
    const exact = nm ? cols.filter((f) => cap(f).startsWith(nm + ":")) : [];
    const mine = (exact.length ? exact : cols.filter((f) => new RegExp("(^|\\D)" + r.id + "(\\D|$)").test(String(f.id)) || (nm.length > 2 && text(f).includes(nm))))
      .filter((f) => !/cpa|cvr|rate|value|roas|revenue|cost|spent/.test(text(f)) && (!f.data_type || String(f.data_type).toUpperCase() === "NUMERIC"));
    const whole = mine.filter((f) => !/click|view/.test(text(f)));
    const use = whole.length ? whole.slice(0, 1) : mine; // only "from clicks" + "from views" columns: add them up
    if (!use.length) return null;
    out.push(...use.map((f) => String(f.id)));
  }
  return out;
}
function tbrDynValue(row, id) {
  const d = row.dynamic_fields;
  if (Array.isArray(d)) { const f = d.find((x) => x && String(x.id) === id); if (f) return tbNum(f.value); }
  else if (d && typeof d === "object" && d[id] != null) return tbNum(d[id]);
  return row[id] != null ? tbNum(row[id]) : 0;
}
function tbrMetrics(r) {
  const x = tbMetrics(r);
  return { cost: x.spent, clicks: x.clicks, impressions: x.impressions, conversions: x.conversions, cpa: x.cpa, cpc: x.cpc, ctr: x.ctr };
}

async function taboolaWrite(env, conn, path, method, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await taboolaToken(env, conn, attempt > 0);
    const resp = await fetch(`${TABOOLA_BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (resp.status === 401 && attempt === 0) continue;
    if (!resp.ok) { const t = await resp.text().catch(() => ""); throw new Error(`taboola ${method} ${path} -> ${resp.status} ${t.slice(0, 120)}`); }
    return true;
  }
  throw new Error("taboola auth -> 401");
}

// "today" as the account sees it: Taboola reads report dates in the account's time zone, not in Brasília's
function tbAccountDay(a) {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: a.timezone || "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
  catch { return todayKeySaoPaulo(); }
}
// which trigger of a name rule the site reached: "clique", "impressão" or "" (whichever comes first blocks)
function tbrBlockTrigger(rule, m) {
  if (rule.minClicks > 0 && m.clicks >= rule.minClicks) return "clique";
  if (rule.minImpressions > 0 && m.impressions >= rule.minImpressions) return "impressão";
  return "";
}
// today's sites of an account, newest numbers first: the realtime report (minutes old), else the hourly one
async function tbrTodaySites(env, a) {
  const day = tbAccountDay(a);
  try { const rep = await taboolaRealtime(env, a, "realtime-campaign-summary", "by_site", day, null); if (rep && Array.isArray(rep.results)) return { rows: rep.results, live: true }; } catch (e) { /* hourly below */ }
  const rep = await taboolaReport(env, a.conn, a.id, "campaign-summary", "site_breakdown", { start_date: day, end_date: day });
  return { rows: (rep && rep.results) || [], live: false };
}
async function tbrHasRunning(env, a) {
  try { return await getCached(env, `tbr_running:${a.id}`, 300, async () => ({ n: ((await taboolaFetch(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/campaigns/`)).results || []).filter((c) => /^(RUNNING|DEPLETED)/.test(c.status || "")).length })).then((x) => x.n > 0); }
  catch { return true; } // could not tell: look at the sites anyway
}
// Block / release sites inside ONE campaign. Taboola's PATCH wants { publisher_targeting: { publishers: [...] } } (it refuses "type"/"value" there),
// and refuses a site that is already in the list (ADD) or is not in it (REMOVE): read the list first and send only what really changes.
async function tbCampaignSites(env, conn, acct, campaignId, keys, add, send) {
  const path = `/api/1.0/${encodeURIComponent(acct)}/campaigns/${encodeURIComponent(campaignId)}`;
  let cur = null;
  try { const c = await taboolaFetch(env, conn, path); const pt = c && c.publisher_targeting; cur = new Set(pt && Array.isArray(pt.value) ? pt.value.map((v) => String(v).toLowerCase()) : []); } catch (e) { cur = null; }
  const list = cur ? keys.filter((k) => (add ? !cur.has(String(k).toLowerCase()) : cur.has(String(k).toLowerCase()))) : keys;
  if (!list.length) return 0;
  await send(env, conn, path, "PATCH", { patch_operation: add ? "ADD" : "REMOVE", publisher_targeting: { publishers: list } });
  return list.length;
}
async function taboolaBlockedAtAccount(env, conn, acct) {
  try { const j = await taboolaFetch(env, conn, `/api/1.0/${encodeURIComponent(acct)}/block-publisher`); return new Set(((j && j.sites) || []).map((x) => String(x).toLowerCase())); }
  catch { return new Set(); }
}

// What would every enabled rule do right now? (pure reads; `state` filters what was already handled unless ignoreState)
async function planTaboolaRules(env, rules, state, ignoreState) {
  const advs = await taboolaAllAdvertisers(env);
  const today = todayKeySaoPaulo();
  const plan = [];
  let evaluated = 0;
  const active = rules.filter((r) => r.enabled);
  const blockRules = active.filter((r) => r.type === "block_pattern");
  const optRules = active.filter((r) => r.type === "site_optimize");
  const notes = new Set(), unread = new Set();
  const inScope = (r, a) => !r.accounts || !r.accounts.length || r.accounts.includes(a.id);
  const done = (k) => !ignoreState && state.done && state.done[k];
  const simmed = (k) => !ignoreState && state.sim && state.sim[k];
  // a block Taboola refused is tried again only after an hour (and not every minute, with a warning each time)
  const failing = (k) => !ignoreState && state.fail && state.fail[k] && Date.now() - state.fail[k] < 3600000;
  for (const a of advs) {
    const mine = blockRules.filter((r) => inScope(r, a));
    if (mine.length && (await tbrHasRunning(env, a))) {
      let got; try { got = await tbrTodaySites(env, a); } catch { continue; }
      // only the sites whose name a rule is after and that already showed up (a click or an impression).
      // The realtime report names a site by number + display name; a pasted list usually carries technical names,
      // and the block needs the technical name: both come from the account's publisher list (kept 6 h).
      let idx = null, idxOk = true;
      const pubs = async (needIds) => { try { idx = await tbrPublisherIndex(env, a, mine, needIds); idxOk = true; } catch (e) { idxOk = false; } };
      if (got.rows.some((r) => !r.site && r.site_id != null)) await pubs([]);
      const hits = [];
      for (const r of got.rows) {
        evaluated++;
        const num = r.site_id != null && r.site_id !== "" ? String(r.site_id) : "", tech = r.site ? String(r.site) : (idx && idx[num]) || "";
        if (!num && !tech) continue;
        const m = tbrMetrics(r);
        for (const rule of mine) {
          const prefix = tbrPatternHit(rule.patterns, [tech, r.site_name], rule.match), trigger = prefix ? tbrBlockTrigger(rule, m) : "";
          if (!trigger) continue;
          const key = `${rule.id}:${a.id}:${num || tech}`;
          if (!done(key) && !failing(key)) hits.push({ kind: "block_account", rule, account: a.id, accountName: a.name, conn: a.conn, siteId: tech, siteNum: num, site: r.site_name || tech || num, prefix, trigger, live: got.live, metrics: m, key, simulated: !!simmed(key) });
          break;
        }
      }
      if (hits.length) {
        if (hits.some((h) => !h.siteId)) { // matched by display name, number not in the kept list: read it again (at most once an hour)
          await pubs(hits.filter((h) => !h.siteId).map((h) => h.siteNum));
          for (const h of hits) {
            if (h.siteId) continue;
            if (idxOk && idx && idx[h.siteNum]) h.siteId = idx[h.siteNum];
            else if (idxOk) h.error = "Não achei esse site na lista de sites do Taboola para a conta, então não deu para bloquear por aqui.";
          }
        }
        const ready = hits.filter((h) => h.siteId || h.error); // list unreachable right now: tries again in the next minute
        const blocked = ready.some((h) => h.siteId) ? await taboolaBlockedAtAccount(env, a.conn, a.id) : new Set();
        for (const h of ready) if (!h.siteId || !blocked.has(h.siteId.toLowerCase())) plan.push(h);
      }
    }
    // a rule with money conditions belongs to one currency: it does not touch an account in another one
    const opts = optRules.filter((r) => inScope(r, a)).filter((r) => !(r.currency && a.currency && r.currency !== a.currency && r.conditions.some((c) => TBR_MONEY.indexOf(c.metric) !== -1)));
    if (opts.length) {
      const wantsSplit = opts.some((r) => r.conditions.some((c) => c.metric === "sales" || c.metric === "ic"));
      let conv = null; if (wantsSplit) { try { conv = await tbrConvRules(env, a); } catch { conv = null; } }
      let camps; try { camps = (await taboolaFetch(env, a.conn, `/api/1.0/${encodeURIComponent(a.id)}/campaigns/`)).results || []; } catch { continue; }
      const from = shiftDayKeySP(today, -29);
      for (const c of camps.filter((x) => x.status === "RUNNING")) {
        // said only for an account that is actually running something
        if (wantsSplit && (!conv || !conv.sale.length)) notes.add(`A conta ${a.name} não tem evento de compra ativo no pixel do Taboola: lá a regra não consegue ler Purchase e não age.`);
        let rows, saleCols = null, icCols = null; try {
          const rep = await getCached(env, `tbr_life2:${a.id}:${c.id}`, 240, () => taboolaReport(env, a.conn, a.id, "campaign-summary", "campaign_site_day_breakdown", { start_date: from, end_date: today, campaign: String(c.id), include_multi_conversions: "true" }));
          saleCols = conv ? tbrDynColumns(rep, conv.sale) : null; icCols = conv ? tbrDynColumns(rep, conv.ic) : null;
          const agg = new Map();
          for (const r of (rep && rep.results) || []) {
            const k = String(r.site || r.site_id); const cur = agg.get(k) || { site: r.site, site_id: r.site_id, site_name: r.site_name, spent: 0, clicks: 0, impressions: 0, cpa_actions_num: 0, sales: 0, ic: 0 };
            cur.spent += tbNum(r.spent); cur.clicks += tbNum(r.clicks); cur.impressions += tbNum(r.impressions); cur.cpa_actions_num += tbNum(r.cpa_actions_num);
            if (saleCols) for (const id of saleCols) cur.sales += tbrDynValue(r, id);
            if (icCols) for (const id of icCols) cur.ic += tbrDynValue(r, id);
            agg.set(k, cur);
          }
          rows = [...agg.values()];
        } catch { continue; }
        for (const r of rows) {
          evaluated++;
          const m = tbrMetrics(r), id = String(r.site || r.site_id || "");
          // sale / IC: the per-event column when Taboola sends it; else 0 only when it is certain (the event counts in the total and the total is 0); else unknown
          const split = (cols, sum, list) => cols ? sum : (conv && list.length && list.every((x) => x.total) && m.conversions === 0 ? 0 : null);
          m.sales = conv ? split(saleCols, r.sales, conv.sale) : null; m.ic = conv ? split(icCols, r.ic, conv.ic) : null;
          if (wantsSplit && conv && conv.sale.length && m.sales === null) unread.add(a.name);
          for (const rule of opts) {
            if (!tbrMatches(rule, m)) continue;
            const key = `${rule.id}:${a.id}:${c.id}:${id}`;
            if (done(key)) continue;
            plan.push({ kind: rule.action.type === "block_site" ? "block_campaign_site" : "notify", rule, account: a.id, accountName: a.name, currency: a.currency || null, conn: a.conn, campaignId: String(c.id), campaign: c.name, siteId: id, site: r.site_name || id, metrics: m, key, simulated: !!simmed(key) });
            break;
          }
        }
      }
    }
  }
  for (const n of unread) notes.add(`Na conta ${n} há sites em que o Taboola não mandou Purchase e Checkout separados: nesses a regra não age.`);
  return { plan, evaluated, mode: null, notes: [...notes] };
}

function shiftDayKeySP(key, delta) {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d)); dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

async function runTaboolaRules(env, opts) {
  const mode = await tbrMode(env);
  if (mode === "off") return { ran: false, reason: "off" };
  let rules = await tbrLoadRules(env);
  if (opts && opts.onlyRuleId) rules = rules.filter((r) => r.id === opts.onlyRuleId).map((r) => ({ ...r, enabled: true })); // manual run: works even when the rule is paused
  if (!rules.some((r) => r.enabled)) return { ran: false };
  if (!((await loadConnections(env)).taboola || []).length) return { ran: false };
  const stRaw = await env.COSTS_KV.get("taboola_rules_state");
  const state = stRaw ? JSON.parse(stRaw) : {};
  state.done = state.done || {}; state.sim = state.sim || {}; state.fail = state.fail || {};
  if (opts && opts.onlyRuleId) for (const k of Object.keys(state.fail)) if (k.startsWith(opts.onlyRuleId + ":")) delete state.fail[k]; // "run now" tries the refused ones again
  for (const k of Object.keys(state.fail)) if (Date.now() - state.fail[k] > 86400000) delete state.fail[k];
  const { plan, evaluated } = await planTaboolaRules(env, rules, state, false);
  if (!plan.length) return { ran: true, evaluated, actions: 0, mode };
  const logRaw = await env.COSTS_KV.get("taboola_rules_log");
  const log = logRaw ? JSON.parse(logRaw) : [];
  const lines = [];
  const blockedAdd = [];
  let fresh = plan.filter((p) => !(mode === "notify" && p.simulated));
  // account-level blocks go in one PATCH per account
  const byAcct = new Map();
  const failedKeys = new Set();
  for (const p of fresh.filter((x) => x.kind === "block_account")) {
    if (!p.siteId) { failedKeys.add(p.key); continue; }
    const l = byAcct.get(p.account) || []; l.push(p); byAcct.set(p.account, l);
  }
  if (mode === "on") {
    for (const [acct, list] of byAcct) {
      const block = (sites) => taboolaSend(env, list[0].conn, `/api/1.0/${encodeURIComponent(acct)}/block-publisher`, "PATCH", { patch_operation: "ADD", sites });
      const fail = (p, e) => { p.error = tbRefusedText(e).slice(0, 200); failedKeys.add(p.key); };
      try { await block(list.map((p) => p.siteId)); }
      catch (e) {
        if (e.status !== 400 || list.length === 1) { list.forEach((p) => fail(p, e)); continue; }
        for (const p of list.slice(0, 12)) { try { await block([p.siteId]); } catch (e1) { fail(p, e1); } }
        list.slice(12).forEach((p) => { p.later = true; }); // the rest goes in the next minute
      }
    }
    for (const p of fresh.filter((x) => x.kind === "block_campaign_site")) {
      try { await tbCampaignSites(env, p.conn, p.account, p.campaignId, [p.siteId], true, taboolaWrite); }
      catch (e) { p.error = String((e && e.message) || e).slice(0, 200); failedKeys.add(p.key); }
    }
  }
  fresh = fresh.filter((p) => !p.later);
  for (const p of fresh) {
    const failed = failedKeys.has(p.key);
    if (failed) state.fail[p.key] = Date.now();
    const verb = p.kind === "block_account" ? "bloquear na conta" : p.kind === "block_campaign_site" ? "bloquear na campanha" : "avisar";
    const entry = { at: Date.now(), ruleId: p.rule.id, ruleName: p.rule.name, kind: p.kind, account: p.accountName, campaign: p.campaign || null, site: p.site, siteId: p.siteId, metrics: p.metrics, trigger: p.trigger || null,
      result: failed ? "erro" : (mode === "on" ? "feito" : "simulado"), detail: failed ? p.error : (mode === "on" ? (p.kind === "notify" ? "aviso" : "site bloqueado") : "só aviso: teria feito — " + verb) };
    log.unshift(entry);
    if (!failed) { if (mode === "on") state.done[p.key] = Date.now(); else state.sim[p.key] = Date.now(); }
    if (p.kind === "block_account") blockedAdd.push({ ruleId: p.rule.id, siteId: p.siteId || p.siteNum || "", siteNum: p.siteNum || "", site: p.site, prefix: p.prefix || "", account: p.accountName, at: Date.now(), simulated: mode !== "on" && !failed, trigger: p.trigger || null, metrics: { clicks: p.metrics.clicks, impressions: p.metrics.impressions, cost: p.metrics.cost }, ...(failed ? { failed: true, error: p.error } : {}) });
    if (p.kind === "notify") lines.push((failed ? "NÃO bloqueou (veja o motivo na regra): " : mode === "on" ? (p.kind === "notify" ? "Aviso: " : "Bloqueado: ") : "Teria bloqueado: ") + p.site + " · " + p.accountName + (p.campaign ? " · " + p.campaign : "") + " (" + p.rule.name + ", " + (p.trigger ? "por " + p.trigger + ": " : "") + p.metrics.impressions + " impr., " + p.metrics.clicks + " cliques, $" + p.metrics.cost + ")");
  }
  if (blockedAdd.length) {
    const braw = await env.COSTS_KV.get("taboola_blocked");
    const all = braw ? JSON.parse(braw) : {};
    for (const b of blockedAdd) {
      const list = all[b.ruleId] || (all[b.ruleId] = []);
      const i = list.findIndex((x) => x.siteId === b.siteId && x.account === b.account);
      if (i >= 0) { if (!b.simulated) list[i] = b; } else list.unshift(b);
      if (list.length > 3000) list.length = 3000;
    }
    await env.COSTS_KV.put("taboola_blocked", JSON.stringify(all));
  }
  if (fresh.length) {
    await env.COSTS_KV.put("taboola_rules_state", JSON.stringify(state));
    await env.COSTS_KV.put("taboola_rules_log", JSON.stringify(log.slice(0, 200)));
    if (lines.length) await sendPush(env, "Taboola" + (mode === "notify" ? " (só aviso)" : "") + ": " + lines.length + (lines.length === 1 ? " site" : " sites"), lines.slice(0, 6).join("\n"), "rules");
  }
  return { ran: true, evaluated, actions: fresh.length, failed: fresh.filter((p) => failedKeys.has(p.key)).length, mode };
}


// block / unblock sources of one campaign: "block" = add to the blacklist, or take off the list when the campaign uses a whitelist ("only these")
async function mgidSetSourceBlocked(env, conn, camp, sids, blocked) {
  const cl = encodeURIComponent(conn.clientId), data = sids.map((x) => ({ sourceId: x })), base = `/account/${cl}/campaigns/${camp}/sources/filters`;
  const cur = await mgidSourceFilter(conn, camp);
  let action;
  if (blocked) {
    if (cur.filterType === "only") { await mgidFetch(conn, base + "/batch-delete", { method: "PATCH", body: { data } }); action = "removed_from_whitelist"; }
    else { await mgidFetch(conn, base, { method: "PATCH", body: { filterType: "except", data } }); action = "added_to_blacklist"; }
  } else {
    if (cur.filterType === "off") action = "nothing_to_do";
    else if (cur.filterType === "only") { await mgidFetch(conn, base, { method: "PATCH", body: { filterType: "only", data } }); action = "added_to_whitelist"; }
    else { await mgidFetch(conn, base + "/batch-delete", { method: "PATCH", body: { data } }); action = "removed_from_blacklist"; }
  }
  await env.COSTS_KV.put("mgid_ver", String(Date.now()));
  return { filterType: cur.filterType, action };
}

// ---- MGID rules: conditions per SITE inside a campaign (the sites of MGID play the role of NewsBreak's ad sets). Same engine modes as Taboola ----
// Mode (KV mgid_engine_mode): "off" | "notify" (default: only logs/warns what it WOULD do) | "on" (acts).
const MGR_METRICS = ["cost", "clicks", "impressions", "ic", "custoIc", "conversions", "cpa", "cpc", "ctr"];
async function mgrLoadRules(env) {
  const raw = await env.COSTS_KV.get("mgid_rules");
  if (!raw) return [];
  try { return JSON.parse(raw); } catch { return []; }
}
async function mgrMode(env) {
  const m = await env.COSTS_KV.get("mgid_engine_mode");
  return m === "on" || m === "off" ? m : "notify";
}
function mgrClean(b, existingId) {
  const name = String((b && b.name) || "").trim().slice(0, 120);
  if (!name) return { error: "name_required" };
  const rule = { id: existingId || String(b.id || crypto.randomUUID()).slice(0, 60), type: "site_optimize", name, enabled: b.enabled !== false, notify: b.notify !== false, accounts: [] };
  if (Array.isArray(b.accounts)) rule.accounts = b.accounts.slice(0, 20).map((x) => String(x).slice(0, 120));
  const conds = Array.isArray(b.conditions) ? b.conditions : [];
  if (!conds.length || conds.length > 8) return { error: "conditions_invalid" };
  rule.conditions = [];
  for (const c of conds) {
    if (!c || MGR_METRICS.indexOf(c.metric) === -1 || TBR_OPS.indexOf(c.op) === -1 || !isFinite(Number(c.value))) return { error: "condition_invalid" };
    rule.conditions.push({ metric: c.metric, op: c.op, value: Number(c.value), join: c.join === "or" ? "or" : "and" });
  }
  const act = b.action && b.action.type;
  if (TBR_ACTIONS.indexOf(act) === -1) return { error: "action_invalid" };
  rule.action = { type: act };
  return { rule };
}
function mgrMetrics(r) {
  const x = mgMetrics(r);
  return { cost: x.spent, clicks: x.clicks, impressions: x.impressions, ic: x.ic, custoIc: x.ic ? round2(x.spent / x.ic) : null, conversions: x.conversions, cpa: x.cpa, cpc: x.cpc, ctr: x.ctr };
}

// What would every enabled rule do right now? (reads only; `state` filters what was already handled unless ignoreState)
async function planMgidRules(env, rules, state, ignoreState) {
  const conns = await mgidConns(env);
  const today = todayKeySaoPaulo(), from = shiftDayKeySP(today, -29);
  const plan = []; let evaluated = 0;
  const active = rules.filter((r) => r.enabled);
  const done = (k) => !ignoreState && state.done && state.done[k];
  const simmed = (k) => !ignoreState && state.sim && state.sim[k];
  for (const conn of conns) {
    const mine = active.filter((r) => !r.accounts || !r.accounts.length || r.accounts.includes(conn.id));
    if (!mine.length) continue;
    let camps; try { camps = await mgidCampaigns(conn); } catch { continue; }
    for (const c of camps.filter((x) => x.running && !x.blockedByClient)) {
      let rows; try {
        rows = await getCached(env, `mgr_life:${conn.id}:${c.id}:${today}`, 240, async () => (await mgidReport(conn, from, today, ["source"], { campaigns: [c.id] })).map((r) => ({ name: String(r.source != null ? r.source : ""), m: mgrMetrics(r) })));
      } catch { continue; }
      const hits = [];
      for (const r of rows) {
        evaluated++;
        if (!r.name) continue;
        for (const rule of mine) {
          if (!tbrMatches(rule, r.m)) continue;
          const key = `${rule.id}:${conn.id}:${c.id}:${r.name.toLowerCase()}`;
          if (done(key)) continue;
          hits.push({ rule, r, key }); break;
        }
      }
      if (!hits.length) continue;
      // the codes behind the names and what the campaign filter already blocks (only when something matched)
      let ids = null, flt = null; try { [ids, flt] = await Promise.all([mgidSourceIds(conn, c.id, from, today), mgidSourceFilter(conn, c.id)]); } catch { /* acts without the code: reported as an error */ }
      for (const h of hits) {
        const sid = ids ? ids.get(h.r.name.trim().toLowerCase()) : undefined;
        const already = sid != null && flt && (flt.filterType === "except" ? flt.ids.has(sid) : flt.filterType === "only" ? !flt.ids.has(sid) : false);
        if (already) continue;
        plan.push({ kind: h.rule.action.type === "block_site" ? "block_campaign_site" : "notify", rule: h.rule, conn, account: conn.id, accountName: conn.name, campaignId: String(c.id), campaign: c.name, siteId: sid != null ? sid : null, site: h.r.name, metrics: h.r.m, key: h.key, simulated: !!simmed(h.key) });
      }
    }
  }
  return { plan, evaluated };
}

async function runMgidRules(env, opts) {
  const mode = await mgrMode(env);
  if (mode === "off") return { ran: false, reason: "off" };
  let rules = await mgrLoadRules(env);
  if (opts && opts.onlyRuleId) rules = rules.filter((r) => r.id === opts.onlyRuleId).map((r) => ({ ...r, enabled: true })); // manual run: works even when the rule is paused
  if (!rules.some((r) => r.enabled)) return { ran: false };
  if (!(await mgidConns(env)).length) return { ran: false };
  const stRaw = await env.COSTS_KV.get("mgid_rules_state");
  const state = stRaw ? JSON.parse(stRaw) : {};
  state.done = state.done || {}; state.sim = state.sim || {};
  const { plan, evaluated } = await planMgidRules(env, rules, state, false);
  if (!plan.length) return { ran: true, evaluated, actions: 0, mode };
  const logRaw = await env.COSTS_KV.get("mgid_rules_log");
  const log = logRaw ? JSON.parse(logRaw) : [];
  const lines = [];
  const fresh = plan.filter((p) => !(mode === "notify" && p.simulated));
  const failedKeys = new Set();
  if (mode === "on") {
    // one write per campaign
    const byCamp = new Map();
    for (const p of fresh.filter((x) => x.kind === "block_campaign_site")) {
      if (p.siteId == null) { p.error = "não achei o código do site no MGID"; failedKeys.add(p.key); continue; }
      const k = p.conn.id + ":" + p.campaignId; const l = byCamp.get(k) || []; l.push(p); byCamp.set(k, l);
    }
    for (const list of byCamp.values()) {
      try { await mgidSetSourceBlocked(env, list[0].conn, list[0].campaignId, [...new Set(list.map((p) => p.siteId))], true); }
      catch (e) { list.forEach((p) => { p.error = String((e && e.message) || e).slice(0, 200); failedKeys.add(p.key); }); }
    }
  }
  for (const p of fresh) {
    const failed = failedKeys.has(p.key);
    const entry = { at: Date.now(), ruleId: p.rule.id, ruleName: p.rule.name, kind: p.kind, account: p.accountName, campaign: p.campaign, site: p.site, siteId: p.siteId, metrics: p.metrics,
      result: failed ? "erro" : (mode === "on" ? "feito" : "simulado"), detail: failed ? p.error : (mode === "on" ? (p.kind === "notify" ? "aviso" : "site bloqueado") : "só aviso: teria " + (p.kind === "notify" ? "avisado" : "bloqueado na campanha")) };
    log.unshift(entry);
    if (!failed) { if (mode === "on") state.done[p.key] = Date.now(); else state.sim[p.key] = Date.now(); }
    if (p.rule.notify !== false || p.kind === "notify" || failed) lines.push((failed ? "FALHOU: " : mode === "on" ? (p.kind === "notify" ? "Aviso: " : "Bloqueado: ") : "Teria bloqueado: ") + p.site + " · " + p.campaign + " (" + p.rule.name + ", " + p.metrics.clicks + " cliques, $" + Number(p.metrics.cost).toFixed(2) + ")");
  }
  if (fresh.length) {
    await env.COSTS_KV.put("mgid_rules_state", JSON.stringify(state));
    await env.COSTS_KV.put("mgid_rules_log", JSON.stringify(log.slice(0, 200)));
    if (lines.length) await sendPush(env, "MGID" + (mode === "notify" ? " (só aviso)" : "") + ": " + lines.length + (lines.length === 1 ? " site" : " sites"), lines.slice(0, 6).join("\n"), "rules");
  }
  return { ran: true, evaluated, actions: fresh.length, mode };
}


// ---- Ranking: daily per-ad snapshots (KV rk:<day>), joined with ad identity (rk_meta) and a campaign->niche map ----
const RK_RANGES = { "7": 7, "30": 30, "all": 100000 };

// Two headlines are "the same" when they only differ in case, spacing or punctuation/symbols (#, !, ?, ..., quotes, dashes...).
// Apostrophes are dropped (Don't = Dont); any other symbol counts as a space.
function rkNormHeadline(h) {
  let t = String(h || "").normalize("NFKC").toLowerCase();
  t = t.replace(/['\u2018\u2019\u201a\u201b`\u00b4]/g, "");
  t = t.replace(/[^\p{L}\p{N}\s]/gu, " ");
  return t.replace(/\s+/g, " ").trim();
}

function rkDayOf(d) {
  if (d == null) return null;
  if (typeof d === "string") {
    if (/^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
    if (/^\d{8}$/.test(d)) return d.slice(0, 4) + "-" + d.slice(4, 6) + "-" + d.slice(6, 8);
    const n = Number(d); if (!isFinite(n)) return null; d = n;
  }
  if (typeof d === "number") {
    const ms = d < 1e11 ? d * 1000 : d;
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  }
  return null;
}

async function rkNicheCodes(env) {
  const list = await loadNiches(env);
  const out = new Set();
  for (const n of list || []) {
    const parts = String(n).split("/");
    if (parts.length === 1 && SOURCE_ROOTS.indexOf(parts[0].toUpperCase()) === -1) out.add(parts[0].toUpperCase());
    else if (parts.length === 2 && SOURCE_ROOTS.indexOf(parts[0].toUpperCase()) !== -1) out.add(parts[1].toUpperCase());
  }
  return out;
}

async function rkListDays(env) {
  const days = [];
  let cursor;
  do {
    const r = await env.COSTS_KV.list({ prefix: "rk:", cursor });
    for (const k of r.keys) days.push(k.name.slice(3));
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return days.sort();
}

async function rkStoreDay(env, day, adsMap) {
  const raw = await env.COSTS_KV.get("rk:" + day);
  let rec = { ads: {} };
  if (raw) { try { rec = JSON.parse(raw); if (!rec.ads) rec.ads = {}; } catch {} }
  Object.assign(rec.ads, adsMap);
  rec.at = Date.now();
  await env.COSTS_KV.put("rk:" + day, JSON.stringify(rec));
}

// Daily cost per ad account (ac:<day>), the base of the Saldo screen for accounts the old data.json sync does not know.
async function rkStoreAc(env, day, accounts) {
  const raw = await env.COSTS_KV.get("ac:" + day);
  let rec = { accounts: {} };
  if (raw) { try { rec = JSON.parse(raw); if (!rec.accounts) rec.accounts = {}; } catch {} }
  Object.assign(rec.accounts, accounts);
  await env.COSTS_KV.put("ac:" + day, JSON.stringify(rec));
}

async function computeSaldoCosts(env) {
  const days = [];
  let cursor;
  do {
    const r = await env.COSTS_KV.list({ prefix: "ac:", cursor });
    for (const k of r.keys) days.push(k.name.slice(3));
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  days.sort();
  const subs = {};
  for (let i = 0; i < days.length; i += 40) {
    const chunk = days.slice(i, i + 40);
    const recs = await Promise.all(chunk.map((d) => env.COSTS_KV.get("ac:" + d)));
    recs.forEach((raw, j) => {
      if (!raw) return;
      let rec; try { rec = JSON.parse(raw); } catch { return; }
      for (const [id, v] of Object.entries(rec.accounts || {})) {
        const sub = subs[id] = subs[id] || { name: "", accountKey: v.k, costByDate: {} };
        sub.costByDate[chunk[j]] = v.c;
        if (v.n && v.n !== id) sub.name = v.n;
        if (v.k) sub.accountKey = v.k;
      }
    });
  }
  return { subAccounts: subs, days: days.length, generatedAt: new Date().toISOString() };
}

function weekdaySP() {
  const [y, m, d] = todayKeySaoPaulo().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// Balance alert rules (free to edit in the Saldo tab). Until the first save, the two old fixed rules apply.
const BAL_DEFAULT_RULES = [
  { id: "low", name: "Saldo baixo", enabled: true, threshold: 300, accountIds: [], weekdays: [] },
  { id: "friday", name: "Sexta-feira", enabled: true, threshold: 500, accountIds: [], weekdays: [5] },
];
async function loadBalanceRules(env) {
  const raw = await env.COSTS_KV.get("balance_rules");
  if (!raw) return BAL_DEFAULT_RULES;
  try { return JSON.parse(raw); } catch { return BAL_DEFAULT_RULES; }
}
function cleanBalanceRule(b, existingId) {
  const name = String((b && b.name) || "").trim().slice(0, 60);
  const threshold = Number(b && b.threshold);
  if (!name) return { error: "name_required" };
  if (!isFinite(threshold) || threshold < 0 || threshold > 1000000) return { error: "threshold_invalid" };
  const accountIds = Array.isArray(b.accountIds) ? b.accountIds.map(String).filter(Boolean).slice(0, 200) : [];
  const weekdays = Array.isArray(b.weekdays) ? [...new Set(b.weekdays.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))] : [];
  return { rule: { id: existingId || String(b.id || crypto.randomUUID()).slice(0, 60), name, enabled: b.enabled !== false, threshold, accountIds, weekdays } };
}
// the strictest applicable rule for one account today: the highest threshold among enabled rules that cover it
function balanceRuleFor(rules, accountId, weekday) {
  let best = null;
  for (const r of rules || []) {
    if (r.enabled === false) continue;
    if (r.accountIds && r.accountIds.length && r.accountIds.indexOf(accountId) === -1) continue;
    if (r.weekdays && r.weekdays.length && r.weekdays.indexOf(weekday) === -1) continue;
    if (!best || r.threshold > best.threshold) best = r;
  }
  return best;
}

// Low balance (deposits minus spend since the first deposit; 300, or 500 on Fridays) -> phone, once, then a reminder every 6h while it lasts.
// ---- Sale alerts: NewsBreak itself counts the conversion (the tracker, if any, reports it to NB), so the live snapshot is the source.
// Every minute compares each AD SET's "today" sales with the highest count already announced today; only a higher count is a new sale.
// (The realtime report sometimes drops a row for a minute or two and then brings it back: the highest count seen is kept per day, so that
// is never announced twice.) The message carries the ad set name, which holds the ad number and the campaign structure.
async function pushSaleAlerts(env, data) {
  const today = todayKeySaoPaulo();
  let seen = null;
  try { seen = JSON.parse((await env.COSTS_KV.get("sales_seen")) || "null"); } catch {}
  const firstRun = !seen || typeof seen.day !== "string";
  const prev = !firstRun && seen.day === today ? seen.s || {} : {};
  const next = { day: today, s: { ...prev } }, fresh = [];
  for (const c of (data.campaigns || [])) {
    for (const st of c.adSets || []) {
      const n = Number(st.todayVenda) || 0;
      if (!n) continue;
      const before = Number(prev[st.id]) || 0;
      if (n > before) { next.s[st.id] = n; if (!firstRun) fresh.push({ c, st, add: n - before, n }); }
    }
  }
  await env.COSTS_KV.put("sales_seen", JSON.stringify(next));
  if (!fresh.length) return { sent: 0 };
  if (!(await pushTargets(env, "sales")).length) return { sent: 0 };
  const total = fresh.reduce((x, f) => x + f.add, 0);
  const line = (f) => {
    const acc = String(f.c.adAccountName || f.c.accountKey || "").replace(/^\[[^\]]*\]\s*/, "");
    const cpa = Number(f.st.todayCpa) > 0 ? " · CPA $" + Number(f.st.todayCpa).toFixed(2) : "";
    return f.st.name + "\n" + acc + " · hoje " + f.n + (f.add > 1 ? " (+" + f.add + ")" : "") + cpa;
  };
  const r = await sendPush(env, total > 1 ? "💰 " + total + " vendas" : "💰 Venda", fresh.slice(0, 5).map(line).join("\n\n") + (fresh.length > 5 ? "\n\n+" + (fresh.length - 5) + " conjuntos" : ""), "sales");
  return { sent: r.ok ? total : 0 };
}

async function pushBalanceAlerts(env) {
  if (!(await pushTargets(env, "balance")).length) return { sent: 0 };
  const topups = await loadTopups(env);
  if (!topups.length) return { sent: 0 };
  const subs = (await computeSaldoCosts(env)).subAccounts;
  const settings = await loadAccountSettings(env), today = todayKeySaoPaulo();
  const rules = await loadBalanceRules(env), weekday = weekdaySP();
  const byAcc = {};
  for (const t of topups) (byAcc[t.accountId] = byAcc[t.accountId] || []).push(t);
  const alerts = [];
  for (const [id, list] of Object.entries(byAcc)) {
    const sub = subs[id];
    if (!sub || !accountVisible(settings, sub.accountKey, today)) continue;
    const earliest = list.map((t) => t.date).sort()[0];
    const spent = Object.entries(sub.costByDate).filter(([d]) => d >= earliest).reduce((a, [, c]) => a + (c || 0), 0);
    const balance = list.reduce((a, t) => a + t.amount, 0) - spent;
    const rule = balanceRuleFor(rules, id, weekday);
    if (rule && balance <= rule.threshold) alerts.push({ id, name: list[0].accountName || sub.name || id, balance: round2(balance), threshold: rule.threshold, rule: rule.name });
  }
  const repeatMs = 6 * 60 * 60 * 1000, now = Date.now();
  const raw = await env.COSTS_KV.get("push_state_bal");
  const state = raw ? JSON.parse(raw) : {};
  const next = {}, fresh = [], again = [];
  for (const a of alerts) {
    const prev = state[a.id];
    if (!prev) { fresh.push(a); next[a.id] = { last: now }; }
    else if (now - prev.last >= repeatMs) { again.push(a); next[a.id] = { last: now }; }
    else next[a.id] = prev;
  }
  const line = (a) => a.name + " — saldo $" + a.balance + " (abaixo de $" + a.threshold + ")";
  let sent = 0;
  if (fresh.length) {
    const r = await sendPush(env, "Saldo baixo" + (fresh.length > 1 ? " (" + fresh.length + " contas)" : ""), fresh.slice(0, 6).map(line).join("\n"), "balance");
    if (r.ok) sent += fresh.length; else fresh.forEach((a) => { delete next[a.id]; });
  }
  if (again.length) {
    const r = await sendPush(env, "Saldo ainda baixo" + (again.length > 1 ? " (" + again.length + ")" : ""), again.slice(0, 6).map(line).join("\n"), "balance");
    if (r.ok) sent += again.length; else again.forEach((a) => { next[a.id] = state[a.id]; });
  }
  await env.COSTS_KV.put("push_state_bal", JSON.stringify(next));
  return { sent };
}

// opts: { backfill, yesterday }. Never throws for one failed account; reports it in the diagnostics.
async function rkRefresh(env, opts) {
  opts = opts || {};
  const diag = { rows: 0, failed: [], days: [], mode: opts.backfill ? "backfill" : "refresh" };
  const tokens = await getAllTokens(env, opts.backfill ? undefined : { visibleOnly: true });
  const today = todayKeySaoPaulo(), yesterday = shiftDayKeySP(today, -1);
  const perDay = {}, acDay = {};
  const putAc = (day, r, key) => {
    if (!day || !r.adAccountId) return;
    (acDay[day] = acDay[day] || {})[r.adAccountId] = { c: round2((r.costDecimal || 0) / 100), n: r.adAccount || "", k: key };
  };
  const put = (day, r) => {
    if (!day || !r.adId) return;
    const d = nbRowToDoc(r);
    (perDay[day] = perDay[day] || {})[r.adId] = [d.cost, d.ic, d.venda, d.faturamento, d.click, d.impression];
  };
  await Promise.all(tokens.map(async ([key, token]) => {
    try {
      if (opts.backfill) {
        const rows = await nbFetchReport(token, "LAST_30_DAYS", ["DATE", "AD"], ["IMPRESSION"]);
        diag.rows += rows.length;
        if (rows.length && !diag.sample) diag.sample = { date: rows[0].date, keys: Object.keys(rows[0]).slice(0, 12) };
        for (const r of rows) put(rkDayOf(r.date), r);
        try { for (const r of await nbFetchReport(token, "LAST_30_DAYS", ["DATE", "AD_ACCOUNT"], [])) putAc(rkDayOf(r.date), r, key); } catch {}
      } else {
        const rows = await nbFetchReport(token, "TODAY", ["AD"], ["IMPRESSION"]);
        diag.rows += rows.length;
        for (const r of rows) put(today, r);
        if (opts.yesterday) { for (const r of await nbFetchReport(token, "YESTERDAY", ["AD"], ["IMPRESSION"])) put(yesterday, r); }
        try {
          for (const r of await nbFetchReport(token, "TODAY", ["AD_ACCOUNT"], [])) putAc(today, r, key);
          if (opts.yesterday) for (const r of await nbFetchReport(token, "YESTERDAY", ["AD_ACCOUNT"], [])) putAc(yesterday, r, key);
        } catch {}
      }
    } catch (e) { diag.failed.push(key + ": " + String((e && e.message) || e).slice(0, 80)); }
  }));
  for (const day of Object.keys(perDay)) { await rkStoreDay(env, day, perDay[day]); diag.days.push(day); }
  for (const day of Object.keys(acDay)) await rkStoreAc(env, day, acDay[day]);
  if (opts.backfill && Object.keys(acDay).length) await env.COSTS_KV.put("ac_backfilled", String(Date.now()));
  // ad identity (number, headline, thumbnail, campaign) comes from the live snapshot; kept even after an ad is deleted
  try {
    const rawLive = await env.COSTS_KV.get("live_campanhas");
    const live = rawLive && JSON.parse(rawLive).data;
    if (live && live.campaigns) {
      const mraw = await env.COSTS_KV.get("rk_meta");
      const meta = mraw ? JSON.parse(mraw) : {};
      for (const c of live.campaigns) for (const a of c.adSets || []) for (const ad of a.ads || []) {
        meta[ad.id] = { k: c.accountKey, c: c.id, cn: c.name, an: c.adAccountName, n: ad.name, h: ad.headline || "", t: ad.assetUrl || "", ty: ad.creativeType || "" };
      }
      await env.COSTS_KV.put("rk_meta", JSON.stringify(meta));
    }
  } catch (e) { diag.metaError = String((e && e.message) || e).slice(0, 80); }
  // contas com token quebrado sempre falham; basta uma conta ter dado certo pra não repetir a importação
  if (opts.backfill && diag.days.length) await env.COSTS_KV.put("rk_backfilled", String(Date.now()));
  return diag;
}

async function rkLoadNicheMap(env) {
  const raw = await env.COSTS_KV.get("rk_niche_map");
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

function rkAddTotals(t, a) {
  t.cost += a[0]; t.ic += a[1]; t.venda += a[2]; t.fat += a[3]; t.click += a[4]; t.impr += a[5];
}
function rkTotals() { return { cost: 0, ic: 0, venda: 0, fat: 0, click: 0, impr: 0 }; }
function rkFinish(t) {
  return { ic: t.ic, venda: t.venda, click: t.click, impr: t.impr, cost: round2(t.cost), fat: round2(t.fat), lucro: round2(t.fat - t.cost), cpa: t.venda ? round2(t.cost / t.venda) : null, roas: t.cost ? round4(t.fat / t.cost) : null };
}

async function computeRank(env, daysKey) {
  const limit = RK_RANGES[daysKey] || 30;
  let allDays = await rkListDays(env);
  const days = allDays.slice(-limit);
  const sums = {};
  for (let i = 0; i < days.length; i += 40) {
    const chunk = days.slice(i, i + 40);
    const recs = await Promise.all(chunk.map((d) => env.COSTS_KV.get("rk:" + d)));
    for (const raw of recs) {
      if (!raw) continue;
      let rec; try { rec = JSON.parse(raw); } catch { continue; }
      for (const [adId, arr] of Object.entries(rec.ads || {})) { rkAddTotals(sums[adId] = sums[adId] || rkTotals(), arr); }
    }
  }
  const mraw = await env.COSTS_KV.get("rk_meta");
  const meta = mraw ? JSON.parse(mraw) : {};
  const nicheMap = await rkLoadNicheMap(env);
  const codes = await rkNicheCodes(env);
  let defNiche = String((await env.COSTS_KV.get("rk_default_niche")) || "").toUpperCase();
  if (!codes.has(defNiche)) defNiche = "";
  // order: niche in the campaign name -> niche marked by hand for that campaign -> the system's default niche (old campaigns)
  const nicheOf = (m) => {
    if (!m) return "";
    const byName = String(m.cn || "").split(" - ")[0].trim().toUpperCase();
    if (codes.has(byName)) return byName;
    return nicheMap[m.c] || defNiche;
  };
  const ads = {}, heads = {}, niches = {}, camps = {}, accounts = {};
  let total = rkTotals();
  for (const [adId, t] of Object.entries(sums)) {
    if (!t.cost && !t.venda && !t.ic) continue;
    const m = meta[adId];
    const niche = nicheOf(m);
    const num = m && /^\d{1,6}$/.test(String(m.n || "").trim()) ? String(m.n).trim() : "";
    const gkey = num ? (niche || "?") + "|" + num : "id|" + adId;
    const g = ads[gkey] = ads[gkey] || { key: gkey, niche, num, name: m ? m.n : "", headline: "", thumb: "", type: "", ids: 0, campaigns: new Set(), camps: {}, _best: -1, ...rkTotals() };
    rkAddTotals(g, [t.cost, t.ic, t.venda, t.fat, t.click, t.impr]);
    g.ids++;
    if (m) {
      g.campaigns.add(m.c);
      const cc = g.camps[m.c] = g.camps[m.c] || { id: m.c, name: m.cn, cost: 0, venda: 0 };
      cc.cost += t.cost; cc.venda += t.venda;
      if (t.cost > g._best) { g._best = t.cost; g.headline = m.h || g.headline; g.thumb = m.t || g.thumb; g.type = m.ty || g.type; }
    }
    // headlines (all niches together; the niches it ran in are listed)
    const hn = m ? rkNormHeadline(m.h) : "";
    if (hn) {
      const h = heads[hn] = heads[hn] || { key: hn, text: "", _best: -1, niches: new Set(), adKeys: new Set(), campaigns: new Set(), perNiche: {}, adMap: {}, ...rkTotals() };
      rkAddTotals(h, [t.cost, t.ic, t.venda, t.fat, t.click, t.impr]);
      h.adKeys.add(gkey); h.campaigns.add(m.c); h.niches.add(niche || "");
      const ha = h.adMap[gkey] = h.adMap[gkey] || { key: gkey, num, niche, cost: 0, venda: 0 };
      ha.cost += t.cost; ha.venda += t.venda;
      if (t.cost > h._best) { h._best = t.cost; h.text = m.h; }
      const pn = h.perNiche[niche || ""] = h.perNiche[niche || ""] || rkTotals();
      rkAddTotals(pn, [t.cost, t.ic, t.venda, t.fat, t.click, t.impr]);
    }
    const nk = niche || "";
    const n = niches[nk] = niches[nk] || { niche: nk, adKeys: new Set(), campaigns: new Set(), ...rkTotals() };
    rkAddTotals(n, [t.cost, t.ic, t.venda, t.fat, t.click, t.impr]); n.adKeys.add(gkey); if (m) n.campaigns.add(m.c);
    if (m) {
      const ak = (m.k || "?") + "|" + niche;
      const ac = accounts[ak] = accounts[ak] || { account: m.k || "?", niche, name: m.an || m.k || "?", ...rkTotals() };
      rkAddTotals(ac, [t.cost, t.ic, t.venda, t.fat, t.click, t.impr]);
      if (!niche) {
        const c = camps[m.c] = camps[m.c] || { id: m.c, name: m.cn, accountKey: ak, account: m.an || ak, ...rkTotals() };
        rkAddTotals(c, [t.cost, t.ic, t.venda, t.fat, t.click, t.impr]);
      }
    }
    rkAddTotals(total, [t.cost, t.ic, t.venda, t.fat, t.click, t.impr]);
  }
  const out = (g, extra) => ({ ...rkFinish(g), ...extra });
  return {
    days: days.length, from: days[0] || null, to: days[days.length - 1] || null, range: daysKey,
    sources: [out(total, { source: "newsbreak", label: "NewsBreak" })],
    niches: Object.values(niches).map((n) => out(n, { niche: n.niche, ads: n.adKeys.size, campaigns: n.campaigns.size })),
    ads: Object.values(ads).map((g) => out(g, { key: g.key, niche: g.niche, num: g.num, name: g.name, headline: g.headline, thumb: g.thumb, type: g.type, campaigns: g.campaigns.size, campaignsList: Object.values(g.camps).sort((a, b) => b.cost - a.cost).slice(0, 10).map((c) => ({ id: c.id, name: c.name, cost: round2(c.cost), venda: c.venda })) })),
    headlines: Object.values(heads).map((h) => out(h, { key: h.key, text: h.text, niches: [...h.niches], ads: h.adKeys.size, campaigns: h.campaigns.size, adList: Object.values(h.adMap).sort((a, b) => b.venda - a.venda || b.cost - a.cost).slice(0, 8).map((a) => ({ key: a.key, num: a.num, niche: a.niche, cost: round2(a.cost), venda: a.venda })), byNiche: Object.fromEntries(Object.entries(h.perNiche).map(([k, v]) => [k, rkFinish(v)])) })),
    accounts: Object.values(accounts).map((a) => out(a, { account: a.account, name: a.name, niche: a.niche })),
    unassigned: Object.values(camps).map((c) => out(c, { id: c.id, name: c.name, accountKey: c.accountKey, account: c.account })).sort((a, b) => b.cost - a.cost),
    defaultNiche: defNiche,
    generatedAt: new Date().toISOString(),
  };
}


// ================= Activity log: actions and errors, kept 30 days =================
// Every event is its OWN key ("log:YYYY-MM-DD:<time>-<rand>", Brasília day) with the event stored in the key's metadata, so two events that happen at
// the same moment can never overwrite each other and reading a day is a single list call. Only things that CHANGE something and things that FAIL
// are recorded; routine reads and notifications are not. Tokens, keys and message texts are never written.
const LOG_DAYS = 30;
function logDayKey(ts) { return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts)); }
function logClip(v, n) { return v == null ? "" : String(v).replace(/\s+/g, " ").trim().slice(0, n || 200); }
async function logEvents(env, evs) {
  try {
    const list = (Array.isArray(evs) ? evs : [evs]).filter(Boolean);
    await Promise.all(list.map(async (ev) => {
      const ts = ev.ts || Date.now();
      const rec = { ts, src: ev.src || "painel", type: ev.type || "config", label: logClip(ev.label, 90), item: logClip(ev.item, 130), account: logClip(ev.account, 60), detail: logClip(ev.detail, 230), ok: ev.ok !== false };
      if (!rec.ok && ev.err) rec.err = logClip(ev.err, 200);
      // KV metadata is limited to 1024 bytes: trim the longest free-text field until it fits
      for (const f of ["detail", "err", "item"]) { while (new TextEncoder().encode(JSON.stringify(rec)).length > 950 && rec[f] && rec[f].length > 20) rec[f] = rec[f].slice(0, Math.floor(rec[f].length * 0.8)) + "…"; }
      rec.id = crypto.randomUUID().slice(0, 8);
      const key = "log:" + logDayKey(ts) + ":" + String(ts).padStart(14, "0") + "-" + rec.id;
      await env.COSTS_KV.put(key, "1", { metadata: rec, expirationTtl: (LOG_DAYS + 1) * 86400 });
    }));
  } catch { /* the log must never break the action that is being logged */ }
}
async function logReadDay(env, day) {
  const out = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const r = await env.COSTS_KV.list({ prefix: "log:" + day + ":", cursor, limit: 1000 });
    for (const k of r.keys) if (k.metadata) out.push(k.metadata);
    if (r.list_complete) break;
    cursor = r.cursor;
  }
  return out;
}
// The same error repeating every minute is written once per 10 minutes.
async function logErrorOnce(env, sig, ev) {
  try {
    let st = {}; try { st = JSON.parse((await env.COSTS_KV.get("log_state")) || "{}"); } catch {}
    const now = Date.now(), errs = st.errs || {};
    if (errs[sig] && now - errs[sig] < 10 * 60 * 1000) return;
    errs[sig] = now;
    for (const k of Object.keys(errs)) if (now - errs[k] > 3600 * 1000) delete errs[k];
    st.errs = errs;
    await env.COSTS_KV.put("log_state", JSON.stringify(st));
    await logEvents(env, { ...ev, ok: false });
  } catch {}
}
async function logSnapshot(env) {
  try {
    const good = JSON.parse((await env.COSTS_KV.get("live_last_good")) || "null");
    if (good && Array.isArray(good.campaigns)) return good.campaigns;
    const live = JSON.parse((await env.COSTS_KV.get("live_campanhas")) || "null");
    return (live && live.data && live.data.campaigns) || [];
  } catch { return []; }
}
function logFind(camps, id) {
  id = String(id || "");
  for (const c of camps) {
    const acc = c.adAccountName || c.accountKey;
    if (c.id === id) return { kind: "campaign", name: c.name, account: acc, budget: c.activeBudget };
    for (const st of c.adSets || []) {
      if (st.id === id) return { kind: "adset", name: st.name, account: acc, budget: st.budget, campaign: c.name };
      for (const ad of st.ads || []) if (ad.id === id) return { kind: "ad", name: ad.name, account: acc, adset: st.name };
    }
  }
  return null;
}
const LOG_KIND = { campaign: "campanha", adset: "conjunto", ad: "anúncio" };
function logBrt(epoch) {
  const n = Number(epoch);
  if (!isFinite(n) || n <= 0) return "";
  if (n > 2100000000) return "sem término";
  const d = new Date(n * 1000);
  const day = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "short", day: "2-digit", month: "2-digit" }).format(d).replace(".", "");
  const hm = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  return day + " " + hm + " BRT";
}
// Routes that only read, preview or test (POST but harmless) or that are view preferences: never logged as actions.
const LOG_SKIP = [/^\/cc-history/, /^\/nb\/ads-detail$/, /^\/nb\/upload-asset$/, /^\/rules\/preview$/, /^\/mgid\/rules\/preview$/, /^\/connections\/test$/, /^\/integrations\/test$/, /^\/push\/test$/, /^\/push-test$/, /^\/col-presets/, /^\/log/, /preview$/];
const LOG_AD_FIELDS = { headline: "título", description: "descrição", brandName: "marca", assetUrl: "criativo", imageUrl: "criativo", videoUrl: "criativo", clickThroughUrl: "link", callToAction: "botão", logoUrl: "logo" };
// Turns a write request into one readable event (or null = not worth logging when it worked).
function describeAction(method, path, body, camps, rj, ok) {
  const b = body && typeof body === "object" ? body : {};
  const ent = b.id ? logFind(camps, b.id) : null;
  const acct = ent ? ent.account : (b.accountKey || "");
  const kindWord = (k) => LOG_KIND[k] || "item";
  if (path === "/nb/entity-status") { const k = ent ? ent.kind : b.entityType; return { type: "campanhas", label: (b.status === "ON" ? "Ativou " : "Pausou ") + kindWord(k), item: ent ? ent.name : b.id, account: acct }; }
  if (path === "/nb/entity-delete") { const k = ent ? ent.kind : b.entityType; return { type: "campanhas", label: "Excluiu " + kindWord(k), item: ent ? ent.name : b.id, account: acct }; }
  if (path === "/nb/rename") { const k = ent ? ent.kind : b.entityType; return { type: "campanhas", label: "Renomeou " + kindWord(k), item: b.name, account: acct, detail: ent ? "antes: " + ent.name : "" }; }
  if (path === "/nb/adset-budget") { const nv = Number(b.budget); return { type: "campanhas", label: "Mudou o orçamento do conjunto", item: ent ? ent.name : b.id, account: acct, detail: (ent && ent.budget != null ? "US$" + ent.budget + " → " : "→ ") + "US$" + (isFinite(nv) ? nv : "?") }; }
  if (path === "/nb/adset-schedule") return { type: "campanhas", label: "Mudou o término do conjunto", item: ent ? ent.name : b.id, account: acct, detail: logBrt(b.endTime == null ? 2146878847 : b.endTime) || "" };
  if (path === "/nb/ad-update") { const f = Object.keys(b.fields || {}).map((k) => LOG_AD_FIELDS[k] || k); return { type: "campanhas", label: "Editou o anúncio", item: ent ? ent.name : b.id, account: acct, detail: [...new Set(f)].join(", ") }; }
  if (path === "/nb/campaign") return { type: "campanhas", label: "Criou a campanha", item: b.name, account: acct };
  if (path === "/nb/adset") { const bud = Number(b.budget); return { type: "campanhas", label: "Criou o conjunto", item: b.name, account: acct, detail: "início " + (logBrt(b.startTime) || "?") + " · fim " + (logBrt(b.endTime) || "?") + (isFinite(bud) && bud > 0 ? " · US$" + (bud >= 1000 ? bud / 100 : bud) + "/dia" : "") }; }
  if (path === "/nb/ad") return ok ? ((rj && rj.ad && rj.ad.via === "ad-manager") ? { type: "campanhas", label: "Criou o anúncio (pelo Ad Manager, com URL de produto)", item: b.name || "", account: acct } : null) : { type: "campanhas", label: "Criar anúncio", item: b.name || "", account: acct };
  if (path === "/rej-ignored") return { type: "campanhas", label: b.ignored === false ? "Voltou a acompanhar anúncios recusados" : "Ignorou anúncios recusados", detail: (Array.isArray(b.ids) ? b.ids.length : 0) + " anúncio(s)" };
  if (path === "/rules" || path.startsWith("/rules/")) return { type: "regras", label: method === "DELETE" ? "Apagou uma regra" : "Salvou uma regra", item: b.name || "", detail: method === "DELETE" ? "" : (b.enabled === false ? "pausada" : "ligada") };
  if (path.startsWith("/balance-rules")) return { type: "financeiro", label: method === "DELETE" ? "Apagou uma regra de saldo" : "Salvou uma regra de saldo", item: b.name || "", detail: b.threshold != null ? "avisar abaixo de US$" + b.threshold : "" };
  if (path.startsWith("/topups")) return { type: "financeiro", label: method === "DELETE" ? "Apagou um depósito" : "Lançou depósito", detail: b.amount != null ? "US$" + b.amount : "" };
  if (path.startsWith("/costs")) return { type: "financeiro", label: method === "DELETE" ? "Apagou um custo fixo" : "Lançou custo fixo", item: b.description || b.desc || "", detail: b.value != null ? "US$" + b.value : (b.amount != null ? "US$" + b.amount : "") };
  if (path === "/account-settings") return { type: "contas", label: "Alterou ajustes de conta", item: b.key || b.accountKey || "", detail: b.active === false ? "desativada" : (b.active === true ? "ativada" : "") };
  if (path === "/accounts") return { type: "contas", label: "Adicionou conta", item: b.label || b.key || "" };
  if (/^\/accounts\//.test(path)) return { type: "contas", label: method === "DELETE" ? "Removeu conta" : "Alterou conta", item: decodeURIComponent(path.split("/")[2] || "") };
  if (path === "/integrations" || path.startsWith("/integrations/")) return { type: "contas", label: method === "DELETE" ? "Removeu uma integração" : "Salvou chave de integração", item: b.key || decodeURIComponent(path.split("/")[2] || "") };
  if (path.startsWith("/connections")) return { type: "contas", label: method === "DELETE" ? "Removeu conexão" : "Adicionou conexão", item: b.name || "" };
  if (path === "/push/recipients" || path.startsWith("/push/recipients/")) return { type: "notificacoes", label: method === "DELETE" ? "Removeu pessoa das notificações" : "Salvou pessoa nas notificações", item: b.name || "" };
  if (path.startsWith("/mgid/rules")) return { type: "regras", label: "MGID: " + (method === "DELETE" ? "apagou regra" : path.endsWith("/run") ? "executou regras" : path.endsWith("/mode") ? "mudou o modo das regras" : "salvou regra"), item: b.name || "" };
  if (path.startsWith("/mgid/")) { const what = { "campaign-status": b.enabled === false ? "pausou a campanha" : "ligou a campanha", "teaser-status": b.enabled === false ? "pausou o anúncio" : "ligou o anúncio", "campaign-budget": "mudou o orçamento diário", "campaign-bid": "mudou o lance da campanha", "teaser-cpc": "mudou o CPC do anúncio", "create-campaign": "criou a campanha (" + ((b.teasers || []).length) + " anúncio(s))", "create-teasers": "adicionou anúncios à campanha" }[path.split("/")[2]] || "alterou"; return { type: "campanhas", label: "MGID: " + what, item: String(b.id || b.name || b.campaignId || ""), detail: b.dailyLimit != null ? "US$" + b.dailyLimit : (b.price != null ? "US$" + b.price : "") }; }
  if (path === "/taboola/item-name" && ok) return null; // one line per ad would bury the rest of the log
  if (path.startsWith("/taboola/") && !path.startsWith("/taboola/rules")) { const what = { "item-name": "não conseguiu dar nome ao anúncio", "campaign-tidy": "desligou o SpendGuard e limpou o rastreamento", "campaign-status": b.active === false ? "pausou a campanha" : "ligou a campanha", "create-campaign": "criou a campanha" + (b.paused === true ? " (pausada)" : "") + (b.group && !b.group.id && b.group.name ? " e o grupo \"" + String(b.group.name).slice(0, 60) + "\"" : ""), "group-status": b.active === false ? "pausou o grupo" : "ligou o grupo", "create-items": "adicionou " + ((b.items || []).length) + " anúncio(s) à campanha", "campaign-budget": "mudou o orçamento diário", "campaign-bid": b.kind === "cpa" ? "mudou o CPA alvo" : "mudou o lance da campanha", "item-status": b.active === false ? "pausou o anúncio" : "ligou o anúncio", "site-block": (b.blocked === false ? "liberou " : "bloqueou ") + ((b.sites || []).length) + " site(s) na campanha", "site-block-account": (b.blocked === false ? "liberou " : "bloqueou ") + ((b.sites || []).length) + " site(s) na conta inteira" }[path.split("/")[2]] || "alterou"; return { type: "campanhas", label: "Taboola: " + what, item: b.name || (b.itemId ? "anúncio " + b.itemId : b.campaignId ? "campanha " + b.campaignId : ""), detail: b.dailyCap != null ? "US$" + b.dailyCap : (b.value != null ? "US$" + b.value : "") }; }
  if (path.startsWith("/taboola/rules")) return { type: "regras", label: "Taboola: " + (method === "DELETE" ? "apagou regra" : path.endsWith("/run") ? "executou regras" : "salvou regra"), item: b.name || "" };
  if (path.startsWith("/library")) return { type: "galeria", label: method === "DELETE" ? "Excluiu da galeria" : path.endsWith("/rename") ? "Renomeou na galeria" : path.endsWith("/category") ? "Mudou categoria na galeria" : "Enviou para a galeria", item: b.name || "" };
  if (path.startsWith("/links")) return { type: "galeria", label: method === "DELETE" ? "Apagou um link" : "Salvou um link", item: b.name || "" };
  if (path.startsWith("/niches")) return { type: "config", label: method === "DELETE" ? "Apagou um nicho" : path.endsWith("/move") ? "Moveu um nicho" : "Salvou um nicho", item: b.name || "" };
  if (/^\/(niche|brand|copy)-presets/.test(path)) return { type: "config", label: method === "DELETE" ? "Apagou um preset" : "Salvou um preset", item: b.name || b.niche || "" };
  if (path === "/cc-settings") return { type: "config", label: "Alterou ajustes do Criar Campanha" };
  if (path.startsWith("/rank/")) return { type: "config", label: "Ranking: " + path.slice(6).replace("-", " ") };
  if (path.startsWith("/nova-session")) return { type: "contas", label: method === "DELETE" ? "Removeu a sessão do Ad Manager" : "Salvou a sessão do Ad Manager", item: b.accountKey || decodeURIComponent(path.split("/")[2] || "") };
  if (path === "/sync-now") return { type: "sistema", label: "Pediu sincronização" };
  return { type: "config", label: method + " " + path };
}
// Wraps the whole request handler: writes become action events, failures become error events.
async function withActionLog(request, env, ctx, handler) {
  const url = new URL(request.url), method = request.method, path = url.pathname;
  const write = method === "POST" || method === "PUT" || method === "DELETE";
  const skip = LOG_SKIP.some((re) => re.test(path));
  let body = null;
  if (write && !skip && (request.headers.get("content-type") || "").includes("json")) { try { body = await request.clone().json(); } catch { body = null; } }
  let resp;
  try { resp = await handler(request, env); }
  catch (e) { ctx.waitUntil(logErrorOnce(env, "throw:" + path, { src: "servidor", type: "erro", label: "Erro no servidor", item: path, err: String((e && e.message) || e) })); throw e; }
  if (method === "OPTIONS" || skip) return resp;
  const status = resp.status;
  if (!write && status < 500) return resp;
  if (status === 401 || status === 403 || status === 404 || status === 405) return resp;
  ctx.waitUntil((async () => {
    let rj = null; try { rj = await resp.clone().json(); } catch {}
    const ok = status < 400;
    if (!write) { await logErrorOnce(env, "get:" + path + ":" + (rj && rj.error), { src: "servidor", type: "erro", label: "Leitura falhou", item: path, err: (rj && (rj.detail || rj.error)) || String(status) }); return; }
    const camps = await logSnapshot(env);
    const d = describeAction(method, path, body, camps, rj, ok);
    if (!d) return;
    if (ok) await logEvents(env, { ...d, src: "painel", ok: true });
    else await logEvents(env, { ...d, label: "Falhou: " + String(d.label || "").charAt(0).toLowerCase() + String(d.label || "").slice(1), src: "painel", ok: false, err: (rj && (rj.detail || rj.error)) || ("HTTP " + status) });
  })());
  return resp;
}

// Gallery files: answer "Range: bytes=a-b" with only that piece, so a video shows its first frame and seeks without
// downloading the whole file (most of the MP4s keep their index at the end). No range, or one we don't understand = whole file.
function fileResponse(range, bytes, headers) {
  const size = bytes.byteLength, h = { ...headers, "Accept-Ranges": "bytes" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range || "").trim());
  if (!m || (!m[1] && !m[2])) return new Response(bytes, { status: 200, headers: h });
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...h, "Content-Range": `bytes */${size}` } });
  return new Response(bytes.slice(start, end + 1), { status: 206, headers: { ...h, "Content-Range": `bytes ${start}-${end}/${size}` } });
}

// one pass of the every-minute work, for whatever project this env belongs to
async function runCycle(event, env) {
      const started = Date.now();
      let note = "ok";
      try {
        const data = await computeLiveCampanhas(env);
        if (data) {
          await env.COSTS_KV.put("live_campanhas", JSON.stringify({ ts: Date.now(), data }));
          if ((data.campaigns || []).some((c) => !c.stale)) await env.COSTS_KV.put("live_last_good", JSON.stringify({ ts: Date.now(), accountTs: data.accountTs || {}, campaigns: data.campaigns }));
          try { await pushRejectedAlerts(env, data); } catch (e) { note = "push_error:" + String((e && e.message) || e); }
          try { const sa = await pushSaleAlerts(env, data); if (sa && sa.sent) note += "; vendas_avisadas:" + sa.sent; } catch (e) { note += "; vendas_erro:" + String((e && e.message) || e).slice(0, 100); }
          try { const rr = await runRulesEngine(env, data); if (rr && rr.ran) note += "; rules_eval:" + rr.evaluated + " rules_acoes:" + rr.actions; } catch (e) { note += "; rules_error:" + String((e && e.message) || e); }
          if ((data.failedAccounts || []).length) {
            note = (note === "ok" ? "ok" : note) + "; failedAccounts:" + data.failedAccounts.join(",");
            for (const k of data.failedAccounts) await logErrorOnce(env, "nbfail:" + k, { src: "sistema", type: "erro", label: "NewsBreak não respondeu", account: k, err: "usando as últimas campanhas guardadas até voltar" });
          }
        }
      } catch (e) {
        note = "error:" + String((e && e.message) || e);
        await logErrorOnce(env, "cron:" + note.slice(0, 60), { src: "sistema", type: "erro", label: "Erro no ciclo automático", err: note });
      }
      try {
        const at = new Date((event && event.scheduledTime) || Date.now());
        const first = !(await env.COSTS_KV.get("rk_backfilled")) || !(await env.COSTS_KV.get("ac_backfilled"));
        if (first || at.getUTCMinutes() % 10 === 0) {
          const rr = await rkRefresh(env, first ? { backfill: true } : { yesterday: at.getUTCMinutes() % 30 === 0 });
          note += "; rank:" + rr.mode + " dias:" + rr.days.length + (rr.failed.length ? " falhas:" + rr.failed.length : "");
          try { const nv = await pushNovaExpiry(env); if (nv && nv.sent) note += "; sessao_avisos:" + nv.sent; } catch (e) { note += "; sessao_erro:" + String((e && e.message) || e).slice(0, 80); }
          try { const bl = await pushBalanceAlerts(env); if (bl && bl.sent) note += "; saldo_avisos:" + bl.sent; } catch (e) { note += "; saldo_erro:" + String((e && e.message) || e).slice(0, 100); }
        }
      } catch (e) { note += "; rank_erro:" + String((e && e.message) || e).slice(0, 120); }
      try { const tr = await runTaboolaRules(env); if (tr && tr.ran) note += "; tb_regras_eval:" + tr.evaluated + " tb_acoes:" + tr.actions; } catch (e) { note += "; tb_regras_erro:" + String((e && e.message) || e).slice(0, 120); }
      try { const mr = await runMgidRules(env); if (mr && mr.ran) note += "; mg_regras_eval:" + mr.evaluated + " mg_acoes:" + mr.actions; } catch (e) { note += "; mg_regras_erro:" + String((e && e.message) || e).slice(0, 120); }
      await env.COSTS_KV.put("cron_heartbeat", JSON.stringify({ at: started, ms: Date.now() - started, note }));
}

// ---- Login and projects. Only on a server with LOGIN_HUB set; without it none of this runs. ----
// Every project sees only its own data: "main" is this storage as it always was, "pareto" is PARETO's own storage,
// and every new project lives under "proj:<id>:". A request to /p/<id>/... runs the same code as always, with an env that
// can reach that project and nothing else (keys and tokens kept on the server belong to "main" only).
const AUTH_DAYS = 30;
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const utf8 = (s) => new TextEncoder().encode(s);
async function sha256Hex(t) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(t)))].map((b) => b.toString(16).padStart(2, "0")).join(""); }
async function passHash(password, salt) {
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  return b64u(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64u(salt), iterations: 100000 }, key, 256));
}
async function hmacText(secret, data) {
  const key = await crypto.subtle.importKey("raw", unb64u(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, utf8(data)));
}
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function authUser(env) { try { return JSON.parse((await env.COSTS_KV.get("auth:user")) || "null"); } catch { return null; } }
async function makeToken(user) {
  const payload = b64u(utf8(JSON.stringify({ u: user.name, exp: Date.now() + AUTH_DAYS * 86400000 })));
  return payload + "." + (await hmacText(user.secret, payload));
}
async function checkToken(env, token) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig) return null;
  const user = await authUser(env);
  if (!user || !sameText(sig, await hmacText(user.secret, payload))) return null;
  try { const d = JSON.parse(new TextDecoder().decode(unb64u(payload))); return d.exp > Date.now() ? d : null; } catch { return null; }
}

async function loadProjects(env) {
  const raw = await env.COSTS_KV.get("auth:projects");
  if (raw) { try { return JSON.parse(raw); } catch {} }
  return [{ id: "main", name: "Troya" }, ...(env.PARETO_KV ? [{ id: "pareto", name: "PARETO" }] : [])];
}
function prefixedKV(kv, prefix) {
  return {
    get: (k, o) => kv.get(prefix + k, o),
    put: (k, v, o) => kv.put(prefix + k, v, o),
    delete: (k) => kv.delete(prefix + k),
    getWithMetadata: (k, o) => kv.getWithMetadata(prefix + k, o),
    list: async (o) => {
      const r = await kv.list({ ...(o || {}), prefix: prefix + ((o && o.prefix) || "") });
      return { ...r, keys: r.keys.map((x) => ({ ...x, name: x.name.slice(prefix.length) })) };
    },
  };
}
function projectEnv(env, id, key) {
  if (id === "main") return Object.create(env, { ACCESS_KEY: { value: key }, __pid: { value: "main" } });
  return { COSTS_KV: id === "pareto" ? env.PARETO_KV : prefixedKV(env.COSTS_KV, "proj:" + id + ":"), ACCESS_KEY: key, ALLOWED_ORIGIN: env.ALLOWED_ORIGIN, __pid: id };
}

async function authRoute(request, env, path) {
  const origin = env.ALLOWED_ORIGIN, method = request.method;
  const reply = (data, status) => json(data, status || 200, origin);
  let body = {};
  if (method === "POST") { try { body = (await request.json()) || {}; } catch { return reply({ error: "invalid_json" }, 400); } }
  const user = await authUser(env);

  if (path === "/auth/status" && method === "GET") return reply({ ok: true, configured: !!user });

  // first password (or a new one after forgetting it): needs the activation code, which works once
  if (path === "/auth/setup" && method === "POST") {
    if (!env.SETUP_HASH) return reply({ error: "not_found" }, 404);
    const h = await sha256Hex(String(body.code || "").trim());
    if (!sameText(h, env.SETUP_HASH)) return reply({ error: "codigo_invalido" }, 403);
    if ((await env.COSTS_KV.get("auth:setup_used")) === h) return reply({ error: "codigo_usado" }, 409);
    const name = String(body.user || "").trim().slice(0, 60), password = String(body.password || "");
    if (!name) return reply({ error: "usuario_obrigatorio" }, 400);
    if (password.length < 8) return reply({ error: "senha_curta" }, 400);
    const salt = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const next = { name, salt, hash: await passHash(password, salt), secret: b64u(crypto.getRandomValues(new Uint8Array(32))), createdAt: Date.now() };
    await env.COSTS_KV.put("auth:user", JSON.stringify(next));
    await env.COSTS_KV.put("auth:setup_used", h);
    return reply({ ok: true, token: await makeToken(next), user: name, projects: await loadProjects(env) });
  }

  if (path === "/auth/login" && method === "POST") {
    const failKey = "auth:fail:" + (request.headers.get("CF-Connecting-IP") || "?");
    const fails = Number(await env.COSTS_KV.get(failKey)) || 0;
    if (fails >= 8) return reply({ error: "muitas_tentativas" }, 429);
    const name = String(body.user || "").trim().toLowerCase();
    const ok = !!user && name === user.name.toLowerCase() && sameText(await passHash(String(body.password || ""), user.salt), user.hash);
    if (!ok) { await env.COSTS_KV.put(failKey, String(fails + 1), { expirationTtl: 900 }); return reply({ error: "login_invalido" }, 401); }
    return reply({ ok: true, token: await makeToken(user), user: user.name, projects: await loadProjects(env) });
  }

  if (!(await checkToken(env, request.headers.get("X-Access-Key")))) return reply({ error: "unauthorized" }, 401);
  if (path === "/auth/projects" && method === "GET") return reply({ ok: true, projects: await loadProjects(env) });

  if ((path === "/auth/projects" || path === "/auth/projects/rename") && method === "POST") {
    const list = await loadProjects(env);
    const name = String(body.name || "").trim().replace(/\s+/g, " ").slice(0, 40);
    if (!name) return reply({ error: "nome_obrigatorio" }, 400);
    const taken = (skip) => list.some((p) => p.id !== skip && p.name.toLowerCase() === name.toLowerCase());
    if (path.endsWith("/rename")) {
      const p = list.find((x) => x.id === body.id);
      if (!p) return reply({ error: "projeto_inexistente" }, 404);
      if (taken(p.id)) return reply({ error: "nome_repetido" }, 409);
      p.name = name;
      await env.COSTS_KV.put("auth:projects", JSON.stringify(list));
      return reply({ ok: true, project: p, projects: list });
    }
    if (taken()) return reply({ error: "nome_repetido" }, 409);
    if (list.length >= 30) return reply({ error: "muitos_projetos" }, 400);
    const slug = name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "projeto";
    const id = slug + "-" + [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, "0")).join("");
    // a new project starts with no rules: the default ones pause ad sets by themselves
    await prefixedKV(env.COSTS_KV, "proj:" + id + ":").put("rules", "[]");
    const project = { id, name, createdAt: Date.now() };
    await env.COSTS_KV.put("auth:p:" + id, name);
    list.push(project);
    await env.COSTS_KV.put("auth:projects", JSON.stringify(list));
    return reply({ ok: true, project, projects: list });
  }
  return reply({ error: "not_found" }, 404);
}

// returns null for anything that is not a login or project address: those keep working exactly as before
async function hubRoute(request, env, ctx) {
  const url = new URL(request.url), path = url.pathname, method = request.method, origin = env.ALLOWED_ORIGIN;
  const isAuth = path.startsWith("/auth/");
  const m = path.match(/^\/p\/([a-z0-9-]+)(\/.*)$/);
  if (!isAuth && !m) return null;
  if (method === "OPTIONS") return new Response(null, { headers: corsHeaders(origin) });
  if (isAuth) return authRoute(request, env, path);
  const [, pid, rest] = m;
  // gallery files are loaded by <img> and <video>, which send no header; their ids are random
  const openFile = method === "GET" && /^\/library\/[^/]+\/file$/.test(rest);
  if (!openFile && !(await checkToken(env, request.headers.get("X-Access-Key")))) return json({ error: "unauthorized" }, 401, origin);
  if (!(await loadProjects(env)).some((p) => p.id === pid) && !(await env.COSTS_KV.get("auth:p:" + pid))) return json({ error: "projeto_inexistente" }, 404, origin);
  url.pathname = rest;
  const key = crypto.randomUUID();
  const inner = new Request(url.toString(), request);
  inner.headers.set("X-Access-Key", key);
  return withActionLog(inner, projectEnv(env, pid, key), ctx, handleRequest);
}

// The every-minute work for the projects created here. "main" runs as always; PARETO's own server keeps running PARETO's.
async function runOtherProjects(event, env) {
  for (const p of await loadProjects(env)) {
    if (p.id === "main" || p.id === "pareto") continue;
    const penv = projectEnv(env, p.id, crypto.randomUUID());
    if (!(await penv.COSTS_KV.get("custom_accounts")) && !(await penv.COSTS_KV.get("connections"))) continue; // nothing to watch yet
    try { await runCycle(event, penv); } catch { /* one project failing never stops the others */ }
  }
}

// ---------------------------------------------------------------------------------------------
// Facebook (Meta Marketing API): READ ONLY. Every call here is a GET; nothing in this block creates or changes anything on Meta.
// KV "connections": { meta: [{ id, name, appId, appSecret, token, createdAt }] }. The secret and the token never leave the server.
// Sales: RedTrack by sub1={{campaign.id}} and sub2={{ad.id}} when it is connected; Meta's own count otherwise.
// ---------------------------------------------------------------------------------------------
const META_BASE = "https://graph.facebook.com/v25.0";
const META_NEEDS = ["ads_read", "business_management", "pages_show_list"];
const META_MAX_ACCOUNTS = 60;
const META_ACC_STATUS = { 1: "Ativa", 2: "Desativada", 3: "Pagamento pendente", 7: "Em análise", 8: "Acerto pendente", 9: "Em carência", 100: "Encerrando", 101: "Encerrada" };
// Meta sends budgets and bids in cents, except for the currencies that have none
const META_NO_CENTS = new Set(["CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND"]);
function metaMoney(v, cur) { if (v == null || v === "") return null; const n = Number(v); return !isFinite(n) || n === 0 ? null : META_NO_CENTS.has(cur) ? n : round2(n / 100); }
function metaPublic(c) { return { id: c.id, name: c.name, tool: "meta", appId: c.appId, tokenTail: String(c.token || "").slice(-4), createdAt: c.createdAt || null }; }
async function metaConns(env) { return (await loadConnections(env)).meta || []; }
async function metaProof(conn) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(conn.appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(conn.token)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function metaErrText(e) {
  const code = e && e.metaCode;
  if ([4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014)) return "A Meta limitou as consultas. Tente de novo em alguns minutos.";
  if (code === 190 || code === 102) return "O token venceu ou foi revogado. Gere outro e conecte de novo.";
  if (code === 10 || (code >= 200 && code <= 299)) return "O token não tem permissão para ler isso.";
  return "A Meta não respondeu direito" + (code ? " (código " + code + ")" : "") + ".";
}
async function metaGet(conn, path, params, auth) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) qs.set(k, typeof v === "string" ? v : JSON.stringify(v));
  if (!auth) qs.set("appsecret_proof", await metaProof(conn));
  let resp, j = null;
  try {
    resp = await fetch(`${META_BASE}/${path}?${qs}`, { headers: { Authorization: "Bearer " + (auth || conn.token) }, signal: AbortSignal.timeout(25000) });
    j = await resp.json();
  } catch { j = null; }
  if (!resp || !resp.ok || !j || j.error) { const e = new Error("meta"); e.metaCode = (j && j.error && Number(j.error.code)) || (resp && !resp.ok ? resp.status : 0); throw e; }
  return j;
}
// every page of a list; past the limit it fails instead of returning a part as if it were everything
async function metaAll(conn, path, params, maxPages = 12) {
  const out = []; let after = null;
  for (let i = 0; i < maxPages; i++) {
    const j = await metaGet(conn, path, { limit: "200", ...params, ...(after ? { after } : {}) });
    out.push(...(j.data || []));
    after = j.paging && j.paging.next && j.paging.cursors && j.paging.cursors.after;
    if (!after) return out;
  }
  const e = new Error("meta"); e.tooMany = true; throw e;
}
const metaFail = (e) => (e && e.tooMany ? "Itens demais para ler de uma vez. Escolha um período menor." : metaErrText(e));
async function metaPool(list, n, fn) {
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); } }));
  return out;
}
async function metaCached(env, key, ttl, fn) {
  const conns = await metaConns(env), k = `meta:${conns.map((c) => c.id.slice(0, 8)).join(".")}:${key}`;
  try { const hit = JSON.parse((await env.COSTS_KV.get(k)) || "null"); if (hit && Date.now() - hit.ts < ttl * 1000) return hit.data; } catch { /* ignore a broken entry */ }
  const data = { ...(await fn(conns)), readAt: Date.now() };
  await env.COSTS_KV.put(k, JSON.stringify({ ts: Date.now(), data }), { expirationTtl: Math.max(60, ttl) });
  return data;
}
async function metaAccountsOf(conn) {
  return (await metaAll(conn, "me/adaccounts", { fields: "account_id,name,account_status,currency,timezone_name,business{id,name}" })).map((a) => ({
    id: String(a.account_id), name: a.name || String(a.account_id), currency: a.currency || "USD", timezone: a.timezone_name || "", active: a.account_status === 1 || a.account_status === 9,
    status: META_ACC_STATUS[a.account_status] || "Status " + a.account_status, bmId: a.business ? String(a.business.id) : "", bm: a.business ? a.business.name : "" }));
}
// one login failing never hides the others; the same account seen by two logins counts once
async function metaAccounts(conns) {
  const seen = new Map(), errors = [];
  for (const conn of conns) {
    try { for (const a of await metaAccountsOf(conn)) if (!seen.has(a.id)) seen.set(a.id, { ...a, conn }); }
    catch (e) { errors.push({ name: conn.name, error: metaFail(e) }); }
  }
  const all = [...seen.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  return { list: all.slice(0, META_MAX_ACCOUNTS), skipped: Math.max(0, all.length - META_MAX_ACCOUNTS), errors };
}
const metaAct = (list, names) => { for (const n of names) { const x = (list || []).find((a) => a.action_type === n); if (x) return Number(x.value) || 0; } return 0; };
const META_PURCHASE = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"], META_IC = ["omni_initiated_checkout", "initiate_checkout", "offsite_conversion.fb_pixel_initiate_checkout"];
function metaNums(r) {
  return { spend: Number(r.spend) || 0, clicks: Number(r.inline_link_clicks) || 0, impressions: Number(r.impressions) || 0, ic: metaAct(r.actions, META_IC), metaSales: metaAct(r.actions, META_PURCHASE), metaRevenue: round2(metaAct(r.action_values, META_PURCHASE)) };
}
const META_NUM_FIELDS = "spend,inline_link_clicks,impressions,actions,action_values";
function metaInsights(conn, acc, level, from, to, extra) {
  return metaAll(conn, `act_${acc}/insights`, { level, fields: `${level}_id,${level}_name,campaign_id,campaign_name,${META_NUM_FIELDS}`, time_range: { since: from, until: to }, ...(extra || {}) });
}
// rt = null: RedTrack is off or failed, so Meta's own numbers are used (and the screen says so)
function metaSales(n, rt, id) { const s = rt ? rt[id] || { venda: 0, fat: 0 } : null; return { ...n, sales: s ? s.venda : n.metaSales, revenue: s ? round2(s.fat) : n.metaRevenue }; }

async function computeMetaOverview(env, conns, from, to) {
  const accs = await metaAccounts(conns), rt = await rtMgidSales(env, from, to, "sub1");
  const accounts = await metaPool(accs.list, 5, async ({ conn, ...a }) => {
    try {
      const [camps, ins] = await Promise.all([
        metaAll(conn, `act_${a.id}/campaigns`, { fields: "id,name,status,effective_status,daily_budget,lifetime_budget,bid_strategy" }), metaInsights(conn, a.id, "campaign", from, to)]);
      const by = Object.fromEntries(ins.map((r) => [r.campaign_id, r]));
      const rows = camps.map((c) => ({ id: c.id, name: c.name, status: c.effective_status, on: c.status === "ACTIVE", daily: metaMoney(c.daily_budget, a.currency), lifetime: metaMoney(c.lifetime_budget, a.currency), strategy: c.bid_strategy || "", ...metaSales(metaNums(by[c.id] || {}), rt, c.id) }));
      // money spent by a campaign deleted afterwards still counts
      const known = new Set(camps.map((c) => c.id));
      for (const r of ins) if (!known.has(r.campaign_id)) rows.push({ id: r.campaign_id, name: r.campaign_name, status: "DELETED", on: false, daily: null, lifetime: null, strategy: "", ...metaSales(metaNums(r), rt, r.campaign_id) });
      return { ...a, ok: true, campaigns: rows };
    } catch (e) { return { ...a, ok: false, error: metaFail(e), campaigns: [] }; }
  });
  return { accounts, errors: accs.errors, skipped: accs.skipped, sales: rt ? "redtrack" : "meta" };
}
// ad sets or ads of ONE campaign
async function computeMetaChildren(env, conns, kind, acc, camp, from, to) {
  const accs = await metaAccounts(conns), a = accs.list.find((x) => x.id === acc);
  if (!a) throw Object.assign(new Error("meta"), { metaCode: 200 });
  const level = kind === "adsets" ? "adset" : "ad", rt = level === "ad" ? await rtMgidSales(env, from, to, "sub2") : null;
  const [items, ins] = await Promise.all([
    metaAll(a.conn, `${camp}/${kind}`, { fields: level === "adset" ? "id,name,status,effective_status,daily_budget,lifetime_budget,bid_amount" : "id,name,status,effective_status,adset{name}" }),
    metaInsights(a.conn, acc, level, from, to, { filtering: [{ field: "campaign.id", operator: "IN", value: [camp] }] })]);
  const by = Object.fromEntries(ins.map((r) => [r[level + "_id"], r]));
  return { currency: a.currency, sales: rt ? "redtrack" : "meta", items: items.map((x) => ({ id: x.id, name: x.name, parent: x.adset ? x.adset.name : "", status: x.effective_status, on: x.status === "ACTIVE",
    daily: metaMoney(x.daily_budget, a.currency), lifetime: metaMoney(x.lifetime_budget, a.currency), bid: metaMoney(x.bid_amount, a.currency), ...metaSales(metaNums(by[x.id] || {}), rt, x.id) })) };
}
// spend and revenue per day, dollar accounts only
async function computeMetaSeries(env, conns, from, to) {
  const accs = await metaAccounts(conns), usd = accs.list.filter((a) => a.currency === "USD"), failed = [], rt = await rtCampaignDays(env, from, to, true).catch(() => null), rmap = rt && rt.map;
  const days = Object.fromEntries(dashDayList(from, to).map((d) => [d, { day: d, spend: 0, revenue: 0 }])), camps = new Set();
  await metaPool(usd, 5, async (a) => {
    try {
      for (const r of await metaInsights(a.conn, a.id, "campaign", from, to, { time_increment: "1" })) {
        const d = days[r.date_start]; if (!d) continue;
        const n = metaNums(r); camps.add(r.campaign_id); d.spend += n.spend; if (!rmap) d.revenue += n.metaRevenue;
      }
    } catch (e) { failed.push({ name: a.name, error: metaFail(e) }); }
  });
  if (rmap) for (const [k, x] of Object.entries(rmap)) { const [id, day] = k.split("|"); if (camps.has(id) && days[day]) days[day].revenue += x.fat; }
  return { days: Object.values(days).map((d) => ({ ...d, spend: round2(d.spend), revenue: round2(d.revenue) })), otherCurrency: usd.length < accs.list.length, errors: accs.errors.concat(failed), skipped: accs.skipped, sales: rmap ? "redtrack" : "meta" };
}
// the same ad name in several campaigns is one creative; different currencies are never added together
async function computeMetaCreatives(env, conns, from, to) {
  const accs = await metaAccounts(conns), rt = await rtMgidSales(env, from, to, "sub2"), map = {}, failed = [];
  await metaPool(accs.list, 5, async (a) => {
    try {
      for (const r of await metaInsights(a.conn, a.id, "ad", from, to)) {
        const n = metaSales(metaNums(r), rt, r.ad_id), k = a.currency + "|" + r.ad_name;
        const o = map[k] || (map[k] = { name: r.ad_name, currency: a.currency, ads: 0, camps: new Set(), spend: 0, clicks: 0, impressions: 0, ic: 0, sales: 0, revenue: 0, metaSales: 0 });
        o.ads++; o.camps.add(r.campaign_id);
        for (const f of ["spend", "clicks", "impressions", "ic", "sales", "revenue", "metaSales"]) o[f] += n[f];
      }
    } catch (e) { failed.push({ name: a.name, error: metaFail(e) }); }
  });
  return { items: Object.values(map).map((o) => ({ ...o, camps: o.camps.size, spend: round2(o.spend), revenue: round2(o.revenue) })), errors: accs.errors.concat(failed), skipped: accs.skipped, sales: rt ? "redtrack" : "meta" };
}
async function computeMetaRejected(conns) {
  const accs = await metaAccounts(conns), failed = [];
  const lists = await metaPool(accs.list, 5, async (a) => {
    try {
      return (await metaAll(a.conn, `act_${a.id}/ads`, { fields: "id,name,effective_status,campaign{id,name},ad_review_feedback,issues_info", filtering: [{ field: "effective_status", operator: "IN", value: ["DISAPPROVED", "WITH_ISSUES"] }] })).map((x) => ({
        id: x.id, name: x.name, account: a.name, campaign: x.campaign ? x.campaign.name : "", disapproved: x.effective_status === "DISAPPROVED",
        why: Object.keys((x.ad_review_feedback && x.ad_review_feedback.global) || {}).concat((x.issues_info || []).map((i) => i.error_summary).filter(Boolean)).slice(0, 4) }));
    } catch (e) { failed.push({ name: a.name, error: metaFail(e) }); return []; }
  });
  return { items: lists.flat(), errors: accs.errors.concat(failed), skipped: accs.skipped };
}
async function computeMetaAssets(conns) {
  const accs = await metaAccounts(conns), bms = new Map(), errors = accs.errors.slice();
  for (const conn of conns) {
    let list;
    try { list = await metaAll(conn, "me/businesses", { fields: "id,name,verification_status" }); } catch (e) { errors.push({ name: conn.name + " (BMs)", error: metaFail(e) }); continue; }
    await metaPool(list.filter((b) => !bms.has(String(b.id))), 3, async (b) => {
      const read = (edge, fields) => metaAll(conn, `${b.id}/${edge}`, { fields }).then((items) => ({ items }), (e) => ({ items: [], error: metaFail(e) }));
      const [own, shared, pixels, apps] = await Promise.all([read("owned_pages", "id,name,is_published"), read("client_pages", "id,name,is_published"), read("adspixels", "id,name,last_fired_time"), read("owned_apps", "id,name")]);
      const page = (p, s) => ({ id: p.id, name: p.name, published: p.is_published, shared: s });
      bms.set(String(b.id), { id: String(b.id), name: b.name, verified: b.verification_status === "verified", accounts: [], pages: { items: own.items.map((p) => page(p, false)).concat(shared.items.map((p) => page(p, true))), error: own.error || shared.error }, pixels, apps });
    });
  }
  for (const { conn, ...a } of accs.list) {
    if (!bms.has(a.bmId)) bms.set(a.bmId, { id: a.bmId, name: a.bm || "Sem BM", verified: false, accounts: [], pages: { items: [] }, pixels: { items: [] }, apps: { items: [] }, partial: true });
    bms.get(a.bmId).accounts.push(a);
  }
  return { bms: [...bms.values()].sort((a, b) => b.accounts.length - a.accounts.length || a.name.localeCompare(b.name)), errors, skipped: accs.skipped };
}
// is the token valid, until when, and which permissions are missing
async function metaCheck(conn) {
  try {
    const d = (await metaGet(conn, "debug_token", { input_token: conn.token }, conn.appId + "|" + conn.appSecret)).data || {};
    if (!d.is_valid) return { ok: false, error: "O token venceu ou foi revogado. Gere outro e conecte de novo." };
    if (String(d.app_id) !== String(conn.appId)) return { ok: false, error: "Esse token é de outro app. Use o token gerado pelo app informado." };
    const missing = META_NEEDS.filter((p) => !(d.scopes || []).includes(p));
    const accounts = await metaAccountsOf(conn);
    return { ok: true, expiresAt: d.expires_at ? d.expires_at * 1000 : null, missing, accounts: accounts.map((a) => ({ id: a.id, name: a.name, active: a.active })) };
  } catch (e) { return { ok: false, error: metaFail(e) }; }
}
async function metaRoute(request, env, url, origin) {
  if (request.headers.get("X-Access-Key") !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
  if (request.method !== "GET") return json({ error: "read_only" }, 405, origin);
  const kind = url.pathname.split("/")[2], q = (k) => url.searchParams.get(k) || "";
  if (!(await metaConns(env)).length) return json({ configured: false, connections: [] }, 200, origin);
  if (kind === "status") {
    const d = await metaCached(env, "status", 300, async (conns) => ({ connections: await Promise.all(conns.map(async (c) => ({ id: c.id, name: c.name, ...(await metaCheck(c)) }))) }));
    return json({ configured: true, ok: d.connections.some((c) => c.ok), ...d }, 200, origin);
  }
  if (kind === "assets") return json(await metaCached(env, "assets", 900, computeMetaAssets), 200, origin);
  if (kind === "rejected") return json(await metaCached(env, "rejected", 300, computeMetaRejected), 200, origin);
  const from = q("from"), to = q("to"), day = /^\d{4}-\d{2}-\d{2}$/;
  if (!["overview", "series", "creatives", "adsets", "ads"].includes(kind)) return json({ error: "not_found" }, 404, origin);
  if (!day.test(from) || !day.test(to) || from > to) return json({ error: "invalid_dates" }, 400, origin);
  const ke = await keyedEnv(env);
  if (kind === "overview") return json(await metaCached(env, `ov:${from}:${to}`, 180, (c) => computeMetaOverview(ke, c, from, to)), 200, origin);
  if (kind === "series") return json(await metaCached(env, `se:${from}:${to}`, 600, (c) => computeMetaSeries(ke, c, from, to)), 200, origin);
  if (kind === "creatives") return json(await metaCached(env, `cr:${from}:${to}`, 300, (c) => computeMetaCreatives(ke, c, from, to)), 200, origin);
  const acc = q("account"), camp = q("campaign");
  if (!/^\d{5,25}$/.test(acc) || !/^\d{5,25}$/.test(camp)) return json({ error: "invalid_id" }, 400, origin);
  try { return json(await metaCached(env, `${kind}:${camp}:${from}:${to}`, 180, (c) => computeMetaChildren(ke, c, kind, acc, camp, from, to)), 200, origin); }
  catch (e) { return json({ error: "meta_failed", message: metaFail(e) }, 502, origin); }
}

export default {
  // Cron (every minute): keeps the live campaigns snapshot warm, so the page never waits on a cold read.
  async scheduled(event, env, ctx) {
    // the old */30 trigger on this Worker never had a handler; only the every-minute one does the work
    if (event && event.cron && event.cron !== "* * * * *") return;
    ctx.waitUntil(runCycle(event, env));
    if (env.LOGIN_HUB) ctx.waitUntil(runOtherProjects(event, env));
  },
  async fetch(request, env, ctx) {
    if (env.LOGIN_HUB) {
      const hubbed = await hubRoute(request, env, ctx);
      if (hubbed) return hubbed;
    }
    return withActionLog(request, env, ctx, handleRequest);
  },
};

async function handleRequest(request, env) {
    const origin = env.ALLOWED_ORIGIN;
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(origin) });
    }

    if (url.pathname === "/vturb/stats" && request.method === "GET") {
      try {
        const stats = await vturbStats(await keyedEnv(env));
        return json(stats, 200, origin);
      } catch (e) {
        return json({ error: "vturb_fetch_failed" }, 502, origin);
      }
    }

    if (url.pathname === "/live/vendas-estado" && request.method === "GET") {
      try {
        const today = todayKeySaoPaulo();
        const dateFrom = url.searchParams.get("date_from") || today;
        const dateTo = url.searchParams.get("date_to") || today;
        const data = await getCached(env, `vendas_estado:${dateFrom}:${dateTo}`, 600, async () => computeVendasPorEstado(await keyedEnv(env), dateFrom, dateTo));
        return json(data, 200, origin);
      } catch (e) {
        return json({ error: "vendas_estado_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/live/painel" && request.method === "GET") {
      try {
        const data = await getCached(env, "live_painel", 20, async () => computeLivePainel(await keyedEnv(env)));
        return json(data, 200, origin);
      } catch (e) {
        return json({ error: "live_painel_failed" }, 502, origin);
      }
    }

    if (url.pathname === "/live/campanhas" && request.method === "GET") {
      try {
        const data = await getCached(env, "live_campanhas", 10, () => computeLiveCampanhas(env));
        return json(data, 200, origin);
      } catch (e) {
        return json({ error: "live_campanhas_failed" }, 502, origin);
      }
    }

    if (url.pathname === "/library" && request.method === "GET") {
      const items = await loadLibrary(env);
      return json({ items }, 200, origin);
    }

    if (url.pathname === "/niches" && request.method === "GET") {
      const niches = await loadNiches(env);
      return json({ niches }, 200, origin);
    }

    if (url.pathname === "/niches" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const parent = body.parent ? normFolderPath(body.parent) : "";
      const leaf = normFolderPath(String(body.code || "").split("/").pop());
      if (!leaf || leaf === "logo") return json({ error: "invalid_code" }, 400, origin);
      const code = parent ? parent + "/" + leaf : leaf;
      if (code.split("/").length > 6) return json({ error: "too_deep" }, 400, origin);
      const niches = await loadNiches(env);
      if (parent && !niches.includes(parent)) return json({ error: "parent_not_found" }, 400, origin);
      if (!niches.includes(code)) {
        niches.push(code);
        if (parent === "NEWSBREAK") for (const root of SOURCE_ROOTS) { const c = root + "/" + leaf; if (root !== "NEWSBREAK" && niches.includes(root) && !niches.includes(c)) niches.push(c); }
        await saveNiches(env, niches);
      }
      return json({ niches }, 201, origin);
    }

    if (url.pathname === "/niches/move" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const from = normFolderPath(body.path);
      const parent = body.parent ? normFolderPath(body.parent) : "";
      if (!from || from === "logo" || parent === "logo") return json({ error: "invalid_folder" }, 400, origin);
      if (parent === from || parent.startsWith(from + "/")) return json({ error: "invalid_target" }, 400, origin);
      const leaf = from.split("/").pop();
      const to = parent ? parent + "/" + leaf : leaf;
      const items = await loadLibrary(env);
      const niches = await loadNiches(env);
      if (to === from) return json({ niches, items }, 200, origin);
      if (parent && !niches.includes(parent)) return json({ error: "parent_not_found" }, 400, origin);
      const under = (c, root) => c === root || c.startsWith(root + "/");
      if (niches.some((n) => under(n, to)) || items.some((i) => under(libItemCategory(i), to))) {
        return json({ error: "name_conflict" }, 409, origin);
      }
      const remap = (c) => (c === from ? to : c.startsWith(from + "/") ? to + c.slice(from.length) : c);
      const nextNiches = niches.map(remap);
      let deepest = 0;
      nextNiches.forEach((n) => { deepest = Math.max(deepest, n.split("/").length); });
      items.forEach((i) => { if (under(libItemCategory(i), from)) deepest = Math.max(deepest, remap(libItemCategory(i)).split("/").length); });
      if (deepest > 6) return json({ error: "too_deep" }, 400, origin);
      items.forEach((i) => { if (under(libItemCategory(i), from)) i.category = remap(libItemCategory(i)); });
      await saveNiches(env, nextNiches);
      await saveLibrary(env, items);
      return json({ niches: nextNiches, items }, 200, origin);
    }

    if (url.pathname.match(/^\/niches\/[^/]+$/) && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const code = normFolderPath(decodeURIComponent(url.pathname.split("/")[2]));
      const items = await loadLibrary(env);
      if (items.some((i) => libItemCategory(i) === code || libItemCategory(i).startsWith(code + "/"))) {
        return json({ error: "niche_in_use" }, 409, origin);
      }
      const current = await loadNiches(env);
      if (current.some((n) => n.startsWith(code + "/"))) {
        return json({ error: "has_subfolders" }, 409, origin);
      }
      const niches = (await loadNiches(env)).filter((n) => n !== code);
      await saveNiches(env, niches);
      return json({ niches }, 200, origin);
    }

    if (url.pathname === "/library" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let form;
      try {
        form = await request.formData();
      } catch {
        return json({ error: "invalid_form" }, 400, origin);
      }
      const file = form.get("file");
      const name = String(form.get("name") || (file && file.name) || "sem nome").slice(0, 200);
      const filename = String((file && file.name) || name).slice(0, 200);
      const rawCategory = String(form.get("category") || "").trim();
      if (!rawCategory) return json({ error: "missing_category" }, 400, origin);
      const category = normFolderPath(rawCategory);
      if (!category) return json({ error: "missing_category" }, 400, origin);
      if (!file || typeof file.arrayBuffer !== "function") {
        return json({ error: "missing_file" }, 400, origin);
      }
      const existingItems = await loadLibrary(env);
      if (existingItems.some((i) => i.name === name && libItemCategory(i) === category)) {
        return json({ error: "name_conflict_in_folder" }, 409, origin);
      }
      const bytes = await file.arrayBuffer();
      if (bytes.byteLength > 20 * 1024 * 1024) {
        return json({ error: "file_too_large", limitMb: 20 }, 400, origin);
      }
      const id = crypto.randomUUID();
      await env.COSTS_KV.put(`library-blob:${id}`, bytes);
      const items = existingItems;
      const entry = {
        id,
        name,
        filename,
        category,
        contentType: file.type || "application/octet-stream",
        size: bytes.byteLength,
        uploadedAt: new Date().toISOString(),
      };
      items.push(entry);
      await saveLibrary(env, items);
      return json({ items }, 201, origin);
    }

    if (url.pathname.match(/^\/library\/[^/]+\/file$/) && request.method === "GET") {
      const id = url.pathname.split("/")[2];
      const items = await loadLibrary(env);
      const meta = items.find((i) => i.id === id);
      const bytes = await env.COSTS_KV.get(`library-blob:${id}`, { type: "arrayBuffer" });
      if (!bytes || !meta) return json({ error: "not_found" }, 404, origin);
      return fileResponse(request.headers.get("Range"), bytes, { "Content-Type": meta.contentType, "Cache-Control": "public, max-age=86400", ...corsHeaders(origin) });
    }

    if (url.pathname === "/library/rename" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const renames = Array.isArray(body.renames) ? body.renames : [];
      if (!renames.length || renames.length > 500) return json({ error: "invalid_renames" }, 400, origin);
      const items = await loadLibrary(env);
      const byId = new Map(items.map((i) => [i.id, i]));
      const next = new Map();
      for (const r of renames) {
        const name = String((r && r.name) || "").trim().slice(0, 200);
        if (!r || !byId.has(r.id) || !name) return json({ error: "invalid_renames" }, 400, origin);
        next.set(r.id, name);
      }
      // Validate the final state: names must stay unique inside each folder.
      const seen = new Set();
      for (const i of items) {
        const finalName = next.has(i.id) ? next.get(i.id) : i.name;
        const k = libItemCategory(i) + "\u0000" + finalName;
        if (seen.has(k)) return json({ error: "name_conflict_in_folder", name: finalName }, 409, origin);
        seen.add(k);
      }
      items.forEach((i) => { if (next.has(i.id)) i.name = next.get(i.id); });
      await saveLibrary(env, items);
      return json({ items }, 200, origin);
    }

    if (url.pathname.match(/^\/library\/[^/]+\/category$/) && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const id = url.pathname.split("/")[2];
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const rawCategory = String(body.category || "").trim();
      if (!rawCategory) return json({ error: "missing_category" }, 400, origin);
      const category = normFolderPath(rawCategory);
      if (!category) return json({ error: "missing_category" }, 400, origin);
      const items = await loadLibrary(env);
      const item = items.find((i) => i.id === id);
      if (!item) return json({ error: "not_found" }, 404, origin);
      if (items.some((i) => i.id !== id && i.name === item.name && libItemCategory(i) === category)) {
        return json({ error: "name_conflict_in_folder" }, 409, origin);
      }
      item.category = category;
      await saveLibrary(env, items);
      return json({ items }, 200, origin);
    }

    if (url.pathname.startsWith("/library/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const id = url.pathname.split("/")[2];
      if (!id) return json({ error: "missing_id" }, 400, origin);
      const items = await loadLibrary(env);
      const next = items.filter((i) => i.id !== id);
      await saveLibrary(env, next);
      await env.COSTS_KV.delete(`library-blob:${id}`);
      return json({ items: next }, 200, origin);
    }

    if (url.pathname === "/nb/ad-accounts" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accountKey = url.searchParams.get("accountKey");
      // The list of ad accounts barely changes but NewsBreak rate-limits us: cache it 5 min and, if NewsBreak fails,
      // answer with the last good list instead of an error (an empty list made accounts vanish from the pickers).
      const ck = "adacc:" + accountKey;
      let cached = null;
      try { cached = JSON.parse((await env.COSTS_KV.get(ck)) || "null"); } catch {}
      if (cached && Date.now() - cached.ts < 300000) return json({ accounts: cached.data }, 200, origin);
      try {
        const custom = await loadCustomAccounts(env);
        const manual = custom[accountKey] && custom[accountKey].manualAccounts;
        let token = null;
        try { token = await tokenForAccountKey(env, accountKey); } catch (e) { if (!(manual && manual.length)) throw e; }
        let raw = manual && manual.length ? manual : null;
        if (!raw) raw = await nbGetAdAccountsForToken(token, accountKey, custom[accountKey] && custom[accountKey].orgId);
        const accounts = token ? await nbFillNames(env, token, accountKey, custom, raw) : raw;
        await env.COSTS_KV.put(ck, JSON.stringify({ ts: Date.now(), data: accounts }));
        return json({ accounts }, 200, origin);
      } catch (e) {
        if (cached && cached.data && cached.data.length) return json({ accounts: cached.data, stale: true }, 200, origin);
        return json({ error: "nb_ad_accounts_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    // read-only: the raw NewsBreak object of one ad (to see every flag NewsBreak puts on it, e.g. quality issues)
    if (url.pathname === "/nb/ad-raw" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accountKey = url.searchParams.get("accountKey"), adId = url.searchParams.get("adId");
      try {
        const token = await tokenForAccountKey(env, accountKey);
        const custom = await loadCustomAccounts(env);
        if (url.searchParams.get("entity") === "ad-account") {
          // read-only: the raw ad-account objects as NewsBreak returns them (to look for an account status/restriction field)
          let orgs = url.searchParams.get("orgId") ? [{ id: url.searchParams.get("orgId") }] : await nbGetAdminOrgs(token);
          if (!orgs.length && custom[accountKey] && custom[accountKey].orgId) orgs = [{ id: custom[accountKey].orgId }];
          else if (!orgs.length && NB_ORG_ID_FALLBACK[accountKey]) orgs = [{ id: NB_ORG_ID_FALLBACK[accountKey] }];
          if (!orgs.length) return json({ error: "no_orgs" }, 404, origin);
          const data = await nbApi(token, `ad-account/getGroupsByOrgIds?${orgs.map((o) => `orgIds=${encodeURIComponent(o.id)}`).join("&")}`, { method: "GET" });
          return json({ orgs, raw: data }, 200, origin);
        }
        const manual = custom[accountKey] && custom[accountKey].manualAccounts;
        const accs = url.searchParams.get("adAccountId") ? [{ id: url.searchParams.get("adAccountId") }] : (manual && manual.length ? manual : await nbGetAdAccountsForToken(token, accountKey, custom[accountKey] && custom[accountKey].orgId));
        for (const a of accs) {
          const entity = ["ad", "ad-set", "campaign"].includes(url.searchParams.get("entity")) ? url.searchParams.get("entity") : "ad";
          const ad = (await nbGetList(entity, token, a.id)).find((x) => String(x.id) === String(adId));
          if (ad) return json({ ad }, 200, origin);
        }
        return json({ error: "not_found" }, 404, origin);
      } catch (e) {
        return json({ error: "nb_ad_raw_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    // read-only diagnostic: one-day report of one account with the chosen dimensions (e.g. AD,PLACEMENT)
    if (url.pathname === "/nb/report-probe" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accountKey = url.searchParams.get("accountKey");
      const day = url.searchParams.get("day") || shiftDayKeySP(todayKeySaoPaulo(), -1);
      const dims = String(url.searchParams.get("dimensions") || "AD,PLACEMENT").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !dims.length || dims.some((d) => ["DATE", "HOUR", "AD_ACCOUNT", "CAMPAIGN", "AD_SET", "AD", "PLACEMENT"].indexOf(d) === -1)) return json({ error: "invalid_params" }, 400, origin);
      try {
        const token = await tokenForAccountKey(env, accountKey);
        const rows = await nbFetchReport(token, { fixed: day }, dims, ["IMPRESSION"]);
        return json({ day, dims, count: rows.length, rows: rows.slice(0, 500).map((r) => { const ids = {}; for (const [k2, v] of Object.entries(r)) if (typeof v !== "object" && !/decimal|^cost$|^click$|^impression$|^cpc$/i.test(k2)) ids[k2] = v; return { ...ids, ...nbRowToDoc(r) }; }) }, 200, origin);
      } catch (e) {
        return json({ error: "report_probe_failed", detail: String((e && e.message) || e).slice(0, 200) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/tracking-id" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accountKey = url.searchParams.get("accountKey");
      const adAccountId = url.searchParams.get("adAccountId");
      try {
        const token = await tokenForAccountKey(env, accountKey);
        const trackingId = await nbFindTrackingId(token, adAccountId);
        return json({ trackingId }, 200, origin);
      } catch (e) {
        return json({ error: "nb_tracking_id_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/links" && request.method === "GET") {
      const links = await loadLinks(env);
      return json({ links }, 200, origin);
    }

    if (url.pathname === "/links" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { adAccountId, accountKey, accountName, url: linkUrl } = body || {};
      if (!adAccountId || !linkUrl) return json({ error: "invalid_fields" }, 400, origin);
      // numeric keys are NewsBreak ad accounts (MGID links are "MGID:..." and have another shape)
      const linkBad = !/#./.test(String(adAccountId)) ? "escolha o nicho do link" : /^\d+#/.test(String(adAccountId)) ? nbLinkProblem(linkUrl) : "";
      // plain text on purpose: a page opened before the lock reads the answer as JSON, so this makes it fail cleanly
      // instead of emptying its list (or deleting the old key when the niche was changed in the same edit)
      if (linkBad) {
        const refused = json({}, 400, origin);
        return new Response("Link recusado: " + linkBad, { status: 400, headers: { ...Object.fromEntries(refused.headers), "Content-Type": "text/plain; charset=utf-8" } });
      }
      const links = await loadLinks(env);
      links[adAccountId] = { accountKey, accountName, url: linkUrl, updatedAt: new Date().toISOString() };
      await saveLinks(env, links);
      return json({ links }, 200, origin);
    }

    if (url.pathname.startsWith("/links/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const adAccountId = decodeURIComponent(url.pathname.split("/")[2] || "");
      if (!adAccountId) return json({ error: "missing_id" }, 400, origin);
      const links = await loadLinks(env);
      delete links[adAccountId];
      await saveLinks(env, links);
      return json({ links }, 200, origin);
    }

    if (url.pathname === "/copy-presets" && request.method === "GET") {
      const items = await loadCopyPresets(env);
      return json({ items }, 200, origin);
    }

    if (url.pathname === "/cc-settings" && request.method === "GET") {
      const settings = await loadCcSettings(env);
      return json({ settings }, 200, origin);
    }

    if (url.pathname === "/cc-settings" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const prev = await loadCcSettings(env);
      const settings = {
        brandName: String(body.brandName || "").slice(0, 100),
        logoLibraryId: body.logoLibraryId || null,
        // the MGID general UTMs live here too; a save that does not mention them keeps what was there
        ...(body.mgidUtm !== undefined ? { mgidUtm: String(body.mgidUtm || "").slice(0, 2000) } : prev.mgidUtm !== undefined ? { mgidUtm: prev.mgidUtm } : {}),
        ...(body.taboolaUtm !== undefined ? { taboolaUtm: String(body.taboolaUtm || "").slice(0, 2000) } : prev.taboolaUtm !== undefined ? { taboolaUtm: prev.taboolaUtm } : {}),
      };
      await saveCcSettings(env, settings);
      return json({ settings }, 200, origin);
    }

    if (url.pathname === "/niche-presets" && request.method === "GET") {
      const presets = await loadNichePresets(env);
      return json({ presets }, 200, origin);
    }

    if (url.pathname === "/niche-presets" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const niche = normFolderPath(body.niche);
      if (!niche || niche === "logo" || niche.includes("/")) return json({ error: "invalid_niche" }, 400, origin);
      const preset = body.preset;
      if (!preset || typeof preset !== "object" || JSON.stringify(preset).length > 8000) return json({ error: "invalid_preset" }, 400, origin);
      const presets = await loadNichePresets(env);
      presets[niche] = { ...preset, updatedAt: new Date().toISOString() };
      await saveNichePresets(env, presets);
      return json({ presets }, 200, origin);
    }

    if (url.pathname.startsWith("/niche-presets/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const niche = normFolderPath(decodeURIComponent(url.pathname.split("/")[2] || ""));
      const presets = await loadNichePresets(env);
      delete presets[niche];
      await saveNichePresets(env, presets);
      return json({ presets }, 200, origin);
    }

    if (url.pathname === "/brand-presets" && request.method === "GET") {
      const items = await loadBrandPresets(env);
      return json({ items }, 200, origin);
    }

    if (url.pathname === "/brand-presets" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { brandName, logoLibraryId, logoLabel } = body || {};
      if (!brandName || !logoLibraryId) return json({ error: "invalid_fields" }, 400, origin);
      const items = await loadBrandPresets(env);
      const entry = {
        id: crypto.randomUUID(),
        brandName: String(brandName).slice(0, 100),
        logoLibraryId: String(logoLibraryId),
        logoLabel: String(logoLabel || "").slice(0, 100),
        createdAt: new Date().toISOString(),
      };
      items.push(entry);
      await saveBrandPresets(env, items);
      return json({ items }, 201, origin);
    }

    if (url.pathname.startsWith("/brand-presets/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const id = url.pathname.split("/")[2];
      if (!id) return json({ error: "missing_id" }, 400, origin);
      const items = await loadBrandPresets(env);
      const next = items.filter((i) => i.id !== id);
      await saveBrandPresets(env, next);
      return json({ items: next }, 200, origin);
    }

    if (url.pathname === "/account-settings" && request.method === "GET") {
      const settings = await loadAccountSettings(env);
      return json({ settings }, 200, origin);
    }

    if (url.pathname === "/account-settings" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      if (!body.key || typeof body.active !== "boolean") return json({ error: "invalid_fields" }, 400, origin);
      const settings = await loadAccountSettings(env);
      const prev = settings[body.key];
      if (body.active) settings[body.key] = { active: true };
      else if (prev && prev.active === false) settings[body.key] = prev.since ? { active: false, since: prev.since } : { active: false };
      else settings[body.key] = { active: false, since: todayKeySaoPaulo() };
      await saveAccountSettings(env, settings);
      await env.COSTS_KV.delete("live_campanhas");
      await env.COSTS_KV.delete("live_painel");
      return json({ settings }, 200, origin);
    }

    if (url.pathname === "/accounts" && request.method === "GET") {
      const custom = await loadCustomAccounts(env);
      const accounts = Object.keys(custom).map((k) => ({ key: k, label: custom[k].label, createOnly: !!custom[k].createOnly }));
      return json({ accounts }, 200, origin);
    }

    if (url.pathname === "/accounts" && request.method === "POST") {
      const authKey = request.headers.get("X-Access-Key");
      if (authKey !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const label = String(body.label || "").trim().slice(0, 60);
      const token = String(body.token || "").trim();
      const orgId = String(body.orgId || "").trim() || null;
      if (!label) return json({ error: "missing_label" }, 400, origin);
      if (!token) return json({ error: "missing_token" }, 400, origin);
      let slug = label.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "conta";
      const custom = await loadCustomAccounts(env);
      let finalKey = slug;
      let n = 2;
      while (NB_TOKEN_ENV[finalKey] || custom[finalKey]) { finalKey = `${slug}-${n}`; n++; }
      custom[finalKey] = { label, token, orgId };
      await saveCustomAccounts(env, custom);
      const accounts = Object.keys(custom).map((k) => ({ key: k, label: custom[k].label }));
      return json({ accounts, key: finalKey }, 201, origin);
    }

    if (url.pathname.match(/^\/accounts\/[^/]+\/create-only$/) && request.method === "POST") {
      const authKey = request.headers.get("X-Access-Key");
      if (authKey !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accKey = decodeURIComponent(url.pathname.split("/")[2]);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const custom = await loadCustomAccounts(env);
      if (!custom[accKey]) return json({ error: "not_found" }, 404, origin);
      custom[accKey].createOnly = body.createOnly === true;
      await saveCustomAccounts(env, custom);
      await env.COSTS_KV.delete("live_painel");
      await env.COSTS_KV.delete("live_campanhas");
      return json({ ok: true, createOnly: custom[accKey].createOnly }, 200, origin);
    }

    if (url.pathname.match(/^\/accounts\/[^/]+\/org-id$/) && request.method === "POST") {
      const authKey = request.headers.get("X-Access-Key");
      if (authKey !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accKey = decodeURIComponent(url.pathname.split("/")[2]);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const orgId = String(body.orgId || "").trim();
      if (!orgId) return json({ error: "missing_org_id" }, 400, origin);
      const custom = await loadCustomAccounts(env);
      if (!custom[accKey]) return json({ error: "not_found" }, 404, origin);
      custom[accKey].orgId = orgId;
      await saveCustomAccounts(env, custom);
      return json({ ok: true }, 200, origin);
    }

    if (url.pathname.match(/^\/accounts\/[^/]+\/manual-accounts$/) && request.method === "POST") {
      const authKey = request.headers.get("X-Access-Key");
      if (authKey !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accKey = decodeURIComponent(url.pathname.split("/")[2]);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const accounts = Array.isArray(body.accounts) ? body.accounts : [];
      const cleaned = accounts
        .map((a) => ({ id: String(a.id || "").trim(), name: String(a.name || "").trim() }))
        .filter((a) => a.id);
      if (!cleaned.length) return json({ error: "missing_accounts" }, 400, origin);
      const custom = await loadCustomAccounts(env);
      if (!custom[accKey]) return json({ error: "not_found" }, 404, origin);
      custom[accKey].manualAccounts = cleaned;
      await saveCustomAccounts(env, custom);
      return json({ ok: true, accounts: cleaned }, 200, origin);
    }

    if (url.pathname.match(/^\/accounts\/[^/]+$/) && request.method === "DELETE") {
      const authKey = request.headers.get("X-Access-Key");
      if (authKey !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const accKey = decodeURIComponent(url.pathname.split("/")[2]);
      const custom = await loadCustomAccounts(env);
      delete custom[accKey];
      await saveCustomAccounts(env, custom);
      const accounts = Object.keys(custom).map((k) => ({ key: k, label: custom[k].label }));
      return json({ accounts }, 200, origin);
    }

    if (url.pathname === "/copy-presets" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { headline, description, niche } = body || {};
      if (!headline || !description) return json({ error: "invalid_fields" }, 400, origin);
      const items = await loadCopyPresets(env);
      const entry = {
        id: crypto.randomUUID(),
        headline: String(headline).slice(0, 200),
        description: String(description).slice(0, 300),
        niche: String(niche || "").trim().toUpperCase().slice(0, 12) || null,
        createdAt: new Date().toISOString(),
      };
      items.push(entry);
      await saveCopyPresets(env, items);
      return json({ items }, 201, origin);
    }

    if (url.pathname.startsWith("/copy-presets/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const id = url.pathname.split("/")[2];
      if (!id) return json({ error: "missing_id" }, 400, origin);
      const items = await loadCopyPresets(env);
      const next = items.filter((i) => i.id !== id);
      await saveCopyPresets(env, next);
      return json({ items: next }, 200, origin);
    }

    if (url.pathname === "/nb/campaign" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      try {
        const token = await tokenForAccountKey(env, body.accountKey);
        const campaign = await nbCreateCampaign(token, body);
        return json({ campaign }, 201, origin);
      } catch (e) {
        return json({ error: "nb_create_campaign_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/adset" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      try {
        const token = await tokenForAccountKey(env, body.accountKey);
        const { accountKey, ...fields } = body;
        const adSet = await nbCreateAdSet(token, fields);
        return json({ adSet }, 201, origin);
      } catch (e) {
        return json({ error: "nb_create_adset_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/upload-asset" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      try {
        const token = await tokenForAccountKey(env, body.accountKey);
        const items = await loadLibrary(env);
        const meta = items.find((i) => i.id === body.libraryId);
        if (!meta) return json({ error: "library_item_not_found" }, 404, origin);
        const rawBytes = await env.COSTS_KV.get(`library-blob:${body.libraryId}`, { type: "arrayBuffer" });
        if (!rawBytes) return json({ error: "library_item_not_found" }, 404, origin);
        const bytes = stripMetadataBytes(rawBytes, meta.contentType);
        const uploaded = await nbUploadAsset(token, {
          adAccountId: body.adAccountId,
          bytes,
          filename: meta.filename || meta.name,
          contentType: meta.contentType,
          mediaName: body.mediaName || meta.name,
        });
        return json({ asset: uploaded }, 201, origin);
      } catch (e) {
        return json({ error: "nb_upload_asset_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/entity-status" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { accountKey, entityType, id, status } = body;
      if (!["campaign", "adset", "ad"].includes(entityType) || !id || !["ON", "OFF"].includes(status)) {
        return json({ error: "invalid_body" }, 400, origin);
      }
      try {
        const token = await tokenForAccountKey(env, accountKey);
        if (entityType === "campaign") await nbSetCampaignStatus(token, id, status);
        else if (entityType === "adset") await nbSetAdSetStatus(token, id, status);
        else await nbSetAdStatus(token, id, status);
        await env.COSTS_KV.delete("live_campanhas");
        return json({ ok: true }, 200, origin);
      } catch (e) {
        return json({ error: "nb_entity_status_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/adset-schedule" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { accountKey, id } = body;
      // endTime in epoch seconds; null/omitted = "no end date" (same sentinel the creation form uses)
      const endTime = body.endTime == null ? 2146878847 : Number(body.endTime);
      if (!id || !isFinite(endTime) || endTime <= 0) return json({ error: "invalid_body" }, 400, origin);
      try {
        const token = await tokenForAccountKey(env, accountKey);
        await nbApi(token, `ad-set/update/${id}`, { method: "PUT", body: JSON.stringify({ endTime }) });
        await env.COSTS_KV.delete("live_campanhas");
        return json({ ok: true, endTime }, 200, origin);
      } catch (e) {
        return json({ error: "nb_adset_schedule_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/adset-budget" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { accountKey, id } = body;
      const cents = Math.round(Number(body.budget) * 100);
      if (!id || !isFinite(cents) || cents <= 0) return json({ error: "invalid_body" }, 400, origin);
      try {
        const token = await tokenForAccountKey(env, accountKey);
        await nbSetAdSetBudget(token, id, cents, body.budgetType);
        await env.COSTS_KV.delete("live_campanhas");
        return json({ ok: true }, 200, origin);
      } catch (e) {
        return json({ error: "nb_adset_budget_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/ad-update" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { accountKey, id, fields } = body;
      if (!id || !fields || typeof fields !== "object") return json({ error: "invalid_body" }, 400, origin);
      const newLink = fields.creative && fields.creative.clickThroughUrl;
      if (newLink && nbLinkProblem(newLink)) return json({ error: "invalid_nb_link", detail: "Anúncio não alterado, link com erro: " + nbLinkProblem(newLink) }, 400, origin);
      try {
        const token = await tokenForAccountKey(env, accountKey);
        let out;
        for (let attempt = 0; ; attempt++) {
          try {
            out = await nbApi(token, `ad/update/${id}`, { method: "PUT", body: JSON.stringify(fields) });
            break;
          } catch (err) {
            if (err.nbRaw || attempt >= 2) throw err;
            await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
          }
        }
        await env.COSTS_KV.delete("live_campanhas");
        return json({ ok: true, ad: out }, 200, origin);
      } catch (e) {
        return json({ error: "nb_ad_update_failed", detail: String(e.message || e), nb: e.nbRaw || null }, 502, origin);
      }
    }

    // creative details of chosen ads (any status), to edit them in bulk from Campanhas: [{accountKey, adAccountId, ids:[...]}]
    if (url.pathname === "/nb/ads-detail" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const groups = Array.isArray(body.items) ? body.items.slice(0, 20) : [];
      try {
        const out = {};
        for (const g of groups) {
          const token = await tokenForAccountKey(env, g.accountKey);
          const want = new Set((g.ids || []).map(String));
          let list;
          for (let attempt = 0; ; attempt++) {
            try { list = await nbGetList("ad", token, g.adAccountId); break; } catch (e) { if (attempt >= 2) throw e; await new Promise((r) => setTimeout(r, 1200 * (attempt + 1))); }
          }
          for (const ad of list) {
            if (!want.has(String(ad.id))) continue;
            const c = (ad.creative && ad.creative.content) || {};
            out[ad.id] = { id: ad.id, name: ad.name, creativeType: ad.creative && ad.creative.type, assetUrl: c.assetUrl, headline: c.headline, description: c.description, brandName: c.brandName, callToAction: c.callToAction, clickThroughUrl: c.clickThroughUrl, logoUrl: c.logoUrl };
          }
        }
        return json({ ads: out }, 200, origin);
      } catch (e) {
        return json({ error: "nb_ads_detail_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    // rename an ad, ad set or campaign (used when a creative is swapped: the number in the names must follow the new creative)
    if (url.pathname === "/nb/rename" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { accountKey, entityType, id } = body;
      const name = String(body.name || "").trim();
      const path = { ad: "ad", adset: "ad-set", campaign: "campaign" }[entityType];
      if (!path || !id || name.length < 3 || name.length > 200) return json({ error: "invalid_body" }, 400, origin);
      try {
        const token = await tokenForAccountKey(env, accountKey);
        let out;
        for (let attempt = 0; ; attempt++) {
          try { out = await nbApi(token, `${path}/update/${id}`, { method: "PUT", body: JSON.stringify({ name }) }); break; }
          catch (err) { if (err.nbRaw || attempt >= 2) throw err; await new Promise((r) => setTimeout(r, 1200 * (attempt + 1))); }
        }
        await env.COSTS_KV.delete("live_campanhas");
        return json({ ok: true }, 200, origin);
      } catch (e) {
        return json({ error: "nb_rename_failed", detail: String((e && e.message) || e), nb: e.nbRaw || null }, 502, origin);
      }
    }

    if (url.pathname === "/nb/ad" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      try {
        const token = await tokenForAccountKey(env, body.accountKey);
        const { accountKey, productUrl, assetMediaId, adAccountId, ...fields } = body;
        const linkBad = nbLinkProblem((fields.creative || {}).clickThroughUrl);
        if (linkBad) return json({ error: "invalid_nb_link", detail: "Anúncio não criado, link com erro: " + linkBad }, 400, origin);
        try {
          const ad = await nbCreateAd(token, fields);
          return json({ ad }, 201, origin);
        } catch (e) {
          // the account now requires a Product URL, which only the Ad Manager's own endpoint accepts
          if (/product url/i.test(String((e && e.message) || e))) {
            const ad = await novaCreateAd(env, accountKey, adAccountId, fields, { productUrl: productUrl || (fields.creative || {}).clickThroughUrl, assetMediaId });
            return json({ ad }, 201, origin);
          }
          throw e;
        }
      } catch (e) {
        return json({ error: "nb_create_ad_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname.startsWith("/balance-rules")) {
      if (request.method === "GET") return json({ rules: await loadBalanceRules(env) }, 200, origin);
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const rules = (await loadBalanceRules(env)).slice();
      if (request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const idx = body && body.id ? rules.findIndex((r) => r.id === body.id) : -1;
        const c = cleanBalanceRule(body || {}, idx >= 0 ? rules[idx].id : undefined);
        if (c.error) return json({ error: c.error }, 400, origin);
        if (idx >= 0) rules[idx] = c.rule; else if (rules.length >= 30) return json({ error: "too_many_rules" }, 400, origin); else rules.push(c.rule);
        await env.COSTS_KV.put("balance_rules", JSON.stringify(rules));
        return json({ rules }, 200, origin);
      }
      if (request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.split("/")[2] || "");
        const next = rules.filter((r) => r.id !== id);
        await env.COSTS_KV.put("balance_rules", JSON.stringify(next));
        return json({ rules: next }, 200, origin);
      }
    }

    if (url.pathname === "/history" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      try { return json(await getCached(env, "history", 300, () => computeHistory(env)), 200, origin); }
      catch (e) { return json({ error: "history_failed" }, 502, origin); }
    }

    // Ad Manager web session per account (see novaCreateAd): list without secrets, save (validated), remove
    if (url.pathname === "/nova-session" || url.pathname.startsWith("/nova-session/")) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const sessions = await novaSessions(env);
      if (request.method === "GET") return json({ sessions: Object.entries(sessions).map(([k, v]) => ({ accountKey: k, expiresAt: v.exp || null, expired: !!(v.exp && v.exp < Date.now()), savedAt: v.at })) }, 200, origin);
      if (request.method === "POST") {
        let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const accountKey = String(body.accountKey || ""), token = String(body.token || "").trim().replace(/^Bearer\s+/i, "").replace(/^nb_nova_t=/, "");
        if (!accountKey || !/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return json({ error: "token_invalid", detail: "Isso não parece o token do Ad Manager (começa com eyJ…)." }, 400, origin);
        const exp = jwtExpMs(token);
        if (exp && exp < Date.now()) return json({ error: "token_expired", detail: "Esse token já venceu. Copie de novo no Ad Manager." }, 400, origin);
        try { await novaFetch(token, "/users/current"); } catch (e) { return json({ error: "token_rejected", detail: "A NewsBreak não aceitou esse token. Confirme que você está logado no Ad Manager e copie de novo." }, 400, origin); }
        sessions[accountKey] = { token, exp, at: Date.now() };
        await env.COSTS_KV.put("nova_sessions", JSON.stringify(sessions));
        return json({ ok: true, expiresAt: exp }, 200, origin);
      }
      if (request.method === "DELETE") {
        delete sessions[decodeURIComponent(url.pathname.split("/")[2] || "")];
        await env.COSTS_KV.put("nova_sessions", JSON.stringify(sessions));
        return json({ ok: true }, 200, origin);
      }
    }

    // activity log (actions + errors, 30 days)
    if (url.pathname === "/log" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const days = Math.max(1, Math.min(LOG_DAYS, parseInt(url.searchParams.get("days") || "1", 10) || 1));
      const skipToday = url.searchParams.get("from") === "yesterday";
      const keys = [];
      for (let i = skipToday ? 1 : 0; i < (skipToday ? 2 : days); i++) keys.push("log:" + logDayKey(Date.now() - i * 86400000));
      const lists = await Promise.all(keys.map(async (k) => { try { return await logReadDay(env, k.slice(4)); } catch { return []; } }));
      const entries = lists.flat().sort((a, b) => b.ts - a.ts).slice(0, 5000);
      return json({ entries, days: LOG_DAYS }, 200, origin);
    }
    if (url.pathname === "/log/client" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const msg = logClip(body && body.message, 200);
      if (!msg) return json({ error: "invalid_body" }, 400, origin);
      await logErrorOnce(env, "client:" + msg.slice(0, 80), { src: "tela", type: "erro", label: "Erro na tela", item: logClip(body.view, 40), err: msg });
      return json({ ok: true }, 200, origin);
    }

    // history of campaigns launched from "Criar campanha": one item per campaign/account, newest first, last 600
    if (url.pathname === "/cc-history") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const load = async () => { try { const v = JSON.parse((await env.COSTS_KV.get("cc_history")) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
      if (request.method === "GET") return json({ items: await load() }, 200, origin);
      if (request.method === "POST") {
        let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const it = body && body.item;
        if (!it || typeof it.id !== "string" || !it.id || it.id.length > 40) return json({ error: "invalid_body" }, 400, origin);
        const str = (v, n) => String(v == null ? "" : v).slice(0, n);
        const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };
        const clean = {
          id: str(it.id, 40), at: num(it.at) || Date.now(), end: num(it.end) || Date.now(), platform: str(it.platform || "NB", 10),
          acc: str(it.acc, 120), accId: str(it.accId, 60), name: str(it.name, 256), niche: str(it.niche, 20),
          campaignId: str(it.campaignId, 60), adsets: num(it.adsets), ads: num(it.ads), adsOk: num(it.adsOk),
          status: it.status === "ok" ? "ok" : "error", error: str(it.error, 400),
          creatives: Array.isArray(it.creatives) ? it.creatives.slice(0, 20).map((c) => str(c, 120)) : [],
        };
        const items = (await load()).filter((x) => x && x.id !== clean.id);
        items.push(clean);
        items.sort((a, b) => (b.at || 0) - (a.at || 0));
        await env.COSTS_KV.put("cc_history", JSON.stringify(items.slice(0, 600)));
        return json({ ok: true, item: clean }, 200, origin);
      }
      return json({ error: "method_not_allowed" }, 405, origin);
    }

    // rejected ads the user no longer cares about: they stay listed (dimmed) but never notify
    if (url.pathname === "/rej-ignored") {
      const load = async () => { try { return JSON.parse((await env.COSTS_KV.get("rej_ignored")) || "{}"); } catch { return {}; } };
      if (request.method === "GET") return json({ ids: Object.keys(await load()) }, 200, origin);
      if (request.method === "POST") {
        const key = request.headers.get("X-Access-Key");
        if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
        let body;
        try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const ids = (Array.isArray(body && body.ids) ? body.ids : []).map(String).filter((x) => /^\d{5,30}$/.test(x)).slice(0, 200);
        if (!ids.length) return json({ error: "invalid_body" }, 400, origin);
        const map = await load();
        for (const id of ids) { if (body.ignored === false) delete map[id]; else map[id] = Date.now(); }
        const keep = Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 2000);
        const out = Object.fromEntries(keep);
        await env.COSTS_KV.put("rej_ignored", JSON.stringify(out));
        return json({ ids: Object.keys(out) }, 200, origin);
      }
    }

    // saved column views of the Campanhas table (order + visibility + widths), shared by every device
    if (url.pathname.startsWith("/col-presets")) {
      const load = async () => { try { return JSON.parse((await env.COSTS_KV.get("col_presets")) || "[]"); } catch { return []; } };
      if (request.method === "GET") return json({ presets: await load() }, 200, origin);
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const presets = await load();
      if (request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const name = String((body && body.name) || "").trim().slice(0, 40);
        const cols = Array.isArray(body && body.cols) ? body.cols.map(String).filter((c) => /^[A-Za-z]{2,20}$/.test(c)).slice(0, 40) : [];
        if (!name || !cols.length) return json({ error: "invalid_body" }, 400, origin);
        const order = Array.isArray(body && body.order) ? body.order.map(String).filter((c) => /^[A-Za-z]{2,20}$/.test(c)).slice(0, 40) : [];
        const widths = {};
        for (const [k, v] of Object.entries((body && body.widths) || {})) { const n = Number(v); if (/^[A-Za-z]{2,20}$/.test(k) && isFinite(n) && n >= 40 && n <= 1200) widths[k] = Math.round(n); }
        const i = presets.findIndex((p) => p.name.toLowerCase() === name.toLowerCase());
        const entry = { id: i >= 0 ? presets[i].id : crypto.randomUUID(), name, cols, order, widths };
        if (i >= 0) presets[i] = entry; else if (presets.length >= 30) return json({ error: "too_many" }, 400, origin); else presets.push(entry);
        await env.COSTS_KV.put("col_presets", JSON.stringify(presets));
        return json({ presets }, 200, origin);
      }
      if (request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.split("/")[2] || "");
        const next = presets.filter((p) => p.id !== id);
        await env.COSTS_KV.put("col_presets", JSON.stringify(next));
        return json({ presets: next }, 200, origin);
      }
    }

    if (url.pathname === "/saldo/costs" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      try {
        return json(await getCached(env, "saldo_costs", 60, () => computeSaldoCosts(env)), 200, origin);
      } catch (e) {
        return json({ error: "saldo_costs_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    if (url.pathname === "/rank" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const days = url.searchParams.get("days") || "30";
      if (!RK_RANGES[days]) return json({ error: "invalid_days" }, 400, origin);
      try {
        const data = await getCached(env, "rank:" + days, 45, () => computeRank(env, days));
        return json({ ...data, backfilled: !!(await env.COSTS_KV.get("rk_backfilled")) }, 200, origin);
      } catch (e) {
        return json({ error: "rank_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    if (url.pathname === "/rank/backfill" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      try {
        const diag = await rkRefresh(env, { backfill: true });
        for (const k of ["7", "30", "all"]) await env.COSTS_KV.delete("rank:" + k);
        return json(diag, 200, origin);
      } catch (e) {
        return json({ error: "rank_backfill_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    if (url.pathname === "/rank/default-niche" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const niche = String(body.niche || "").trim().toUpperCase();
      if (niche) {
        const codes = await rkNicheCodes(env);
        if (!codes.has(niche)) return json({ error: "unknown_niche" }, 400, origin);
        await env.COSTS_KV.put("rk_default_niche", niche);
      } else await env.COSTS_KV.delete("rk_default_niche");
      for (const k of ["7", "30", "all"]) await env.COSTS_KV.delete("rank:" + k);
      return json({ ok: true, niche }, 200, origin);
    }

    if (url.pathname === "/rank/niche" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const ids = Array.isArray(body.campaignIds) ? body.campaignIds.map(String).filter(Boolean).slice(0, 500) : [];
      const niche = String(body.niche || "").trim().toUpperCase();
      if (!ids.length) return json({ error: "no_campaigns" }, 400, origin);
      if (niche) {
        const codes = await rkNicheCodes(env);
        if (!codes.has(niche)) return json({ error: "unknown_niche" }, 400, origin);
      }
      const map = await rkLoadNicheMap(env);
      for (const id of ids) { if (niche) map[id] = niche; else delete map[id]; }
      await env.COSTS_KV.put("rk_niche_map", JSON.stringify(map));
      for (const k of ["7", "30", "all"]) await env.COSTS_KV.delete("rank:" + k);
      return json({ ok: true, count: ids.length }, 200, origin);
    }

    if (["/dash/nb", "/dash/mgid", "/dash/hours"].indexOf(url.pathname) !== -1 && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "", today = todayKeySaoPaulo();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to || to > today) return json({ error: "invalid_range" }, 400, origin);
      const kind = url.pathname.slice(6), compute = { nb: computeDashNb, mgid: computeDashMgid, hours: computeDashHours }[kind];
      try {
        const data = await getCached(env, "dash2:" + kind + ":" + from + ":" + to, to === today ? { nb: 90, mgid: 180, hours: 300 }[kind] : 900, () => compute(env, from, to),
          (d) => !(d.failedAccounts && d.failedAccounts.length) && !(d.failed && d.failed.length) && !(d.accounts && d.accounts.some((x) => !x.ok)) && !/ainda lendo/.test(d.rtError || "")); // never keep a partial answer
        return json(data, 200, origin);
      } catch (e) {
        return json({ error: "dash_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    if (url.pathname === "/metrics" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let range = url.searchParams.get("range") || "TODAY", cacheKey = "metrics:" + range, ttl = range === "TODAY" ? 15 : 60;
      if (range === "FIXED") {
        const d = url.searchParams.get("date") || "";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d > todayKeySaoPaulo()) return json({ error: "invalid_date" }, 400, origin);
        range = { fixed: d }; cacheKey = "metrics:FIXED:" + d; ttl = d === todayKeySaoPaulo() ? 15 : 300;
      } else if (METRIC_RANGES.indexOf(range) === -1) return json({ error: "invalid_range" }, 400, origin);
      try {
        const data = await getCached(env, cacheKey, ttl, () => computeMetricsByLevel(env, range), (d) => !(d.failedAccounts && d.failedAccounts.length)); // never keep a partial answer
        return json(data, 200, origin);
      } catch (e) {
        return json({ error: "metrics_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    if (url.pathname === "/nb/entity-delete" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const { accountKey, entityType, id } = body;
      const path = { campaign: "campaign/delete/", adset: "ad-set/delete/", ad: "ad/delete/" }[entityType];
      if (!path || !id || !/^\d+$/.test(String(id)) || body.confirm !== true) return json({ error: "invalid_body" }, 400, origin);
      try {
        const token = await tokenForAccountKey(env, accountKey);
        await nbApi(token, path + id, { method: "DELETE" });
        await env.COSTS_KV.delete("live_campanhas");
        return json({ ok: true }, 200, origin);
      } catch (e) {
        return json({ error: "nb_entity_delete_failed", detail: String(e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/rules" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const rules = await loadRules(env);
      const logRaw = await env.COSTS_KV.get("rules_log");
      const hb = await env.COSTS_KV.get("cron_heartbeat");
      return json({ rules, log: (logRaw ? JSON.parse(logRaw) : []).slice(0, 100), heartbeat: hb ? JSON.parse(hb) : null }, 200, origin);
    }

    if (url.pathname === "/rules" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const rules = await loadRules(env);
      const idx = body && body.id ? rules.findIndex((r) => r.id === body.id) : -1;
      const cleaned = cleanRule(body || {}, idx >= 0 ? rules[idx].id : null);
      if (cleaned.error) return json({ error: cleaned.error }, 400, origin);
      if (idx >= 0) rules[idx] = cleaned.rule; else rules.push(cleaned.rule);
      if (rules.length > 100) return json({ error: "too_many_rules" }, 400, origin);
      await saveRules(env, rules);
      return json({ rules }, 200, origin);
    }

    if (url.pathname.startsWith("/rules/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const id = decodeURIComponent(url.pathname.split("/")[2] || "");
      const rules = (await loadRules(env)).filter((r) => r.id !== id);
      await saveRules(env, rules);
      return json({ rules }, 200, origin);
    }

    if (url.pathname === "/rules/preview" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      try {
        const data = await getCached(env, "live_campanhas", 10, () => computeLiveCampanhas(env));
        const lifeErrors = [];
        const life = await fetchLifetimeAdsetMetrics(env, lifeErrors);
        const rules = await loadRules(env);
        const stateRaw = await env.COSTS_KV.get("rules_state");
        const { plan, evaluated } = planRules(data, life, rules, stateRaw ? JSON.parse(stateRaw) : {});
        const near = [];
        for (const c of data.campaigns || []) {
          if (c.status !== "ON" || !life[c.accountKey]) continue;
          for (const s of c.adSets || []) {
            if (s.status !== "ON") continue;
            const mt = life[c.accountKey][s.id] || { cost: 0, ic: 0, venda: 0 };
            if (mt.cost > 0) near.push({ account: c.adAccountName, campaign: c.name, adset: s.name, cost: mt.cost, ic: mt.ic, sales: mt.venda, budget: s.budget });
          }
        }
        near.sort((a, b) => b.cost - a.cost);
        return json({
          lifeAccounts: Object.keys(life), lifeErrors,
          evaluated,
          wouldDo: plan.map((p) => ({ rule: p.rule.name, action: p.kind, account: p.accountLabel, campaign: p.campaign, adset: p.adset, metrics: p.metrics, budget: p.budget })),
          activeAdsets: near.slice(0, 40),
        }, 200, origin);
      } catch (e) {
        return json({ error: "preview_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    if (url.pathname === "/integrations" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const saved = await loadIntegrations(env);
      return json({ integrations: INTEGRATIONS.map((i) => ({
        key: i.key, label: i.label, hint: i.hint,
        source: saved[i.key] && saved[i.key].value ? "app" : (env[i.key] ? "server" : null),
        tail: saved[i.key] && saved[i.key].value ? String(saved[i.key].value).slice(-4) : null,
        updatedAt: saved[i.key] ? saved[i.key].updatedAt : null,
      })) }, 200, origin);
    }

    if (url.pathname === "/integrations" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const spec = INTEGRATIONS.find((i) => i.key === (body && body.key));
      const value = String((body && body.value) || "").trim();
      if (!spec) return json({ error: "unknown_integration" }, 400, origin);
      if (value.length < 8 || value.length > 400 || /\s/.test(value)) return json({ error: "value_invalid" }, 400, origin);
      if (spec.key === "RT_MIRROR_URL" && !rtMirrorOf({ RT_MIRROR_URL: value })) return json({ error: "value_invalid" }, 400, origin);
      const saved = await loadIntegrations(env);
      saved[spec.key] = { value, updatedAt: Date.now() };
      await env.COSTS_KV.put("integrations", JSON.stringify(saved));
      await env.COSTS_KV.delete("live_painel");
      await env.COSTS_KV.delete("history");
      return json({ ok: true }, 200, origin);
    }

    if (url.pathname.startsWith("/integrations/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const k = decodeURIComponent(url.pathname.split("/")[2] || "");
      const saved = await loadIntegrations(env);
      delete saved[k];
      await env.COSTS_KV.put("integrations", JSON.stringify(saved));
      await env.COSTS_KV.delete("live_painel");
      return json({ ok: true }, 200, origin);
    }

    if (url.pathname === "/taboola/status" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const conns = (await loadConnections(env)).taboola || [];
      if (!conns.length) return json({ configured: false, connections: [] }, 200, origin);
      const data = await getCached(env, "taboola_status", 300, async () => {
        const out = [];
        for (const c of conns) {
          try { out.push({ id: c.id, name: c.name, ok: true, accounts: await taboolaAccounts(env, c), advertisers: (await taboolaAdvertisers(env, c).catch(() => [])).map((a) => ({ ...a, connection: c.id })) }); }
          catch (err) { const m = String((err && err.message) || err); const st = (m.match(/-> (\d{3})/) || [])[1]; out.push({ id: c.id, name: c.name, ok: false, status: st ? Number(st) : null, accounts: [] }); }
        }
        return out;
      });
      const okAny = data.some((c) => c.ok);
      return json({ configured: true, ok: okAny, status: okAny ? null : (data[0] && data[0].status) || null, accounts: data.flatMap((c) => c.accounts), advertisers: data.flatMap((c) => c.advertisers || []), connections: data }, 200, origin);
    }

    if (url.pathname.startsWith("/taboola/") && request.method === "GET" && ["overview", "sites", "items"].includes(url.pathname.split("/")[2])) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const kind = url.pathname.split("/")[2];
      const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "";
      const acct = url.searchParams.get("account") || "", camp = url.searchParams.get("campaign") || "";
      if (!TB_DATE.test(from) || !TB_DATE.test(to) || from > to) return json({ error: "bad_dates" }, 400, origin);
      if (!/^[A-Za-z0-9_\-]{0,120}$/.test(acct) || !/^[A-Za-z0-9_\-]{0,40}$/.test(camp)) return json({ error: "bad_params" }, 400, origin);
      if (kind === "items" && (!acct || !camp)) return json({ error: "need_account_and_campaign" }, 400, origin);
      if (!((await loadConnections(env)).taboola || []).length) return json({ error: "taboola_not_configured" }, 200, origin);
      const ttl = to >= todayKeySaoPaulo() ? 20 : 300;
      try {
        const fast = kind === "sites" && url.searchParams.get("fast") === "1";
        // same short cache as before, but anything changed from the page (budget, on/off, block) makes the next read fresh
        const ckey = `tb2_${kind}:${from}:${to}:${acct}:${camp}:${fast ? 1 : 0}`, bust = Number(await env.COSTS_KV.get("tb_bust")) || 0;
        let data = null;
        try { const c = JSON.parse((await env.COSTS_KV.get(ckey)) || "null"); if (c && Date.now() - c.ts < ttl * 1000 && c.ts > bust) data = c.data; } catch { data = null; }
        if (!data) {
          data = await (kind === "overview" ? computeTaboolaOverview(env, from, to) : kind === "sites" ? computeTaboolaSites(env, from, to, acct, camp, fast) : computeTaboolaItems(env, from, to, acct, camp));
          await env.COSTS_KV.put(ckey, JSON.stringify({ ts: Date.now(), data }), { expirationTtl: 3600 });
        }
        return json(data, 200, origin);
      } catch (err) { return json({ error: "taboola_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin); }
    }

    // lists for the "Criar campanha" form of Taboola: countries (shared by every account) and an account's conversion rules
    // Read-only: one campaign and its first ad exactly as Taboola returns them (to check field names against the real account).
    if (url.pathname === "/taboola/peek" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const acct = url.searchParams.get("account") || "", id = url.searchParams.get("campaign") || "", what = url.searchParams.get("what") || "campaign";
      const adv = (await taboolaAllAdvertisers(env)).find((a) => a.id === acct);
      if (!adv) return json({ error: "account_not_found" }, 404, origin);
      const q = String(url.searchParams.get("q") || "").toLowerCase().slice(0, 40);
      const has = (x) => !q || String(x || "").toLowerCase().includes(q);
      try {
        if (what === "groups") {
          const gid = url.searchParams.get("group") || "";
          const list = await taboolaFetch(env, adv.conn, `/api/1.0/${encodeURIComponent(adv.id)}/campaigns_group`);
          const one = gid ? await taboolaFetch(env, adv.conn, `/api/1.0/${encodeURIComponent(adv.id)}/campaigns_group/${encodeURIComponent(gid)}`) : null;
          return json({ list: (list && list.results) || list, group: one }, 200, origin);
        }
        if (what === "publishers") {
          const j = await taboolaFetch(env, adv.conn, `/api/1.0/${encodeURIComponent(adv.id)}/allowed-publishers/`);
          const all = (j && j.results) || [], hit = all.filter((p) => has(p.name) || has(p.account_id));
          return json({ total: all.length, metadata: (j && j.metadata) || null, matches: hit.length, types: [...new Set(all.map((p) => p.type))].slice(0, 10), sample: hit.slice(0, 80).map((p) => ({ id: p.id, name: p.name, account_id: p.account_id, type: p.type, partner_types: p.partner_types })) }, 200, origin);
        }
        if (what === "blocked") {
          const j = await taboolaFetch(env, adv.conn, `/api/1.0/${encodeURIComponent(adv.id)}/block-publisher`);
          const all = (j && j.sites) || [];
          return json({ total: all.length, matches: all.filter(has).length, sample: all.filter(has).slice(0, 80) }, 200, origin);
        }
        if (what === "conv") { // read-only: how conversions per pixel rule come in the site reports
          const day = tbAccountDay(adv), from = shiftDayKeySP(day, -6), out = { currency: adv.currency || null, from, to: day };
          try { const j = await taboolaFetch(env, adv.conn, `/api/1.0/${encodeURIComponent(adv.id)}/universal_pixel/conversion_rule`); out.rules = ((j && j.results) || []).slice(0, 30); }
          catch (e) { out.rules = { error: String((e && e.message) || e).slice(0, 160) }; }
          for (const [k, dim, extra] of [["multi", "site_breakdown", { include_multi_conversions: "true" }], ["plain", "site_breakdown", {}], ["campSite", "campaign_site_day_breakdown", { include_multi_conversions: "true" }]]) {
            try {
              const r = await taboolaReport(env, adv.conn, adv.id, "campaign-summary", dim, { start_date: from, end_date: day, ...extra });
              const rows = (r && r.results) || [], withConv = rows.filter((x) => tbNum(x.cpa_actions_num) > 0);
              const cr = await tbrConvRules(env, adv).catch(() => null), sc = cr ? tbrDynColumns(r, cr.sale) : null, ic = cr ? tbrDynColumns(r, cr.ic) : null;
              const sum = (cols, f) => rows.reduce((t, x) => t + (cols ? cols.reduce((u, id) => u + tbrDynValue(x, id), 0) : f(x)), 0);
              out[k] = { rows: rows.length, withConv: withConv.length, keys: Object.keys(rows[0] || {}), metadata: (r && r.metadata) || null, first: (withConv.length ? withConv : rows).slice(0, 2),
                read: { saleCols: sc, icCols: ic, sales: sc ? sum(sc) : null, ic: ic ? sum(ic) : null, total: sum(null, (x) => tbNum(x.cpa_actions_num)) } };
            } catch (e) { out[k] = { error: String((e && e.message) || e).slice(0, 200) }; }
          }
          return json(out, 200, origin);
        }
        if (what === "sites") {
          const day = tbAccountDay(adv), out = { day, timezone: adv.timezone || null };
          for (const [k, rep, dim, params] of [["realtime", "realtime-campaign-summary", "by_site", { start_date: `${day}T00:00:00`, end_date: `${day}T23:59:59` }], ["hourly", "campaign-summary", "site_breakdown", { start_date: day, end_date: day }]]) {
            try { const r = await taboolaReport(env, adv.conn, adv.id, rep, dim, params); const rows = (r && r.results) || []; out[k] = { rows: rows.length, noClick: rows.filter((x) => !tbNum(x.clicks)).length, first: rows.slice(0, 3), named: rows.filter((x) => q && (has(x.site) || has(x.site_name))).slice(0, 10) }; }
            catch (e) { out[k] = { error: String((e && e.message) || e).slice(0, 160) }; }
          }
          return json(out, 200, origin);
        }
        if (!/^\d{3,20}$/.test(id)) return json({ error: "bad_params" }, 400, origin);
        const base = `/api/1.0/${encodeURIComponent(adv.id)}/campaigns/${id}`;
        const campaign = await taboolaFetch(env, adv.conn, base);
        const items = await taboolaFetch(env, adv.conn, `${base}/items/`).catch(() => null);
        const list = (items && items.results) || [];
        return json({ campaign, firstItem: list[0] || null, itemCount: list.length,
          ...(what === "items" ? { items: list.map((i) => ({ id: String(i.id), title: i.title || "", thumbnail: i.thumbnail_url || null, name: (i.custom_data && i.custom_data.creative_name) || null, status: i.status || null, approval: i.approval_state || null, active: i.is_active !== false, creativeId: i.creative_id != null ? String(i.creative_id) : null })) } : {}) }, 200, origin);
      } catch (err) { return json({ error: "taboola_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin); }
    }
    if (url.pathname === "/taboola/groups" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const adv = (await taboolaAllAdvertisers(env)).find((a) => a.id === (url.searchParams.get("account") || ""));
      if (!adv) return json({ error: "account_not_found" }, 404, origin);
      try { return json({ account: adv.id, groups: await taboolaGroups(env, adv) }, 200, origin); }
      catch (err) { const m = String((err && err.message) || err); return json({ error: "taboola_error", status: Number((m.match(/-> (\d{3})/) || [])[1]) || null }, 502, origin); }
    }

    if (url.pathname === "/taboola/dict" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const kind = url.searchParams.get("kind") || "", acct = url.searchParams.get("account") || "";
      if (!["countries", "conversions"].includes(kind) || !/^[A-Za-z0-9_\-]{0,120}$/.test(acct)) return json({ error: "bad_params" }, 400, origin);
      try {
        if (kind === "countries") {
          const conn = ((await loadConnections(env)).taboola || [])[0];
          if (!conn) return json({ error: "taboola_not_configured" }, 200, origin);
          return json(await getCached(env, "tb_dict:countries", 86400, async () => {
            const j = await taboolaFetch(env, conn, "/api/1.0/resources/countries");
            return { items: ((j && j.results) || []).map((x) => ({ id: String(x.name), iso: String(x.name), name: String(x.value || x.name) })).sort((a, b) => a.name.localeCompare(b.name)) };
          }, (d) => d.items.length > 0), 200, origin);
        }
        const adv = (await taboolaAllAdvertisers(env)).find((a) => a.id === acct);
        if (!adv) return json({ error: "account_not_found" }, 404, origin);
        return json(await getCached(env, `tb_dict:conversions:${adv.id}`, 120, async () => {
          const j = await taboolaFetch(env, adv.conn, `/api/1.0/${encodeURIComponent(adv.id)}/universal_pixel/conversion_rule`);
          return { items: ((j && j.results) || []).filter((r) => String(r.status || "").toUpperCase() === "ACTIVE").map((r) => ({ id: r.id, name: r.display_name || String(r.id), category: r.category || null, total: r.include_in_total_conversions === true })) };
        }), 200, origin);
      } catch (err) { return json({ error: "taboola_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin); }
    }

    if (url.pathname.startsWith("/taboola/") && request.method === "POST" && ["create-campaign", "create-items", "campaign-status", "group-status", "campaign-budget", "campaign-bid", "item-status", "item-name", "campaign-tidy", "site-block", "site-block-account"].includes(url.pathname.split("/")[2])) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const act = url.pathname.split("/")[2];
      const adv = (await taboolaAllAdvertisers(env)).find((a) => a.id === (body && body.account));
      if (!adv) return json({ error: "account_not_found" }, 404, origin);
      const acct = encodeURIComponent(adv.id);
      if (act === "campaign-status") {
        const id = String(body.campaignId || "");
        if (!/^\d{1,20}$/.test(id) || typeof body.active !== "boolean") return json({ error: "bad_params" }, 400, origin);
        try {
          const j = await taboolaSend(env, adv.conn, `/api/1.0/${acct}/campaigns/${id}`, "POST", { is_active: body.active });
          await env.COSTS_KV.put("tb_bust", String(Date.now()));
          return json({ ok: true, active: !(j && j.is_active === false), status: (j && j.status) || null }, 200, origin);
        } catch (err) { return json({ error: "taboola_refused", ...tbRefused(err) }, 502, origin); }
      }
      if (act === "group-status") { // on/off of a whole campaign group
        const gid = String(body.groupId || "");
        if (!/^\d{1,20}$/.test(gid) || typeof body.active !== "boolean") return json({ error: "bad_params" }, 400, origin);
        try {
          const j = await taboolaSend(env, adv.conn, `/api/1.0/${acct}/campaigns_group/${gid}`, "POST", { is_active: body.active });
          await env.COSTS_KV.put("tb_bust", String(Date.now()));
          return json({ ok: true, active: !(j && j.is_active === false), status: (j && j.status) || null }, 200, origin);
        } catch (err) { return json({ error: "taboola_refused", ...tbRefused(err) }, 502, origin); }
      }
      if (act === "site-block-account") { // on/off of sites for the WHOLE account (every campaign in it)
        const keys = (Array.isArray(body.sites) ? body.sites : []).map((x) => String(x || "").trim()).filter((x) => /^[A-Za-z0-9_.\-]{2,160}$/.test(x)).slice(0, 200);
        if (!keys.length || typeof body.blocked !== "boolean") return json({ error: "bad_params" }, 400, origin);
        try {
          // Taboola refuses a site that is already in the list (or is not in it): send only what really changes
          let cur = null;
          try { const j = await taboolaFetch(env, adv.conn, `/api/1.0/${acct}/block-publisher`); cur = new Set(((j && j.sites) || []).map((x) => String(x).toLowerCase())); } catch (e) { cur = null; }
          const list = cur ? keys.filter((k) => (body.blocked ? !cur.has(k.toLowerCase()) : cur.has(k.toLowerCase()))) : keys;
          if (list.length) await taboolaSend(env, adv.conn, `/api/1.0/${acct}/block-publisher`, "PATCH", { sites: list, patch_operation: body.blocked ? "ADD" : "REMOVE" });
          await env.COSTS_KV.put("tb_bust", String(Date.now()));
          return json({ ok: true, count: list.length }, 200, origin);
        } catch (err) { return json({ error: "taboola_refused", ...tbRefused(err) }, 502, origin); }
      }
      if (act === "campaign-budget" || act === "campaign-bid" || act === "item-status" || act === "item-name" || act === "campaign-tidy" || act === "site-block") {
        const id = String(body.campaignId || "");
        if (!/^\d{1,20}$/.test(id)) return json({ error: "bad_params" }, 400, origin);
        const campPath = `/api/1.0/${acct}/campaigns/${id}`;
        // what was just changed must show at once: drop the cached answers of this account's tables
        const forget = () => env.COSTS_KV.put("tb_bust", String(Date.now()));
        try {
          if (act === "campaign-budget") {
            const v = Number(body.dailyCap);
            if (!isFinite(v) || v <= 0 || v > 1000000) return json({ error: "invalid_budget" }, 400, origin);
            const j = await taboolaSend(env, adv.conn, campPath, "POST", { daily_cap: v });
            await forget(); return json({ ok: true, dailyCap: j && j.daily_cap != null ? tbNum(j.daily_cap) : v }, 200, origin);
          }
          if (act === "campaign-bid") {
            const v = Number(body.value), kind = body.kind === "cpa" ? "cpa" : "cpc";
            if (!isFinite(v) || v <= 0 || v > 10000) return json({ error: kind === "cpa" ? "invalid_cpa" : "invalid_cpc" }, 400, origin);
            await taboolaSend(env, adv.conn, campPath, "POST", kind === "cpa" ? { cpa_goal: v } : { cpc: v });
            await forget(); return json({ ok: true }, 200, origin);
          }
          if (act === "item-status") {
            const item = String(body.itemId || "");
            if (!/^\d{1,20}$/.test(item) || typeof body.active !== "boolean") return json({ error: "bad_params" }, 400, origin);
            const j = await taboolaSend(env, adv.conn, `${campPath}/items/${item}`, "POST", { is_active: body.active });
            await forget(); return json({ ok: true, active: !(j && j.is_active === false) }, 200, origin);
          }
          // the ad's name in Taboola (what {creative_name} in the link reads)
          if (act === "item-name") {
            const item = String(body.itemId || ""), name = String(body.name || "").trim().slice(0, 100);
            if (!/^\d{1,20}$/.test(item) || !name) return json({ error: "bad_params" }, 400, origin);
            const j = await taboolaSend(env, adv.conn, `${campPath}/items/${item}`, "POST", { custom_data: { creative_name: name } });
            return json({ ok: true, name: (j && j.custom_data && j.custom_data.creative_name) || null, status: (j && j.status) || null, approval: (j && j.approval_state) || null }, 200, origin);
          }
          // the house standard on a campaign that already exists: SpendGuard off and the tracking field empty
          if (act === "campaign-tidy") {
            const j = await taboolaSend(env, adv.conn, campPath, "POST", { is_spend_guard_active: "DISABLE", tracking_code: "" });
            await forget(); return json({ ok: true, spendGuard: (j && j.is_spend_guard_active) || null, tracking: j ? (j.tracking_code == null ? null : j.tracking_code) : null }, 200, origin);
          }
          // site-block: on/off of sites inside ONE campaign; a site blocked for the whole account is released there
          const keys = (Array.isArray(body.sites) ? body.sites : []).map((x) => String(x || "").trim()).filter((x) => /^[A-Za-z0-9_.\-]{2,160}$/.test(x)).slice(0, 200);
          if (!keys.length || typeof body.blocked !== "boolean") return json({ error: "bad_params" }, 400, origin);
          if (!body.blocked) {
            const acctBlocked = await taboolaBlockedAtAccount(env, adv.conn, adv.id), inAcct = keys.filter((k) => acctBlocked.has(k.toLowerCase()));
            if (inAcct.length) await taboolaSend(env, adv.conn, `/api/1.0/${acct}/block-publisher`, "PATCH", { sites: inAcct, patch_operation: "REMOVE" });
          }
          await tbCampaignSites(env, adv.conn, adv.id, id, keys, body.blocked, taboolaSend);
          await forget(); return json({ ok: true, count: keys.length }, 200, origin);
        } catch (err) { return json({ error: "taboola_refused", ...tbRefused(err) }, 502, origin); }
      }
      const items = tbCleanItems(body.items || []);
      if (!items) return json({ error: "invalid_items" }, 400, origin);
      if (!mgOkUrl(body.url)) return json({ error: "invalid_url" }, 400, origin);
      const cta = body.cta == null || body.cta === "" ? null : String(body.cta);
      if (cta && !TB_CTAS.includes(cta)) return json({ error: "invalid_cta" }, 400, origin);
      let campaignId, made = null, groupId = null, groupNew = false, groupName = null;
      if (act === "create-items") {
        campaignId = String(body.campaignId || "");
        if (!/^\d{1,20}$/.test(campaignId) || !items.length) return json({ error: "bad_params" }, 400, origin);
      } else {
        const built = tbCampaignBody(body, adv);
        if (built.error) return json({ error: built.error }, 400, origin);
        // the campaign is born inside a campaign group: one that exists, or a new one made right here (the link cannot be changed later)
        const g = body.group;
        if (g != null) {
          if (typeof g !== "object") return json({ error: "invalid_group" }, 400, origin);
          if (g.id != null && g.id !== "") {
            groupId = String(g.id); if (!/^\d{1,20}$/.test(groupId)) return json({ error: "invalid_group" }, 400, origin);
            // the campaign follows the objective of its group
            try { const cur = await taboolaFetch(env, adv.conn, `/api/1.0/${acct}/campaigns_group/${groupId}`); groupName = (cur && cur.name) || null; if (cur && cur.marketing_objective) built.camp.marketing_objective = cur.marketing_objective; } catch (e) {}
          } else {
            groupName = String(g.name || "").trim(); const gobj = g.objective == null ? built.camp.marketing_objective : String(g.objective);
            if (!groupName || groupName.length > 200 || !TB_GROUP_OBJ.includes(gobj)) return json({ error: "invalid_group" }, 400, origin);
            try { const mg = await tbCreateGroup(env, adv, groupName, gobj); if (!mg || mg.id == null) throw Object.assign(new Error("no id"), { detail: "resposta sem o id do grupo" }); groupId = String(mg.id); groupNew = true; built.camp.marketing_objective = gobj; }
            catch (err) { return json({ error: "taboola_refused", step: "group", ...tbRefused(err) }, 502, origin); }
            await env.COSTS_KV.put("tb_bust", String(Date.now()));
          }
          built.camp.campaign_group_id = Number(groupId);
        }
        const sendCamp = (camp) => taboolaSend(env, adv.conn, `/api/1.0/${acct}/campaigns/`, "POST", camp);
        try {
          let camp = built.camp;
          for (let tries = 0; ; tries++) {
            try { made = await sendCamp(camp); break; }
            catch (err) {
              const about = (err.field || "") + " " + (err.detail || "");
              if (err.status !== 400 || tries >= 2) throw err;
              // an account that may not run on a daily cap alone gets the same daily cap plus a limit for the month (31 days of it)
              if (/spending_limit/i.test(about) && camp.spending_limit_model !== "MONTHLY") camp = { ...camp, spending_limit_model: "MONTHLY", spending_limit: Number((camp.daily_cap * 31).toFixed(2)) };
              // an empty tracking code refused: leave the field out (Taboola then puts its own)
              else if (/tracking/i.test(about) && camp.tracking_code === "") { camp = { ...camp }; delete camp.tracking_code; }
              // SpendGuard refused at creation: create without it and switch it off right after
              else if (/spend_?guard/i.test(about) && camp.is_spend_guard_active) { camp = { ...camp }; delete camp.is_spend_guard_active; }
              else throw err;
            }
          }
        } catch (err) { return json({ error: "taboola_refused", step: "campaign", ...tbRefused(err), ...(groupNew ? { groupId, groupName } : {}) }, 502, origin); }
        if (!made || made.id == null) return json({ error: "taboola_refused", step: "campaign", detail: "resposta sem o id da campanha", ...(groupNew ? { groupId, groupName } : {}) }, 502, origin);
        await env.COSTS_KV.put("tb_bust", String(Date.now()));
        campaignId = String(made.id);
        // the answer says how SpendGuard ended up: still on = one more try on the campaign itself; the page is told when it stays on
        if (made.is_spend_guard_active !== "DISABLE") {
          try { const u = await taboolaSend(env, adv.conn, `/api/1.0/${acct}/campaigns/${encodeURIComponent(campaignId)}`, "POST", { is_spend_guard_active: "DISABLE" }); if (u && u.is_spend_guard_active) made.is_spend_guard_active = u.is_spend_guard_active; } catch (e) {}
        }
      }
      // the campaign exists from here on: an ad that fails never loses its id (the page sends only the missing ads again)
      let created = 0, sent = [], failed = [], ctaDropped = false, nameDropped = false;
      if (items.length) {
        try { const r = await tbSendItems(env, adv, campaignId, String(body.url), items, cta); created = r.created; sent = r.items; ctaDropped = r.ctaDropped; nameDropped = r.nameDropped; }
        catch (err) {
          if (act === "create-items") return json({ error: "taboola_refused", step: "items", ...tbRefused(err) }, 502, origin);
          const e = tbRefusedText(err); failed = items.map((_, i) => ({ i, error: e }));
        }
      }
      return json({ ok: true, campaignId, created, failed, items: sent, ...(ctaDropped ? { ctaDropped: true } : {}), ...(nameDropped ? { nameDropped: true } : {}), ...(groupId ? { groupId, groupNew, groupName } : {}), ...(made ? { status: made.status || null, approval: made.approval_state || null, active: made.is_active !== false, spendGuardOn: made.is_spend_guard_active !== "DISABLE", trackingLeft: made.tracking_code || "" } : {}) }, 200, origin);
    }

    if (url.pathname.startsWith("/taboola/rules") && ["GET", "POST", "DELETE"].includes(request.method)) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const sub = url.pathname.split("/")[3] || "";
      if (request.method === "GET" && !sub) {
        const logRaw = await env.COSTS_KV.get("taboola_rules_log");
        const braw = await env.COSTS_KV.get("taboola_blocked");
        const blocked = braw ? JSON.parse(braw) : {};
        const rules = (await tbrLoadRules(env)).map((r) => { const l = blocked[r.id] || []; return r.type === "block_pattern" ? { ...r, blockedCount: l.filter((x) => !x.simulated && !x.failed).length, simCount: l.filter((x) => x.simulated).length, failCount: l.filter((x) => x.failed).length } : r; });
        return json({ rules, mode: await tbrMode(env), log: (logRaw ? JSON.parse(logRaw) : []).slice(0, 100) }, 200, origin);
      }
      if (request.method === "GET" && sub && url.pathname.split("/")[4] === "blocked") {
        const braw = await env.COSTS_KV.get("taboola_blocked");
        const list = (braw ? JSON.parse(braw) : {})[decodeURIComponent(sub)] || [];
        // entries saved before the numeric id was kept: fill it from the cached publisher lists (number -> technical name)
        if (list.some((x) => !x.siteNum && x.siteId)) {
          const byTech = {};
          try {
            const ks = await env.COSTS_KV.list({ prefix: "tbr_pubs:" });
            for (const k of (ks.keys || []).slice(0, 20)) { const c = JSON.parse((await env.COSTS_KV.get(k.name)) || "null"); if (c && c.data) for (const num of Object.keys(c.data)) byTech[c.data[num]] = num; }
          } catch {}
          for (const x of list) if (!x.siteNum && byTech[x.siteId]) x.siteNum = byTech[x.siteId];
        }
        return json({ sites: list.sort((a, b) => b.at - a.at) }, 200, origin);
      }
      if (request.method === "POST" && sub && url.pathname.split("/")[4] === "run") {
        try { return json(await runTaboolaRules(env, { onlyRuleId: decodeURIComponent(sub) }), 200, origin); }
        catch (e) { return json({ error: "run_failed", detail: String((e && e.message) || e).slice(0, 200) }, 502, origin); }
      }
      if (request.method === "POST" && sub === "mode") {
        let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const m = body && body.mode;
        if (!["off", "notify", "on"].includes(m)) return json({ error: "mode_invalid" }, 400, origin);
        await env.COSTS_KV.put("taboola_engine_mode", m);
        return json({ mode: m }, 200, origin);
      }
      if (request.method === "POST" && sub === "preview") {
        try {
          const rules = await tbrLoadRules(env);
          const { plan, evaluated, notes } = await planTaboolaRules(env, rules, {}, true);
          return json({ evaluated, mode: await tbrMode(env), notes: notes || [], wouldDo: plan.map((p) => ({ rule: p.rule.name, action: p.kind, account: p.accountName, currency: p.currency || null, campaign: p.campaign || null, site: p.site, metrics: p.metrics })) }, 200, origin);
        } catch (e) { return json({ error: "preview_failed", detail: String((e && e.message) || e).slice(0, 200) }, 502, origin); }
      }
      if (request.method === "POST" && !sub) {
        let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const rules = await tbrLoadRules(env);
        const idx = body && body.id ? rules.findIndex((r) => r.id === body.id) : -1;
        const cleaned = tbrClean(body || {}, idx >= 0 ? rules[idx].id : null);
        if (cleaned.error) return json({ error: cleaned.error }, 400, origin);
        if (idx >= 0) rules[idx] = cleaned.rule; else rules.push(cleaned.rule);
        if (rules.length > 60) return json({ error: "too_many_rules" }, 400, origin);
        await env.COSTS_KV.put("taboola_rules", JSON.stringify(rules));
        return json({ rules }, 200, origin);
      }
      if (request.method === "DELETE" && sub) {
        const rid = decodeURIComponent(sub);
        const rules = (await tbrLoadRules(env)).filter((r) => r.id !== rid);
        await env.COSTS_KV.put("taboola_rules", JSON.stringify(rules));
        const braw = await env.COSTS_KV.get("taboola_blocked");
        if (braw) { const all = JSON.parse(braw); delete all[rid]; await env.COSTS_KV.put("taboola_blocked", JSON.stringify(all)); }
        return json({ rules }, 200, origin);
      }
      return json({ error: "not_found" }, 404, origin);
    }

    // ---- MGID (API v2): status, reads (overview / teasers / sites) and the writes ----
    if (url.pathname === "/mgid/status" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const conns = await mgidConns(env);
      if (!conns.length) return json({ configured: false, connections: [] }, 200, origin);
      const data = await getCached(env, "mgid_status", 300, async () => {
        const out = [];
        for (const c of conns) {
          try { await mgidFetch(c, `/account/${encodeURIComponent(c.clientId)}/campaigns`, { query: { limit: 1, filters: { fields: ["name"] } } }); out.push({ id: c.id, name: c.name, ok: true, accounts: [{ id: c.id, name: c.name }] }); }
          catch (err) { const m = String((err && err.message) || err); const st = (m.match(/-> (\d{3})/) || [])[1]; out.push({ id: c.id, name: c.name, ok: false, status: st ? Number(st) : null, error: m.slice(0, 160), accounts: [] }); }
        }
        return out;
      });
      const okAny = data.some((c) => c.ok);
      return json({ configured: true, ok: okAny, status: okAny ? null : (data[0] && data[0].status) || null, accounts: data.flatMap((c) => c.accounts), connections: data }, 200, origin);
    }

    if (url.pathname.startsWith("/mgid/") && request.method === "GET" && ["overview", "teasers", "sites"].includes(url.pathname.split("/")[2])) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const kind = url.pathname.split("/")[2];
      const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "";
      const cn = url.searchParams.get("connection") || "", camp = url.searchParams.get("campaign") || "";
      if (!TB_DATE.test(from) || !TB_DATE.test(to) || from > to) return json({ error: "bad_dates" }, 400, origin);
      if (!/^[A-Za-z0-9_\-]{0,80}$/.test(cn) || !/^\d{0,20}$/.test(camp)) return json({ error: "bad_params" }, 400, origin);
      if (kind === "teasers" && (!cn || !camp)) return json({ error: "need_connection_and_campaign" }, 400, origin);
      if (!(await mgidConns(env)).length) return json({ error: "mgid_not_configured" }, 200, origin);
      const ttl = to >= todayKeySaoPaulo() ? 20 : 300, ver = (await env.COSTS_KV.get("mgid_ver")) || "0";
      const sh = mgDayShift(), f2 = sh ? mgShiftDate(from, sh) : from, t2 = sh ? mgShiftDate(to, sh) : to;
      const fast = kind === "sites" && url.searchParams.get("fast") === "1";
      try {
        const data = await getCached(env, `mg_${kind}${fast ? "F" : ""}:${ver}:${f2}:${t2}:${cn}:${camp}`, ttl, () => kind === "overview" ? computeMgidOverview(env, f2, t2) : kind === "sites" ? computeMgidSites(env, f2, t2, cn, camp, fast) : computeMgidTeasers(env, f2, t2, cn, camp));
        return json(data, 200, origin);
      } catch (err) { return json({ error: "mgid_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin); }
    }

    if (url.pathname.startsWith("/mgid/rules") && ["GET", "POST", "DELETE"].includes(request.method)) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const sub = url.pathname.split("/")[3] || "";
      if (request.method === "GET" && !sub) {
        const logRaw = await env.COSTS_KV.get("mgid_rules_log");
        return json({ rules: await mgrLoadRules(env), mode: await mgrMode(env), log: (logRaw ? JSON.parse(logRaw) : []).slice(0, 100) }, 200, origin);
      }
      if (request.method === "POST" && sub && url.pathname.split("/")[4] === "run") {
        try { return json(await runMgidRules(env, { onlyRuleId: decodeURIComponent(sub) }), 200, origin); }
        catch (e) { return json({ error: "run_failed", detail: String((e && e.message) || e).slice(0, 200) }, 502, origin); }
      }
      if (request.method === "POST" && sub === "mode") {
        let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const m = body && body.mode;
        if (!["off", "notify", "on"].includes(m)) return json({ error: "mode_invalid" }, 400, origin);
        await env.COSTS_KV.put("mgid_engine_mode", m);
        return json({ mode: m }, 200, origin);
      }
      if (request.method === "POST" && sub === "preview") {
        try {
          const { plan, evaluated } = await planMgidRules(env, await mgrLoadRules(env), {}, true);
          return json({ evaluated, mode: await mgrMode(env), wouldDo: plan.map((p) => ({ rule: p.rule.name, action: p.kind, account: p.accountName, campaign: p.campaign, site: p.site, metrics: p.metrics })) }, 200, origin);
        } catch (e) { return json({ error: "preview_failed", detail: String((e && e.message) || e).slice(0, 200) }, 502, origin); }
      }
      if (request.method === "POST" && !sub) {
        let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
        const rules = await mgrLoadRules(env);
        const idx = body && body.id ? rules.findIndex((r) => r.id === body.id) : -1;
        const cleaned = mgrClean(body || {}, idx >= 0 ? rules[idx].id : null);
        if (cleaned.error) return json({ error: cleaned.error }, 400, origin);
        if (idx >= 0) rules[idx] = cleaned.rule; else rules.push(cleaned.rule);
        if (rules.length > 60) return json({ error: "too_many_rules" }, 400, origin);
        await env.COSTS_KV.put("mgid_rules", JSON.stringify(rules));
        return json({ rules }, 200, origin);
      }
      if (request.method === "DELETE" && sub) {
        const rid = decodeURIComponent(sub);
        const rules = (await mgrLoadRules(env)).filter((r) => r.id !== rid);
        await env.COSTS_KV.put("mgid_rules", JSON.stringify(rules));
        return json({ rules }, 200, origin);
      }
      return json({ error: "not_found" }, 404, origin);
    }

    if (url.pathname === "/mgid/source-block" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const conn = (await mgidConns(env)).find((c) => c.id === (body && body.connection));
      if (!conn) return json({ error: "connection_not_found" }, 404, origin);
      const camp = String((body && body.campaign) || ""), blocked = body && body.blocked;
      const sids = Array.isArray(body && body.sourceIds) ? [...new Set(body.sourceIds.map(Number))] : [];
      if (!/^\d{1,20}$/.test(camp) || typeof blocked !== "boolean" || !sids.length || sids.length > 200 || sids.some((x) => !Number.isInteger(x) || x <= 0)) return json({ error: "invalid_fields" }, 400, origin);
      try {
        const r = await mgidSetSourceBlocked(env, conn, camp, sids, blocked);
        return json({ ok: true, filterType: r.filterType, action: r.action }, 200, origin);
      } catch (err) { return json({ error: "mgid_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin); }
    }

    if (url.pathname.startsWith("/mgid/") && request.method === "POST" && ["campaign-status", "teaser-status", "campaign-budget", "campaign-bid", "teaser-cpc"].includes(url.pathname.split("/")[2])) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const act = url.pathname.split("/")[2];
      const conn = (await mgidConns(env)).find((c) => c.id === (body && body.connection));
      if (!conn) return json({ error: "connection_not_found" }, 404, origin);
      const id = String((body && body.id) || "");
      if (!/^\d{1,20}$/.test(id)) return json({ error: "invalid_id" }, 400, origin);
      const cl = encodeURIComponent(conn.clientId);
      try {
        if (act === "campaign-status" || act === "teaser-status") {
          if (typeof body.enabled !== "boolean") return json({ error: "invalid_fields" }, 400, origin);
          const path = act === "campaign-status" ? `/account/${cl}/campaigns/${id}/status` : `/account/${cl}/teasers/${id}/status`;
          await mgidFetch(conn, path, { method: "PATCH", body: { status: body.enabled ? "active" : "paused" } });
        } else if (act === "campaign-budget") {
          const daily = Number(body.dailyLimit);
          if (!isFinite(daily) || daily < 1 || daily > 100000) return json({ error: "invalid_budget" }, 400, origin);
          let refuse = null;
          await mgidPatchCampaign(conn, id, (cur) => {
            const lim = cur.limits || {};
            if (lim.limitType === "clicks") { refuse = "limit_is_clicks"; throw new Error("refused"); }
            if (!cur.bidding) { refuse = "bidding_unreadable"; throw new Error("refused"); }
            return { limits: { limitType: "budget", dailyLimit: Number(daily.toFixed(2)), ...(lim.limitType === "budget" && lim.overallLimit != null ? { overallLimit: lim.overallLimit } : {}), ...(lim.splitDailyLimitEvenly != null ? { splitDailyLimitEvenly: lim.splitDailyLimitEvenly } : {}) } };
          }).catch((e) => { if (refuse) { const er = new Error(refuse); er.refuse = refuse; throw er; } throw e; });
        } else if (act === "campaign-bid") {
          const price = Number(body.price);
          if (!isFinite(price) || price <= 0 || price > 100) return json({ error: "invalid_cpc" }, 400, origin);
          let refuse = null;
          await mgidPatchCampaign(conn, id, (cur) => {
            if (!cur.bidding) { refuse = "bidding_unreadable"; throw new Error("refused"); }
            return { bidding: { ...cur.bidding, price: Number(price.toFixed(4)) } };
          }).catch((e) => { if (refuse) { const er = new Error(refuse); er.refuse = refuse; throw er; } throw e; });
        } else {
          const price = Number(body.price);
          if (!isFinite(price) || price <= 0 || price > 100) return json({ error: "invalid_cpc" }, 400, origin);
          await mgidFetch(conn, `/account/${cl}/teasers/${id}`, { method: "PATCH", body: { priceOfClick: Number(price.toFixed(4)) } });
        }
        await env.COSTS_KV.put("mgid_ver", String(Date.now()));
        return json({ ok: true }, 200, origin);
      } catch (err) {
        if (err && err.refuse) return json({ error: err.refuse }, 409, origin);
        return json({ error: "mgid_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin);
      }
    }


    if (url.pathname === "/mgid/campaign-detail" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const cn = url.searchParams.get("connection") || "", id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_\-]{1,80}$/.test(cn) || !/^\d{1,20}$/.test(id)) return json({ error: "bad_params" }, 400, origin);
      const conn = (await mgidConns(env)).find((c) => c.id === cn);
      if (!conn) return json({ error: "connection_not_found" }, 404, origin);
      try { return json({ campaign: await mgidFetch(conn, `/account/${encodeURIComponent(conn.clientId)}/campaigns/${id}`) }, 200, origin); }
      catch (err) { return json({ error: "mgid_failed", detail: String((err && err.message) || err).slice(0, 220) }, 502, origin); }
    }

    if (url.pathname === "/mgid/dict" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const kind = url.searchParams.get("kind") || "", cn = url.searchParams.get("connection") || "";
      if (!["countries", "languages", "macros", "operating-systems"].includes(kind) || !/^[A-Za-z0-9_\-]{1,80}$/.test(cn)) return json({ error: "bad_params" }, 400, origin);
      const conn = (await mgidConns(env)).find((c) => c.id === cn);
      if (!conn) return json({ error: "connection_not_found" }, 404, origin);
      try {
        const data = await getCached(env, `mg_dict:${kind}:${cn}`, 86400, async () => {
          const j = await mgidFetch(conn, kind === "macros" ? `/account/${encodeURIComponent(conn.clientId)}/dictionaries/tracking-macros` : `/dictionaries/${kind}`);
          return { items: (j && j.data) || [] };
        });
        return json(data, 200, origin);
      } catch (err) { return json({ error: "mgid_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin); }
    }

    // the account's conversion events ("targets": Purchase, Initiate Checkout...), to pick the tracking of a new campaign
    if (url.pathname === "/mgid/targets" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const cn = url.searchParams.get("connection") || "";
      if (!/^[A-Za-z0-9_\-]{1,80}$/.test(cn)) return json({ error: "bad_params" }, 400, origin);
      const conn = (await mgidConns(env)).find((c) => c.id === cn);
      if (!conn) return json({ error: "connection_not_found" }, 404, origin);
      try {
        const data = await getCached(env, `mg_targets:${cn}`, 120, async () => {
          const items = [];
          for (let off = 0; off < 500; off += 100) {
            const j = await mgidFetch(conn, `/account/${encodeURIComponent(conn.clientId)}/targets`, { query: { limit: 100, offset: off } });
            const rows = (j && j.data) || [];
            for (const t of rows) items.push({ id: t.id, name: t.name, type: t.type, eventName: t.eventName || null });
            if (rows.length < 100) break;
          }
          return { items };
        });
        return json(data, 200, origin);
      } catch (err) { return json({ error: "mgid_failed", detail: String((err && err.message) || err).slice(0, 200) }, 502, origin); }
    }

    if (url.pathname.startsWith("/mgid/") && request.method === "POST" && ["create-campaign", "create-teasers"].includes(url.pathname.split("/")[2])) {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const act = url.pathname.split("/")[2];
      const conn = (await mgidConns(env)).find((c) => c.id === (body && body.connection));
      if (!conn) return json({ error: "connection_not_found" }, 404, origin);
      const teasers = mgCleanTeasers(body.teasers);
      if (!teasers) return json({ error: "invalid_teasers" }, 400, origin);
      if (!mgOkUrl(body.url)) return json({ error: "invalid_url" }, 400, origin);
      const cl = encodeURIComponent(conn.clientId);
      try {
        let campaignId;
        if (act === "create-teasers") {
          campaignId = String(body.campaignId || "");
          if (!/^\d{1,20}$/.test(campaignId)) return json({ error: "invalid_id" }, 400, origin);
        } else {
          const name = String(body.name || "").trim();
          const ints = (a, max) => Array.isArray(a) && a.length <= max && a.every((x) => Number.isInteger(x) && x > 0);
          const daily = Number(body.dailyLimit), bid = Number(body.price != null ? body.price : body.bid);
          const strategy = body.strategy || "manualBidding";
          if (!["manualBidding", "targetCpa", "maxConversions"].includes(strategy)) return json({ error: "invalid_strategy" }, 400, origin);
          if (!name || name.length > 120) return json({ error: "invalid_name" }, 400, origin);
          if (!ints(body.countries, 60) || !body.countries.length) return json({ error: "invalid_countries" }, 400, origin);
          if (body.languages != null && !ints(body.languages, 30)) return json({ error: "invalid_languages" }, 400, origin);
          if (!isFinite(daily) || daily < 1 || daily > 1000000) return json({ error: "invalid_budget" }, 400, origin);
          if (!isFinite(bid) || bid <= 0 || bid > 100000) return json({ error: "invalid_cpc" }, 400, origin);
          const tracking = String(body.trackingLink || "").trim().replace(/^\?/, "");
          if (tracking.length > 3000) return json({ error: "invalid_tracking" }, 400, origin);
          const showName = String(body.showName || "").trim().slice(0, 120);
          const tpl = body.template && typeof body.template === "object" && JSON.stringify(body.template).length < 30000 ? body.template : {};
          const camp = {
            name, type: "product", isAutoLaunchAdsAfterApproval: true, sourcesOptimization: body.sourcesOptimization !== false, // on by default (MGID cannot change it after the campaign exists)
            bidding: { strategy, price: Number(bid.toFixed(4)) },
            limits: { limitType: "budget", dailyLimit: Number(daily.toFixed(2)) },
            geoTargeting: { countries: body.countries },
          };
          // settings copied from a campaign the user already has (conversion tracking, devices, browsers...); what the form sets wins over it
          for (const k of ["conversionTracking", "operatingSystemTargeting", "browserTargeting"]) if (tpl[k] && typeof tpl[k] === "object") camp[k] = tpl[k];
          // conversion tracking chosen in the form (type + Purchase as the main event + an optional secondary one) wins over the copied one
          const stageOf = (st) => (st && Number.isInteger(st.targetId) && st.targetId > 0 ? { targetId: st.targetId, deduplicateConversions: st.deduplicateConversions !== false, ...(Number(st.conversionValue) > 0 ? { conversionValue: Number(st.conversionValue) } : {}) } : null);
          const ctIn = body.conversionTracking;
          if (ctIn && typeof ctIn === "object") {
            if (!["gtm", "sensors"].includes(ctIn.type)) return json({ error: "invalid_conversion_tracking" }, 400, origin);
            const id = (x) => (x == null || x === "" ? null : Number(x));
            for (const x of [ctIn.buy, ctIn.decision, ctIn.interest]) if (id(x) !== null && !(Number.isInteger(id(x)) && id(x) > 0)) return json({ error: "invalid_conversion_tracking" }, 400, origin);
            camp.conversionTracking = { type: ctIn.type, buyStage: stageOf({ targetId: id(ctIn.buy) }), decisionStage: stageOf({ targetId: id(ctIn.decision) }), interestStage: stageOf({ targetId: id(ctIn.interest) }) };
          } else if (camp.conversionTracking) {
            const c0 = camp.conversionTracking;
            camp.conversionTracking = { type: c0.type, buyStage: stageOf(c0.buyStage), decisionStage: stageOf(c0.decisionStage), interestStage: stageOf(c0.interestStage) };
          }
          // platforms picked in the form (Desktop / Mobile / Tablet / Smart TV) -> every OS of those device types; none picked = all platforms (MGID's own default)
          if (Array.isArray(body.platforms)) {
            delete camp.operatingSystemTargeting;
            const want = body.platforms.filter((p) => ["desktop", "mobile", "tablet", "tv"].includes(p));
            if (want.length && want.length < 4) {
              const osd = await getCached(env, `mg_dict:operating-systems:${conn.id}`, 86400, async () => { const j = await mgidFetch(conn, "/dictionaries/operating-systems"); return { items: (j && j.data) || [] }; });
              const kindOf = (t) => { t = String(t || "").toLowerCase(); return /tv/.test(t) ? "tv" : /tablet/.test(t) ? "tablet" : /desk|pc|comput/.test(t) ? "desktop" : /mob|phone/.test(t) ? "mobile" : null; };
              const ids = osd.items.filter((o) => want.includes(kindOf(o.deviceType))).map((o) => o.id);
              if (!ids.length) return json({ error: "platforms_unavailable" }, 502, origin);
              camp.operatingSystemTargeting = { mode: "include", value: ids };
            }
          }
          // CPA / max-conversions bidding needs a Purchase event; MGID answers BIDDING_STRATEGY_CPA_TRACKING_ERROR without it
          if (strategy !== "manualBidding" && !(camp.conversionTracking && camp.conversionTracking.buyStage)) return json({ error: "conversion_tracking_required" }, 400, origin);
          if (tpl.geoTargeting && tpl.geoTargeting.regions && JSON.stringify([...(tpl.geoTargeting.countries || [])].sort()) === JSON.stringify([...body.countries].sort())) camp.geoTargeting.regions = tpl.geoTargeting.regions;
          if (showName) camp.showName = showName;
          if (body.languages && body.languages.length) camp.languageTargeting = { mode: "include", value: body.languages };
          if (tracking) camp.trackingLink = tracking;
          const sched = {};
          if (body.startDate) { if (isNaN(Date.parse(String(body.startDate)))) return json({ error: "invalid_start" }, 400, origin); sched.startDate = String(body.startDate); }
          if (body.endDate) { if (isNaN(Date.parse(String(body.endDate)))) return json({ error: "invalid_start" }, 400, origin); sched.endDate = String(body.endDate); }
          if (tpl.schedule && Array.isArray(tpl.schedule.dayparting)) sched.dayparting = tpl.schedule.dayparting;
          // the hours grid of the screen wins over the template: [] = 24/7, otherwise { day, ranges:[{ startHour, endHour }] } per enabled weekday
          if (Array.isArray(body.dayparting)) {
            const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"], dp = [];
            for (const d of body.dayparting.slice(0, 7)) {
              if (!d || DAYS.indexOf(d.day) === -1 || !Array.isArray(d.ranges) || dp.some((x) => x.day === d.day)) return json({ error: "invalid_dayparting" }, 400, origin);
              const ranges = [];
              for (const r of d.ranges.slice(0, 24)) {
                const a = Number(r && r.startHour), b = Number(r && r.endHour);
                if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || a > 23 || b < 1 || b > 24 || b <= a) return json({ error: "invalid_dayparting" }, 400, origin);
                ranges.push({ startHour: a, endHour: b });
              }
              dp.push({ day: d.day, ranges });
            }
            sched.dayparting = dp;
          }
          if (Object.keys(sched).length) camp.schedule = sched;
          const made = await mgidFetch(conn, `/account/${cl}/campaigns`, { method: "POST", body: camp });
          campaignId = mgIdOf(made);
          if (!campaignId) return json({ error: "mgid_failed", detail: "O MGID criou a campanha mas não devolveu o ID. Confira na aba Campanhas." }, 502, origin);
          await env.COSTS_KV.put("mgid_ver", String(Date.now()));
        }
        const cta = Number.isInteger(body.callToActionId) && body.callToActionId > 0 ? body.callToActionId : null;
        const res = await mgidCreateTeasers(conn, campaignId, String(body.url), teasers, cta);
        if (res.created.length) await env.COSTS_KV.put("mgid_ver", String(Date.now()));
        return json({ ok: res.failed.length === 0, campaignId, created: res.created.length, failed: res.failed }, 200, origin);
      } catch (err) { return json({ error: "mgid_failed", detail: String((err && err.message) || err).slice(0, 220) }, 502, origin); }
    }

    if (url.pathname.startsWith("/meta/")) return metaRoute(request, env, url, origin);

    if (url.pathname === "/connections" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const all = await loadConnections(env);
      return json({ taboola: (all.taboola || []).map(publicConnection), mgid: (all.mgid || []).map(mgidPublic), meta: (all.meta || []).map(metaPublic) }, 200, origin);
    }

    if (url.pathname === "/connections" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      if (!body || !["taboola", "mgid", "meta"].includes(body.tool)) return json({ error: "unknown_tool" }, 400, origin);
      if (body.tool === "meta") {
        const fname = String(body.name || "").trim().slice(0, 60), appId = String(body.appId || "").trim(), appSecret = String(body.appSecret || "").trim(), ftoken = String(body.token || "").trim();
        if (!fname) return json({ error: "name_required" }, 400, origin);
        if (!/^\d{5,25}$/.test(appId) || !/^[a-f0-9]{32}$/i.test(appSecret) || !/^[A-Za-z0-9]{40,600}$/.test(ftoken)) return json({ error: "value_invalid" }, 400, origin);
        const allf = await loadConnections(env), lf = allf.meta || [];
        if (lf.length >= 10) return json({ error: "too_many" }, 400, origin);
        const fconn = { id: crypto.randomUUID(), name: fname, appId, appSecret, token: ftoken, createdAt: Date.now() };
        const check = await metaCheck(fconn);
        if (!check.ok) return json({ error: "meta_refused", message: check.error }, 400, origin); // a key that does not work is never saved
        allf.meta = lf.concat(fconn);
        await saveConnections(env, allf);
        return json({ ok: true, connection: metaPublic(fconn), check }, 200, origin);
      }
      if (body.tool === "mgid") {
        const mname = String(body.name || "").trim().slice(0, 60), token = String(body.token || "").trim(), clientId = String(body.clientId || "").trim();
        if (!mname) return json({ error: "name_required" }, 400, origin);
        if (token.length < 16 || token.length > 600 || /\s/.test(token) || !/^\d{1,20}$/.test(clientId)) return json({ error: "value_invalid" }, 400, origin);
        const allm = await loadConnections(env);
        const lm = allm.mgid || [];
        if (lm.length >= 20) return json({ error: "too_many" }, 400, origin);
        const mconn = { id: crypto.randomUUID(), name: mname, token, clientId, createdAt: Date.now() };
        lm.push(mconn); allm.mgid = lm;
        await saveConnections(env, allm);
        return json({ ok: true, connection: mgidPublic(mconn) }, 200, origin);
      }
      const name = String(body.name || "").trim().slice(0, 60);
      const clientId = String(body.clientId || "").trim();
      const clientSecret = String(body.clientSecret || "").trim();
      const accountId = String(body.accountId || "").trim();
      if (!name) return json({ error: "name_required" }, 400, origin);
      if (accountId.length < 3 || accountId.length > 120 || /\s/.test(accountId) || clientId.length < 6 || clientId.length > 200 || /\s/.test(clientId) || clientSecret.length < 8 || clientSecret.length > 400 || /\s/.test(clientSecret)) return json({ error: "value_invalid" }, 400, origin);
      const all = await loadConnections(env);
      const list = all.taboola || [];
      if (list.length >= 20) return json({ error: "too_many" }, 400, origin);
      const conn = { id: crypto.randomUUID(), name, clientId, clientSecret, accountId, createdAt: Date.now() };
      list.push(conn);
      all.taboola = list;
      await saveConnections(env, all);
      return json({ ok: true, connection: publicConnection(conn) }, 200, origin);
    }

    if (url.pathname === "/connections/test" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      if (body && body.tool === "meta") {
        const fc = (await metaConns(env)).find((c) => c.id === body.id);
        return json(fc ? await metaCheck(fc) : { ok: false, error: "Conexão não encontrada." }, 200, origin);
      }
      if (body && body.tool === "mgid") {
        const mc = (await mgidConns(env)).find((c) => c.id === body.id);
        if (!mc) return json({ ok: false, error: "not_found" }, 200, origin);
        try {
          const j = await mgidFetch(mc, `/account/${encodeURIComponent(mc.clientId)}/campaigns`, { query: { limit: 1, filters: { fields: ["name"] } } });
          await env.COSTS_KV.delete("mgid_status");
          return json({ ok: true, detail: ((j && j.meta && j.meta.total) != null ? j.meta.total : 0) + " campanha(s) no MGID" }, 200, origin);
        } catch (err) {
          const m = String((err && err.message) || err); const st = (m.match(/-> (\d{3})/) || [])[1];
          return json({ ok: false, status: st ? Number(st) : null, detail: m.replace(/^mgid \S+ -> \d+ ?/, "").slice(0, 160) }, 200, origin);
        }
      }
      const conn = ((await loadConnections(env)).taboola || []).find((c) => c.id === (body && body.id));
      if (!conn) return json({ ok: false, error: "not_found" }, 200, origin);
      try {
        await taboolaToken(env, conn, true);
        const accs = await taboolaAccounts(env, conn);
        await env.COSTS_KV.delete("taboola_status");
        const accountFound = !conn.accountId || accs.some((a) => String(a.id).toLowerCase() === String(conn.accountId).toLowerCase());
        return json({ ok: true, accountFound, detail: accs.length + " conta(s): " + accs.slice(0, 4).map((a) => a.name).join(", ") + (accs.length > 4 ? "…" : "") }, 200, origin);
      } catch (err) {
        const m = String((err && err.message) || err); const st = (m.match(/-> (\d{3})/) || [])[1];
        return json({ ok: false, status: st ? Number(st) : null }, 200, origin);
      }
    }

    if (url.pathname.startsWith("/connections/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const id = decodeURIComponent(url.pathname.split("/")[2] || "");
      const all = await loadConnections(env);
      all.taboola = (all.taboola || []).filter((c) => c.id !== id);
      all.mgid = (all.mgid || []).filter((c) => c.id !== id);
      all.meta = (all.meta || []).filter((c) => c.id !== id);
      await saveConnections(env, all);
      await env.COSTS_KV.delete(`taboola_token:${id}`);
      return json({ ok: true }, 200, origin);
    }

    if (url.pathname === "/integrations/test" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const e = await keyedEnv(env);
      try {
        if (body.key === "VTURB_API_TOKEN") {
          if (!e.VTURB_API_TOKEN) return json({ ok: false, error: "not_configured" }, 200, origin);
          await vturbStats(e);
        } else if (body.key === "RT_MIRROR_URL") {
          const m = rtMirrorOf(e);
          if (!m) return json({ ok: false, error: "not_configured" }, 200, origin);
          const t = todayKeySaoPaulo();
          await rtMirrorReport(m, t, t, "sub1");
        } else if (body.key === "REDTRACK_API_KEY") {
          if (!e.REDTRACK_API_KEY) return json({ ok: false, error: "not_configured" }, 200, origin);
          const t = todayKeySaoPaulo();
          await rtFetchReport(e, t, t);
        } else return json({ error: "unknown_integration" }, 400, origin);
        return json({ ok: true }, 200, origin);
      } catch (err) {
        const m = String((err && err.message) || err);
        const st = (m.match(/-> (\d{3})/) || [])[1];
        return json({ ok: false, status: st ? Number(st) : null }, 200, origin);
      }
    }

    if (url.pathname === "/push/recipients" && request.method === "GET") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const recs = await loadRecipients(env);
      return json({ recipients: recs.map((r) => ({ id: r.id, name: r.name, urlMasked: maskPushUrl(r.url), enabled: r.enabled !== false, types: { rejections: (r.types || {}).rejections !== false, rules: (r.types || {}).rules !== false, balance: (r.types || {}).balance !== false, sales: (r.types || {}).sales !== false, session: (r.types || {}).session !== false }, sounds: soundsOf(r.sounds), createdAt: r.createdAt })) }, 200, origin);
    }

    if (url.pathname === "/push/recipients" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const recs = await loadRecipients(env);
      const idx = body && body.id ? recs.findIndex((r) => r.id === body.id) : -1;
      const name = String((body && body.name) || "").trim().slice(0, 60);
      if (!name) return json({ error: "name_required" }, 400, origin);
      const types = {};
      for (const t of PUSH_TYPES) types[t] = !(body.types && body.types[t] === false);
      if (idx >= 0) {
        if (body.url) { if (!validPushUrl(body.url)) return json({ error: "url_invalid" }, 400, origin); recs[idx].url = String(body.url).trim(); }
        recs[idx].name = name; recs[idx].types = types; if (body.sounds) recs[idx].sounds = soundsOf(body.sounds); if (body.enabled !== undefined) recs[idx].enabled = body.enabled !== false;
      } else {
        if (!validPushUrl(body.url)) return json({ error: "url_invalid" }, 400, origin);
        if (recs.length >= 20) return json({ error: "too_many" }, 400, origin);
        recs.push({ id: crypto.randomUUID(), name, url: String(body.url).trim(), enabled: true, types, sounds: soundsOf(body.sounds), createdAt: Date.now() });
      }
      await env.COSTS_KV.put("push_recipients", JSON.stringify(recs));
      return json({ ok: true }, 200, origin);
    }

    if (url.pathname.startsWith("/push/recipients/") && request.method === "DELETE") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const id = decodeURIComponent(url.pathname.split("/")[3] || "");
      const recs = (await loadRecipients(env)).filter((r) => r.id !== id);
      await env.COSTS_KV.put("push_recipients", JSON.stringify(recs));
      return json({ ok: true }, 200, origin);
    }

    if (url.pathname === "/push/test" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400, origin); }
      const r = await sendPush(env, "Teste do aviso", "Se você viu isso, o aviso do RASTRO está funcionando.", "test", String((body && body.id) || "-"), PUSH_TYPES.includes(body && body.sound) ? body.sound : undefined, body && typeof body.play === "string" && body.play.length <= 60 ? body.play : undefined);
      return json(r, 200, origin);
    }

    if (url.pathname === "/push-test" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const r = await sendPush(env, "Teste do aviso", "Se você viu isso, o aviso de anúncio recusado está funcionando.");
      return json(r, 200, origin);
    }

    if (url.pathname === "/sync-now" && request.method === "POST") {
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);
      const result = await triggerSync(env);
      return json(result, result.ok ? 200 : 429, origin);
    }

    if (url.pathname.startsWith("/topups")) {
      if (request.method === "GET") {
        const topups = await loadTopups(env);
        return json({ topups }, 200, origin);
      }
      const key = request.headers.get("X-Access-Key");
      if (key !== env.ACCESS_KEY) return json({ error: "unauthorized" }, 401, origin);

      if (request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid_json" }, 400, origin);
        }
        const { accountId, accountName, date, amount } = body || {};
        if (!accountId || !date || typeof amount !== "number" || !isFinite(amount)) {
          return json({ error: "invalid_fields" }, 400, origin);
        }
        const topups = await loadTopups(env);
        const entry = {
          id: crypto.randomUUID(),
          accountId: String(accountId),
          accountName: String(accountName || accountId).slice(0, 200),
          date,
          amount,
        };
        topups.push(entry);
        await saveTopups(env, topups);
        return json({ topups }, 201, origin);
      }

      if (request.method === "DELETE") {
        const id = url.pathname.split("/")[2];
        if (!id) return json({ error: "missing_id" }, 400, origin);
        const topups = await loadTopups(env);
        const next = topups.filter((t) => t.id !== id);
        await saveTopups(env, next);
        return json({ topups: next }, 200, origin);
      }

      return json({ error: "method_not_allowed" }, 405, origin);
    }

    if (!url.pathname.startsWith("/costs")) {
      return json({ error: "not_found" }, 404, origin);
    }

    if (request.method === "GET") {
      const costs = await loadCosts(env);
      return json({ costs }, 200, origin);
    }

    const key = request.headers.get("X-Access-Key");
    if (key !== env.ACCESS_KEY) {
      return json({ error: "unauthorized" }, 401, origin);
    }

    if (request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_json" }, 400, origin);
      }
      const { date, name, value, paidBy } = body || {};
      if (!date || !name || typeof value !== "number" || !isFinite(value)) {
        return json({ error: "invalid_fields" }, 400, origin);
      }
      const costs = await loadCosts(env);
      const entry = { id: crypto.randomUUID(), date, name: String(name).slice(0, 200), value, paidBy: String(paidBy || "").slice(0, 200) };
      costs.push(entry);
      await saveCosts(env, costs);
      return json({ costs }, 201, origin);
    }

    if (request.method === "DELETE") {
      const id = url.pathname.split("/")[2];
      if (!id) return json({ error: "missing_id" }, 400, origin);
      const costs = await loadCosts(env);
      const next = costs.filter((c) => c.id !== id);
      await saveCosts(env, next);
      return json({ costs: next }, 200, origin);
    }

    return json({ error: "method_not_allowed" }, 405, origin);
}

