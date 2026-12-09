/* ===== Tangee's API costs (owners only, Tangee's Settings page) =====
   Reads what Anthropic (Claude) and OpenAI (voice to text) actually bill the
   organisations, from their own cost reports. Each needs a separate admin key,
   stored as a secret and only ever used here:
     firebase functions:secrets:set ANTHROPIC_ADMIN_KEY   (sk-ant-admin…, Claude Console → Settings → Admin keys)
     firebase functions:secrets:set OPENAI_ADMIN_KEY      (platform.openai.com → Organization → Admin keys, read-only)
   These are whole-organisation figures (anything else using those accounts is
   included), in USD. Anthropic's data lands within about 4 hours (up to 24);
   OpenAI's is daily. Answers are kept CACHE_MS per server instance.

   ElevenLabs (Tangee's voice) bills a plan with a monthly allowance of
   credits rather than per-use dollars, so it reports credits instead: the
   plan's used / limit and reset date (GET /v1/user/subscription), any
   overage and the next invoice in dollars, and credits per day and per model
   this month (GET /v1/usage/character-stats, metric "credits"). It uses
   Tangee's own ELEVENLABS_API_KEY (no admin key), which needs read access
   to User for the plan; the daily chart is optional and left out if refused.

   "usage" action in tangee.js -> {
     at, claude: { thisMonth, lastMonth, days: [{ date, usd }], parts: { tokens, web_search, … }, refreshedAt } | { error },
     openai: { thisMonth, lastMonth, days, parts: { "<line item>": usd } } | { error },
     elevenlabs: { tier, status, used, limit, resetsAt, overageUsd, nextInvoiceUsd, nextInvoiceAt,
                   days: [{ date, credits }], parts: { "<model id>": credits }, daysError? } | { error }
   }
*/
const Anthropic = require("@anthropic-ai/sdk").default;
const { betaTool } = require("@anthropic-ai/sdk/helpers/beta/json-schema");

const CACHE_MS = 15 * 60 * 1000;
let cache = null;   // { at, out }

// UTC month starts: billing months are UTC.
function monthStart(d, back = 0) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)); }
const day = (d) => d.toISOString().slice(0, 10);
const round = (n) => Math.round(n * 10000) / 10000;

function sumDays(map, from, to) {
  const days = [];
  for (let t = from.getTime(); t < to.getTime(); t += 86400000) {
    const date = day(new Date(t));
    days.push({ date, usd: round(map.get(date) || 0) });
  }
  return days;
}

// ---- Anthropic: Usage and Cost Analytics API (beta; amounts are cents as decimal strings) ----
async function claudeCosts(key, now) {
  const client = new Anthropic({ apiKey: key });
  const cost = client.beta.organization.analytics.cost;
  const thisStart = monthStart(now), lastStart = monthStart(now, 1);
  const byDay = new Map(), parts = {};
  let thisMonth = 0, refreshedAt = null;
  // This month, by day and cost type (tokens, web_search, …).
  const page = await cost.list({
    starting_at: thisStart.toISOString(), ending_at: now.toISOString(),
    time_bucket_width: "1d", group_by: ["cost_type"], order_by: "time", order: "asc", limit: 1000,
  });
  refreshedAt = page.data_refreshed_at || null;
  for await (const row of page) {   // every page, not just the first
    const usd = Number(row.cost.amount) / 100;
    if (!usd) continue;
    const date = row.starting_at.slice(0, 10);
    byDay.set(date, (byDay.get(date) || 0) + usd);
    const kind = row.group.cost_type || "other";
    parts[kind] = round((parts[kind] || 0) + usd);
    thisMonth += usd;
  }
  // Last month, one total row.
  let lastMonth = 0;
  const last = cost.list({ starting_at: lastStart.toISOString(), ending_at: thisStart.toISOString() });
  for await (const row of last) lastMonth += Number(row.cost.amount) / 100;
  return { thisMonth: round(thisMonth), lastMonth: round(lastMonth), days: sumDays(byDay, thisStart, now), parts, refreshedAt };
}

// ---- OpenAI: organization costs (amount.value in USD, daily buckets) ----
async function openaiPage(key, params) {
  const url = new URL("https://api.openai.com/v1/organization/costs");
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(`${k}[]`, x));
    else if (v != null) url.searchParams.set(k, String(v));
  }
  const r = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
  if (!r.ok) {
    const e = new Error(`OpenAI ${r.status}`); e.status = r.status;
    throw e;
  }
  return r.json();
}
async function openaiBuckets(key, start, end, groupBy) {
  const out = [];
  let page = null;
  do {
    const d = await openaiPage(key, {
      start_time: Math.floor(start.getTime() / 1000), end_time: Math.floor(end.getTime() / 1000),
      bucket_width: "1d", limit: 180, group_by: groupBy, page,
    });
    out.push(...(d.data || []));
    page = d.has_more ? d.next_page : null;
  } while (page);
  return out;
}
async function openaiCosts(key, now) {
  const thisStart = monthStart(now), lastStart = monthStart(now, 1);
  const [thisBuckets, lastBuckets] = await Promise.all([
    openaiBuckets(key, thisStart, now, ["line_item"]),
    openaiBuckets(key, lastStart, thisStart),
  ]);
  const byDay = new Map(), parts = {};
  let thisMonth = 0, lastMonth = 0;
  for (const b of thisBuckets) {
    const date = day(new Date(b.start_time * 1000));
    for (const r of b.results || []) {
      const usd = Number(r.amount && r.amount.value) || 0;
      if (!usd) continue;
      byDay.set(date, (byDay.get(date) || 0) + usd);
      const kind = r.line_item || "other";
      parts[kind] = round((parts[kind] || 0) + usd);
      thisMonth += usd;
    }
  }
  for (const b of lastBuckets) for (const r of b.results || []) lastMonth += Number(r.amount && r.amount.value) || 0;
  return { thisMonth: round(thisMonth), lastMonth: round(lastMonth), days: sumDays(byDay, thisStart, now), parts };
}

// ---- ElevenLabs: plan credits (subscription) and credits per day (usage stats) ----
const XI = "https://api.elevenlabs.io";
async function xiGet(key, path) {
  const r = await fetch(XI + path, { headers: { "xi-api-key": key } });
  if (!r.ok) {
    const e = new Error(`ElevenLabs ${r.status}`); e.status = r.status;
    throw e;
  }
  return r.json();
}
// Unix times may come in seconds or milliseconds.
const fromUnix = (n) => (n && n > 0) ? new Date(n > 1e12 ? n : n * 1000).toISOString() : null;
const cents = (n) => (typeof n === "number" && n >= 0) ? round(n / 100) : null;

async function elevenUsage(key, now) {
  const sub = await xiGet(key, "/v1/user/subscription");
  const overage = sub.current_overage && Number(sub.current_overage.amount);
  const next = sub.next_invoice || null;
  const out = {
    tier: sub.tier || null,
    status: sub.status || null,
    used: Number(sub.character_count) || 0,
    limit: Number(sub.character_limit) || 0,
    resetsAt: fromUnix(sub.next_character_count_reset_unix),
    currency: (sub.currency || "usd").toUpperCase(),
    overageUsd: Number.isFinite(overage) ? round(overage) : 0,
    nextInvoiceUsd: next ? cents(next.amount_due_cents) : null,
    nextInvoiceAt: next ? fromUnix(next.next_payment_attempt_unix) : null,
    days: [],
    parts: {},
  };
  // Credits per day and per model this month (UTC). Optional: the key may not be allowed.
  try {
    const start = monthStart(now);
    const q = new URLSearchParams({
      start_unix: String(start.getTime()), end_unix: String(now.getTime()),
      metric: "credits", aggregation_interval: "day", breakdown_type: "model",
    });
    const stats = await xiGet(key, "/v1/usage/character-stats?" + q);
    const byDay = new Map();
    const times = stats.time || [];
    for (const [model, values] of Object.entries(stats.usage || {})) {
      (values || []).forEach((v, i) => {
        const credits = Number(v) || 0;
        if (!credits || times[i] == null) return;
        const date = day(new Date(times[i] > 1e12 ? times[i] : times[i] * 1000));
        byDay.set(date, (byDay.get(date) || 0) + credits);
        out.parts[model] = Math.round((out.parts[model] || 0) + credits);
      });
    }
    out.days = sumDays(byDay, start, now).map((x) => ({ date: x.date, credits: Math.round(x.usd) }));
  } catch (e) {
    console.error("ElevenLabs usage stats failed", e && (e.status || e.message));
    out.daysError = (e && (e.status === 401 || e.status === 403))
      ? "The ElevenLabs key isn't allowed to read usage, so there's no daily chart."
      : "Couldn't load ElevenLabs' daily usage just now.";
  }
  return out;
}

// A failure on one side still shows the other. Errors are short words, never the key.
function why(e, name) {
  console.error(`${name} costs failed`, e && (e.status || e.message));
  const s = e && e.status;
  if ((s === 401 || s === 403) && name === "ElevenLabs") return "ElevenLabs refused the key. Give Tangee's ElevenLabs key read access to User (ElevenLabs → Developers → API keys).";
  if (s === 401 || s === 403) return `${name} refused the admin key. Check it's an admin key for the right organisation.`;
  if (s === 429) return `${name} is busy. Try again in a minute.`;
  return `Couldn't reach ${name} just now.`;
}

async function apiCosts({ anthropicKey, openaiKey, elevenKey, refresh = false }) {
  if (cache && !refresh && Date.now() - cache.at < CACHE_MS) return cache.out;
  const now = new Date();
  const [claude, openai, elevenlabs] = await Promise.all([
    anthropicKey ? claudeCosts(anthropicKey, now).catch((e) => ({ error: why(e, "Anthropic") })) : { error: "No Anthropic admin key is set up yet." },
    openaiKey ? openaiCosts(openaiKey, now).catch((e) => ({ error: why(e, "OpenAI") })) : { error: "No OpenAI admin key is set up yet." },
    elevenKey ? elevenUsage(elevenKey.trim(), now).catch((e) => ({ error: why(e, "ElevenLabs") })) : { error: "No ElevenLabs key is set up yet." },
  ]);
  const out = { at: now.toISOString(), claude, openai, elevenlabs };
  if (!claude.error && !openai.error && !elevenlabs.error) cache = { at: Date.now(), out };
  return out;
}

// Tangee's api_costs tool: owners only, so staff never see what the company spends.
// Same figures (and cache) as the Settings page.
function costsTools(person, keys) {
  if (!person || !person.owner) return [];
  return [betaTool({
    name: "api_costs",
    description: "What Anthropic (Claude: Tangee's chat, the Overview summaries, web searches) and OpenAI (voice to text) have billed HPH, in USD, from their own billing: this month and last month, cost per day this month (UTC dates) and a breakdown. Whole-account figures; Anthropic's can be up to a day behind. Also ElevenLabs (Tangee's voice replies), which bills a plan with monthly credits rather than per-use dollars: the plan (tier), credits used and the plan's limit this period, when they reset, any overage and the next invoice in USD, and credits per day and per model this month (eleven_multilingual_v2 = Natural quality, eleven_flash_v2_5 = Fast).",
    inputSchema: { type: "object", properties: { refresh: { type: "boolean", description: "Ask the companies again instead of using figures up to 15 minutes old." } } },
    run: async ({ refresh } = {}) => {
      const out = await apiCosts({ anthropicKey: keys.anthropic, openaiKey: keys.openai, elevenKey: keys.elevenlabs, refresh: refresh === true });
      const slim = (d) => d.error ? d : { ...d, days: d.days.filter((x) => x.usd || x.credits) };   // days with no use left out
      return JSON.stringify({ checkedAt: out.at, currency: "USD", claude: slim(out.claude), openai: slim(out.openai), elevenlabs: slim(out.elevenlabs) });
    },
  })];
}

module.exports = { apiCosts, costsTools };
