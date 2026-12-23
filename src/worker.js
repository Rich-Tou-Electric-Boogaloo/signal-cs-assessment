import { KEY } from "./key.js";
// Signal Support Desk Challenge — Cloudflare Worker
// Serves the assessment page from ./public and stores finished results in Workers KV.
// Bindings (see wrangler.toml): ASSETS (static files), RESULTS (KV). Secret: ASSESSOR_PIN.

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const configuredPin = env => String(env.ASSESSOR_PIN ?? "").trim();
const isAssessor = (req, env) =>
  !!configuredPin(env) && String(req.headers.get("x-assessor-pin") || "").trim() === configuredPin(env);

// Safe status check: says whether things are set up, never reveals the PIN.
function health(env) {
  const raw = env.ASSESSOR_PIN;
  return json({
    ok: true,
    pinSet: !!configuredPin(env),
    pinHadExtraSpaces: typeof raw === "string" && raw !== raw.trim(),
    resultsStoreConnected: !!env.RESULTS,
  });
}

// Workers KV metadata is capped at 1024 bytes: drop the longest optional fields until it fits.
function fitMeta(meta) {
  const m = { ...meta };
  while (JSON.stringify(m).length > 1000 && Array.isArray(m.flagTypes) && m.flagTypes.length) m.flagTypes = m.flagTypes.slice(0, -1);
  if (JSON.stringify(m).length > 1000) m.name = String(m.name || "").slice(0, 40);
  return m;
}

function cleanFlagTypes(f) {
  if (!Array.isArray(f)) return null;
  return f.slice(0, 20).map(x => String(x).slice(0, 120));
}

// Interview progression bands, set by the assessor (assessor only).
async function getSettings(req, env) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  const v = await env.RESULTS.get("settings:bands");
  return json({ bands: v ? JSON.parse(v) : null });
}
async function saveSettings(req, env) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const b = body && body.bands;
  const iv = Math.round(Number(b && b.interview)), rv = Math.round(Number(b && b.review));
  if (!(iv >= 0 && iv <= 100 && rv >= 0 && rv <= 100 && rv <= iv)) return json({ error: "bad_bands" }, 400);
  const disq = Array.isArray(b.disq) ? b.disq.slice(0, 80).map(x => String(x).slice(0, 120)) : [];
  await env.RESULTS.put("settings:bands", JSON.stringify({ interview: iv, review: rv, disq }));
  return json({ ok: true });
}

function cleanParts(p) {
  if (!p || typeof p !== "object") return null;
  const n = k => Math.round((Number(p[k]) || 0) * 10) / 10;
  return { prio: n("prio"), acc: n("acc"), judg: n("judg"), adapt: n("adapt") };
}

// Mark or unmark a saved result as part of the team benchmark (assessor only).
async function setBenchmark(req, env, id) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const key = "r:" + id;
  const { value, metadata } = await env.RESULTS.getWithMetadata(key);
  if (value == null) return json({ error: "not_found" }, 404);
  const meta = { ...(metadata || {}), bench: !!body.on };
  if (body.parts) meta.parts = cleanParts(body.parts);
  if (body.total != null) meta.total = Math.round(Number(body.total) || 0);
  if (body.proof !== undefined) meta.proof = body.proof == null ? null : String(body.proof).slice(0, 40);
  if (body.flagTypes !== undefined) meta.flagTypes = cleanFlagTypes(body.flagTypes);
  await env.RESULTS.put(key, value, { metadata: fitMeta(meta) });
  return json({ ok: true });
}

// Save the score the assessor's browser worked out for a response (assessor only).
async function setScore(req, env, id) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const key = "r:" + id;
  const { value, metadata } = await env.RESULTS.getWithMetadata(key);
  if (value == null) return json({ error: "not_found" }, 404);
  const meta = { ...(metadata || {}),
    total: Math.round(Number(body.total) || 0),
    flags: Number(body.flags) || 0,
    traps: String(body.traps || "").slice(0, 10),
    integ: body.integ == null ? null : Number(body.integ) || 0,
    parts: cleanParts(body.parts),
    proof: body.proof == null ? null : String(body.proof).slice(0, 40),
    flagTypes: cleanFlagTypes(body.flagTypes) };
  await env.RESULTS.put(key, value, { metadata: fitMeta(meta) });
  return json({ ok: true });
}

// Save the assessor's 0-5 ratings for each written reply (assessor only).
async function setWriting(req, env, id) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const key = "r:" + id;
  const { value, metadata } = await env.RESULTS.getWithMetadata(key);
  if (value == null) return json({ error: "not_found" }, 404);
  const ratings = {};
  for (const [k, v] of Object.entries((body && body.ratings) || {}).slice(0, 10)) { const n = Math.round(Number(v)); if (/^\d+$/.test(k) && n >= 0 && n <= 5) ratings[k] = n; }
  const vals = Object.values(ratings);
  const writing = vals.length ? Math.round(vals.reduce((a, c) => a + c, 0) / vals.length * 10) / 10 : null;
  const data = JSON.parse(value); data.writing = ratings;
  const meta = { ...(metadata || {}) }; if (writing == null) delete meta.writing; else meta.writing = writing;
  await env.RESULTS.put(key, JSON.stringify(data), { metadata: fitMeta(meta) });
  return json({ ok: true, writing });
}

// A candidate's optional feedback on the exercise. No PIN: allowed once, within 6 hours of finishing.
async function setFeedback(req, env, id) {
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const r = Math.round(Number(body && body.r));
  if (!(r >= 1 && r <= 5)) return json({ error: "bad_rating" }, 400);
  const key = "r:" + id;
  const { value, metadata } = await env.RESULTS.getWithMetadata(key);
  if (value == null) return json({ error: "not_found" }, 404);
  const data = JSON.parse(value);
  if (data.feedback) return json({ error: "already_sent" }, 409);
  if (Date.now() - Number((metadata || {}).finishedAt || 0) > 6 * 3600 * 1000) return json({ error: "too_late" }, 403);
  data.feedback = { r, c: String((body && body.c) || "").slice(0, 500), at: Date.now() };
  await env.RESULTS.put(key, JSON.stringify(data), { metadata: fitMeta({ ...(metadata || {}), fb: r }) });
  return json({ ok: true });
}

// The answer key, for assessors only. The candidate page never contains it.
function getKey(req, env) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  return json({ key: KEY });
}

// Record whether a candidate was hired and how they rated at 30, 60 and 90 days (assessor only).
async function setHire(req, env, id) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const key = "r:" + id;
  const { value, metadata } = await env.RESULTS.getWithMetadata(key);
  if (value == null) return json({ error: "not_found" }, 404);
  const rate = v => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : null; };
  const hire = body && body.hired ? { hired: true, r30: rate(body.r30), r60: rate(body.r60), r90: rate(body.r90) } : null;
  const meta = { ...(metadata || {}) };
  if (hire) meta.hire = hire; else delete meta.hire;
  await env.RESULTS.put(key, value, { metadata: fitMeta(meta) });
  return json({ ok: true, hire });
}

// Every saved result in full, for download (assessor only).
async function exportAll(req, env) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  const out = [];
  let cursor;
  do {
    const page = await env.RESULTS.list({ prefix: "r:", cursor });
    for (const k of page.keys) {
      const v = await env.RESULTS.get(k.name);
      if (v) out.push({ id: k.name.slice(2), meta: k.metadata || {}, ...JSON.parse(v) });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return json({ exportedAt: new Date().toISOString(), count: out.length, results: out });
}

async function saveResult(req, env) {
  if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500);
  const text = await req.text();
  if (text.length > 200000) return json({ error: "too_large" }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: "bad_json" }, 400); }
  if (!body || !body.raw || !Array.isArray(body.raw.set)) return json({ error: "bad_result" }, 400);
  const finishedAt = Number(body.finishedAt) || Date.now();
  // Keys sort newest first.
  const id = `${String(9999999999999 - finishedAt).padStart(13, "0")}-${crypto.randomUUID().slice(0, 8)}`;
  // Candidates only send their answers. Any score they send is ignored: the assessor's browser scores the
  // answers with the answer key (GET /api/key) and saves the score through POST /api/results/:id/score.
  const meta = { name: String(body.name || "").slice(0, 80), finishedAt, total: null };
  await env.RESULTS.put("r:" + id, JSON.stringify({ raw: body.raw, code: String(body.code || "") }), { metadata: fitMeta(meta) });
  return json({ ok: true, id });
}

async function readResults(req, env, url) {
  if (!configuredPin(env)) return json({ error: "pin_not_set" }, 403);
  if (!isAssessor(req, env)) return json({ error: "forbidden" }, 403);
  if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500);
  const rest = url.pathname.slice("/api/results".length).replace(/^\//, "");
  if (rest) {
    const v = await env.RESULTS.get("r:" + decodeURIComponent(rest));
    return v ? json(JSON.parse(v)) : json({ error: "not_found" }, 404);
  }
  const q = (url.searchParams.get("q") || "").toLowerCase();
  const results = [];
  let cursor;
  do {
    const page = await env.RESULTS.list({ prefix: "r:", cursor });
    for (const k of page.keys) {
      const m = k.metadata || {};
      if (q && !(m.name || "").toLowerCase().includes(q)) continue;
      results.push({ id: k.name.slice(2), ...m });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return json({ results });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/health") return health(env);
    if (url.pathname === "/api/results" && req.method === "POST") return saveResult(req, env);
    if (url.pathname === "/api/settings") {
      if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500);
      if (req.method === "GET") return getSettings(req, env);
      if (req.method === "POST") return saveSettings(req, env);
    }
    if (url.pathname === "/api/export" && req.method === "GET") { if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500); return exportAll(req, env); }
    const bm = url.pathname.match(/^\/api\/results\/([^/]+)\/benchmark$/);
    if (bm && req.method === "POST") { if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500); return setBenchmark(req, env, decodeURIComponent(bm[1])); }
    const sm = url.pathname.match(/^\/api\/results\/([^/]+)\/score$/);
    if (sm && req.method === "POST") { if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500); return setScore(req, env, decodeURIComponent(sm[1])); }
    if (url.pathname === "/api/key" && req.method === "GET") return getKey(req, env);
    const wm = url.pathname.match(/^\/api\/results\/([^/]+)\/(writing|feedback)$/);
    if (wm && req.method === "POST") { if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500); return (wm[2] === "writing" ? setWriting : setFeedback)(req, env, decodeURIComponent(wm[1])); }
    const hm = url.pathname.match(/^\/api\/results\/([^/]+)\/hire$/);
    if (hm && req.method === "POST") { if (!env.RESULTS) return json({ error: "storage_not_set_up" }, 500); return setHire(req, env, decodeURIComponent(hm[1])); }
    if (url.pathname.startsWith("/api/results") && req.method === "GET") return readResults(req, env, url);
    if (url.pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);

    const res = await env.ASSETS.fetch(req);
    const out = new Response(res.body, res);
    out.headers.set("x-robots-tag", "noindex, nofollow");
    out.headers.set("referrer-policy", "no-referrer");
    out.headers.set("cache-control", "no-store");
    return out;
  },
};
