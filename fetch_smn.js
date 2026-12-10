/* ============================================================================
   fetch_smn.js  ·  Alertas del SMN desde su API interna (ws1.smn.gob.ar)
   ----------------------------------------------------------------------------
   La API interna devuelve 401 sin token (JWT). El token lo publica el SMN en su
   homepage. Entonces: abrimos la homepage con Chromium (pasa Cloudflare),
   CAPTURAMOS el token (del header Authorization de las llamadas de la página, o
   buscándolo en el HTML / localStorage), y con ese token consultamos
   warning/shortterm (ACP) y warning/alert (SAT). Escribe docs/alerts.json.

   Corre en GitHub Actions cada ~10 min (ver .github/workflows/smn.yml).
   Esta versión agrega diagnóstico (tokenFound, seenApi, status por endpoint).
   ============================================================================ */

const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth")();
const fs = require("node:fs");

chromium.use(stealth);

const HOME  = "https://www.smn.gob.ar/";
const HOSTS = ["ws1.smn.gob.ar", "ws.smn.gob.ar"];   // posibles hosts de la API
const OUT   = "docs/alerts.json";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const isApi = (u) => HOSTS.some((h) => u.includes(h));
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

async function main() {
  const captured = [];          // respuestas JSON de la API
  const seenApi = new Set();    // rutas de API que la página llamó
  let authHeader = null;        // Authorization completo (con esquema)

  const browser = await chromium.launch({
    headless: false,
    args: ["--no-sandbox", "--disable-dev-shm-usage",
           "--disable-blink-features=AutomationControlled"],
  });
  const ctx = await browser.newContext({ userAgent: UA, locale: "es-AR",
    timezoneId: "America/Argentina/Buenos_Aires",
    viewport: { width: 1366, height: 900 },
    extraHTTPHeaders: { "accept-language": "es-AR,es;q=0.9,en;q=0.8" } });
  const page = await ctx.newPage();

  page.on("request", (req) => {
    try { const u = req.url(); if (!isApi(u)) return;
      seenApi.add(u.split("?")[0]);
      const a = req.headers()["authorization"];
      if (a && !authHeader) authHeader = a;
    } catch (_) {}
  });
  page.on("response", async (res) => {
    try { const u = res.url(); if (!isApi(u)) return;
      const ct = res.headers()["content-type"] || "";
      if (!ct.includes("json")) return;
      captured.push({ url: u.split("?")[0], status: res.status(), json: await res.json() });
    } catch (_) {}
  });

  // 1) Homepage: esperar a que Cloudflare resuelva el challenge "Un momento…"
  let homeTitle = "", cfChallenge = false, pageToken = null, lsToken = null;
  const stillChallenge = (t) => !t || /momento|moment|just a|checking/i.test(t);
  try { await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 90000 }); } catch (_) {}
  for (let i = 0; i < 16; i++) {                 // hasta ~50 s, con un reload al medio
    let t = ""; try { t = await page.title(); } catch (_) {}
    if (!stillChallenge(t)) break;
    if (i === 7) { try { await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 }); } catch (_) {} }
    await page.waitForTimeout(3000);
  }
  await page.waitForTimeout(6000);              // margen para que dispare las llamadas con token
  try { homeTitle = await page.title(); } catch (_) {}
  try {
    const html = await page.content();
    cfChallenge = /just a moment|checking your browser|cf-challenge|cdn-cgi\/challenge/i.test(html);
    const m = html.match(JWT_RE); if (m) pageToken = m[0];
  } catch (_) {}
  try {
    lsToken = await page.evaluate(() => {
      try { for (const k of Object.keys(localStorage)) {
        const v = localStorage.getItem(k);
        if (v && /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(v)) {
          const mm = v.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/); return mm ? mm[0] : v;
        } } } catch (e) {}
      return null;
    });
  } catch (_) {}

  const headerToken = authHeader ? authHeader.replace(/^(JWT|Bearer)\s+/i, "") : null;
  const token = headerToken || pageToken || lsToken;
  const tokenSource = headerToken ? "header" : pageToken ? "page" : lsToken ? "localStorage" : null;
  const headerScheme = authHeader ? authHeader.split(" ")[0] : null;

  // 2) Consultar los endpoints de alertas con el token (probando esquema)
  const schemes = headerScheme ? [headerScheme] : ["JWT", "Bearer"];
  const tryGet = async (path) => {
    const attempts = token ? schemes : [null];
    for (const sch of attempts) {
      try {
        const headers = { accept: "application/json" };
        if (token && sch) headers.authorization = sch + " " + token;
        const r = await ctx.request.get(`https://ws1.smn.gob.ar/v1/${path}`, { headers, timeout: 30000 });
        const status = r.status();
        let body = null;
        try { body = await r.json(); }
        catch (_) { try { body = { _text: (await r.text()).slice(0, 200) }; } catch (e) {} }
        captured.push({ url: `v1/${path}`, status, scheme: sch, json: body });
        if (status === 200) return;
      } catch (e) { captured.push({ url: `v1/${path}`, _error: String(e).slice(0, 140) }); }
    }
  };
  await tryGet("warning/shortterm/");
  await tryGet("warning/alert/");

  await browser.close();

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
    tokenFound: !!token,
    tokenSource,
    tokenScheme: headerScheme,
    homeTitle,
    cfChallenge,
    seenApi: [...seenApi],
    endpoints: [...new Set(captured.map((c) => c.url))],
    alerts,
    _raw: captured.slice(0, 12),
  };
  fs.mkdirSync("docs", { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`count=${out.count} cfOk=${out.cfOk} token=${out.tokenFound}(${out.tokenSource}) cf=${out.cfChallenge} seenApi=${out.seenApi.length}`);
}

main().catch((e) => {
  console.error("ERROR:", e);
  try {
    fs.mkdirSync("docs", { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(
      { generated: new Date().toISOString(), count: 0, cfOk: false, error: String(e).slice(0, 300), alerts: [] }, null, 1));
  } catch (_) {}
  process.exit(1);
});
