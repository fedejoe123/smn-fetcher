/* ============================================================================
   fetch_smn.js  ·  Baja alertas del SMN desde su API INTERNA (la que usa la app)
   ----------------------------------------------------------------------------
   El RSS/CAP del SMN va con retraso respecto de la app. La app usa la API interna
   ws1.smn.gob.ar/v1 (avisos a corto plazo + alertas SAT), que está detrás de
   Cloudflare y necesita un NAVEGADOR REAL para pasar el challenge.

   Esto abre la web de alertas del SMN con Chromium headless (+ stealth, bajo xvfb),
   deja que la página pase Cloudflare y llame a su propia API, e INTERCEPTA esas
   respuestas JSON. Además reintenta el shortterm nacional con el mismo token/cookies.
   Escribe docs/alerts.json, que GitHub Pages sirve sin WAF.

   Corre en GitHub Actions cada ~10 min (ver .github/workflows/smn.yml).
   ============================================================================ */

const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth")();
const fs = require("node:fs");

chromium.use(stealth);

const START   = "https://www.smn.gob.ar/alertas";   // página de alertas (dispara la API)
const API_HINT = "ws1.smn.gob.ar";                   // host de la API interna
const OUT     = "docs/alerts.json";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

async function main() {
  const captured = [];      // [{url, json}]
  let authHeader = null;    // Authorization (JWT) que usa el frontend

  const browser = await chromium.launch({
    headless: false,        // no-headless bajo xvfb: pasa mejor el Cloudflare
    args: ["--no-sandbox", "--disable-dev-shm-usage",
           "--disable-blink-features=AutomationControlled"],
  });
  const ctx = await browser.newContext({
    userAgent: UA, locale: "es-AR", viewport: { width: 1366, height: 900 },
  });
  const page = await ctx.newPage();

  // Capturar el token que el frontend manda a la API
  page.on("request", (req) => {
    try {
      if (req.url().includes(API_HINT)) {
        const h = req.headers();
        if (h["authorization"]) authHeader = h["authorization"];
      }
    } catch (_) {}
  });
  // Capturar las respuestas JSON de la API interna
  page.on("response", async (res) => {
    try {
      const url = res.url();
      if (!url.includes(API_HINT)) return;
      const ct = res.headers()["content-type"] || "";
      if (!ct.includes("json")) return;
      const j = await res.json();
      captured.push({ url, json: j });
    } catch (_) {}
  });

  // 1) Cargar la web de alertas (pasa Cloudflare y dispara las llamadas a la API)
  try { await page.goto(START, { waitUntil: "networkidle", timeout: 90000 }); }
  catch (_) { /* seguimos: puede quedar en networkidle por long-polling */ }
  await page.waitForTimeout(9000);   // dar tiempo al challenge + llamadas tardías

  // 2) Pedir explícitamente los endpoints que queremos, con el mismo token y cookies
  //    (ctx.request comparte las cookies del browser, incluida cf_clearance).
  const tryGet = async (path) => {
    try {
      const r = await ctx.request.get(`https://ws1.smn.gob.ar/v1/${path}`, {
        headers: Object.assign({ accept: "application/json" },
                               authHeader ? { authorization: authHeader } : {}),
        timeout: 30000,
      });
      if (r.ok()) captured.push({ url: `v1/${path}`, json: await r.json() });
      else captured.push({ url: `v1/${path}`, json: { _httpStatus: r.status() } });
    } catch (e) { captured.push({ url: `v1/${path}`, json: { _error: String(e).slice(0,120) } }); }
  };
  await tryGet("warning/shortterm/");   // avisos a corto plazo (ACP) de todo el país
  await tryGet("warning/alert/");       // alertas SAT (puede requerir /location/{id})

  await browser.close();

  // 3) Normalizar: juntar todo, dedup por identifier/id
  const seen = new Set();
  const alerts = [];
  const add = (a, kind) => {
    if (!a || typeof a !== "object") return;
    const id = a.identifier || a._id || a.id || a.hash ||
               JSON.stringify(a).slice(0, 80);
    if (seen.has(id)) return;
    seen.add(id);
    alerts.push({ kind, id, raw: a });
  };
  for (const c of captured) {
    const d = c.json;
    if (!d || typeof d !== "object") continue;
    const arr = Array.isArray(d)
      ? d
      : (d.results || d.alerts || d.warnings || d.data || d.items || d.features || []);
    const kind = c.url.includes("shortterm") ? "acp"
               : c.url.includes("alert")     ? "alerta"
               : "otro";
    if (Array.isArray(arr)) arr.forEach((a) => add(a, kind));
  }

  const out = {
    generated: new Date().toISOString(),
    count: alerts.length,
    cfOk: captured.some((c) => c.json && !c.json._httpStatus && !c.json._error),
    endpoints: [...new Set(captured.map((c) => c.url))],
    alerts,
    // Muestra cruda de lo capturado, para afinar el parser/relay en la 1ª corrida:
    _raw: captured.slice(0, 12),
  };
  fs.mkdirSync("docs", { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`generated=${out.generated} count=${out.count} cfOk=${out.cfOk} endpoints=${out.endpoints.join(",")}`);
}

main().catch((e) => {
  console.error("ERROR:", e);
  // Dejar un alerts.json de diagnóstico igual, para no romper Pages
  try {
    fs.mkdirSync("docs", { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(
      { generated: new Date().toISOString(), count: 0, cfOk: false,
        error: String(e).slice(0, 300), alerts: [] }, null, 1));
  } catch (_) {}
  process.exit(1);
});
