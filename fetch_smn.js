/* ============================================================================
   fetch_smn.js  ·  Alertas del SMN desde su API interna (ws1.smn.gob.ar)
   ----------------------------------------------------------------------------
   La homepage del SMN está detrás de Cloudflare ("Un momento…"). El stealth
   común no lo pasa, así que usamos puppeteer-real-browser (Chrome real +
   solucionador de Cloudflare/turnstile). Una vez adentro, la página llama a la
   API con un token (JWT): lo CAPTURAMOS del header Authorization (o del HTML /
   localStorage) y con él consultamos warning/shortterm (ACP) y warning/alert
   (SAT) — ws1 NO está detrás de Cloudflare, solo pide ese token.

   Corre en GitHub Actions (ver .github/workflows/smn.yml). Escribe docs/alerts.json.
   ============================================================================ */

const { connect } = require("puppeteer-real-browser");
const fs = require("node:fs");

const HOME  = "https://www.smn.gob.ar/";
const HOSTS = ["ws1.smn.gob.ar", "ws.smn.gob.ar"];
const OUT   = "docs/alerts.json";
const isApi = (u) => HOSTS.some((h) => u.includes(h));
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const captured = [];
  const seenApi = new Set();
  let authHeader = null;

  const { browser, page } = await connect({
    headless: false,
    turnstile: true,                 // resuelve el challenge de Cloudflare
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    customConfig: {},
    connectOption: {},
    disableXvfb: false,              // en Linux arranca Xvfb solo
  });

  page.on("request", (req) => {
    try { const u = req.url(); if (!isApi(u)) return;
      seenApi.add(u.split("?")[0]);
      const a = req.headers()["authorization"];
      if (a && !authHeader) authHeader = a;
    } catch (_) {}
  });
  page.on("response", async (res) => {
    try { const u = res.url(); if (!isApi(u)) return;
      const ct = (res.headers()["content-type"] || "");
      if (!ct.includes("json")) return;
      captured.push({ url: u.split("?")[0], status: res.status(), json: await res.json() });
    } catch (_) {}
  });

  // 1) Homepage: pasar Cloudflare y dejar que dispare las llamadas con token
  let homeTitle = "", cfChallenge = false, pageToken = null, lsToken = null;
  const stillCh = (t) => !t || /momento|moment|just a|checking/i.test(t);
  try { await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 120000 }); } catch (_) {}
  for (let i = 0; i < 24; i++) {                  // hasta ~72 s esperando el challenge
    let t = ""; try { t = await page.title(); } catch (_) {}
    if (!stillCh(t)) break;
    await sleep(3000);
  }
  await sleep(8000);                              // margen para las llamadas con token
  try { homeTitle = await page.title(); } catch (_) {}
  try {
    const html = await page.content();
    cfChallenge = /un momento|just a moment|checking your browser|cf-challenge/i.test(html);
    const m = html.match(JWT_RE); if (m) pageToken = m[0];
  } catch (_) {}
  try {
    lsToken = await page.evaluate(() => {
      try { for (const k of Object.keys(localStorage)) {
        const v = localStorage.getItem(k);
        const mm = v && v.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
        if (mm) return mm[0];
      } } catch (e) {} return null;
    });
  } catch (_) {}

  const headerToken = authHeader ? authHeader.replace(/^(JWT|Bearer)\s+/i, "") : null;
  const token = headerToken || pageToken || lsToken;
  const tokenSource = headerToken ? "header" : pageToken ? "page" : lsToken ? "localStorage" : null;
  const headerScheme = authHeader ? authHeader.split(" ")[0] : null;

  // 2) Consultar los endpoints con el token (ws1 no tiene Cloudflare: fetch directo)
  const schemes = headerScheme ? [headerScheme] : ["JWT", "Bearer"];
  const tryGet = async (path) => {
    const attempts = token ? schemes : [null];
    for (const sch of attempts) {
      try {
        const headers = { accept: "application/json" };
        if (token && sch) headers.authorization = sch + " " + token;
        const r = await fetch("https://ws1.smn.gob.ar/v1/" + path, { headers });
        const status = r.status; let body = null;
        try { body = await r.json(); }
        catch (_) { try { body = { _text: (await r.text()).slice(0, 200) }; } catch (e) {} }
        captured.push({ url: "v1/" + path, status, scheme: sch, json: body });
        if (status === 200) return;
      } catch (e) { captured.push({ url: "v1/" + path, _error: String(e).slice(0, 140) }); }
    }
  };
  await tryGet("warning/shortterm/");
  await tryGet("warning/alert/");

  try { await browser.close(); } catch (_) {}

  // 3) Normalizar (dedup por identifier/id)
  const seen = new Set(); const alerts = [];
  const add = (a, kind) => {
    if (!a || typeof a !== "object") return;
    const id = a.identifier || a._id || a.id || a.hash || JSON.stringify(a).slice(0, 80);
    if (seen.has(id)) return; seen.add(id); alerts.push({ kind, id, raw: a });
  };
  for (const c of captured) {
    const d = c.json; if (!d || typeof d !== "object") continue;
    if (c.status && c.status !== 200) continue;
    const arr = Array.isArray(d) ? d : (d.results || d.alerts || d.warnings || d.data || d.items || d.features || []);
    const kind = c.url.includes("shortterm") ? "acp" : c.url.includes("alert") ? "alerta" : "otro";
    if (Array.isArray(arr)) arr.forEach((a) => add(a, kind));
  }

  const out = {
    generated: new Date().toISOString(),
    count: alerts.length,
    cfOk: captured.some((c) => c.status === 200),
    tokenFound: !!token, tokenSource, tokenScheme: headerScheme,
    homeTitle, cfChallenge, seenApi: [...seenApi],
    endpoints: [...new Set(captured.map((c) => c.url))],
    alerts, _raw: captured.slice(0, 12),
  };
  fs.mkdirSync("docs", { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`count=${out.count} cfOk=${out.cfOk} token=${out.tokenFound}(${out.tokenSource}) cf=${out.cfChallenge} title="${out.homeTitle}" seenApi=${out.seenApi.length}`);
}

main().catch((e) => {
  console.error("ERROR:", e);
  try {
    fs.mkdirSync("docs", { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(
      { generated: new Date().toISOString(), count: 0, cfOk: false, error: String(e).slice(0, 400), alerts: [] }, null, 1));
  } catch (_) {}
  process.exit(1);
});
