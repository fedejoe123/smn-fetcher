/* ============================================================================
   fetch_smn.js  ·  Alertas del SMN desde su API interna (ws1.smn.gob.ar)
   ----------------------------------------------------------------------------
   La homepage del SMN está detrás de Cloudflare y las IPs de datacenter (GitHub
   Actions) no lo pasan. Scrapfly lo resuelve: corre un navegador real desde IP
   residencial, pasa Cloudflare y nos devuelve la página ya renderizada. De ahí
   sacamos el token (JWT) y, como ws1 NO tiene Cloudflare (solo pide token),
   consultamos warning/shortterm (ACP) y warning/alert (SAT) con un fetch normal.

   Requiere el secret SCRAPFLY_KEY (Settings → Secrets → Actions).
   Corre en GitHub Actions (ver .github/workflows/smn.yml). Escribe docs/alerts.json.
   ============================================================================ */

const fs = require("node:fs");

const KEY = process.env.SCRAPFLY_KEY;
const HOME = "https://www.smn.gob.ar/";
const OUT = "docs/alerts.json";
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

async function scrapfly(url, extra = {}) {
  const p = new URLSearchParams(Object.assign({
    key: KEY, url,
    asp: "true",           // Anti-Scraping Protection: pasa Cloudflare
    render_js: "true",     // ejecuta el JS de la página
    rendering_wait: "9000" // espera 9 s tras cargar
  }, extra));
  const r = await fetch("https://api.scrapfly.io/scrape?" + p.toString(),
                        { headers: { accept: "application/json" } });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { http: r.status, j };
}

async function main() {
  if (!KEY) throw new Error("Falta el secret SCRAPFLY_KEY en el repo.");

  // 1) Homepage del SMN vía Scrapfly (pasa Cloudflare)
  const home = await scrapfly(HOME);
  const res = (home.j && home.j.result) ? home.j.result : {};
  const html = res.content || "";
  const diag = {
    scrapflyHttp: home.http,
    pageStatus: res.status_code,
    success: res.success,
    htmlLen: html.length,
    cfChallenge: /un momento|just a moment|checking your browser|cf-challenge/i.test(html),
  };
  // Si Scrapfly devolvió error (sin content), dejamos su respuesta para diagnóstico
  if (!html) diag.scrapflyResp = JSON.stringify(home.j).slice(0, 400);

  // 2) Token (JWT): primero en el HTML renderizado
  let token = null, tokenSource = null;
  let m = html.match(JWT_RE);
  if (m) { token = m[0]; tokenSource = "html"; }

  // 2b) Si no está en el HTML, lo buscamos en localStorage con un JS scenario de Scrapfly
  if (!token) {
    const scen = JSON.stringify([
      { wait: 4000 },
      { execute: "return (function(){try{var o={};for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);o[k]=localStorage.getItem(k);}return JSON.stringify(o);}catch(e){return ''+e;}})()" }
    ]);
    const r2 = await scrapfly(HOME, { js_scenario: Buffer.from(scen).toString("base64") });
    diag.jsScenarioHttp = r2.http;
    try {
      const bd = r2.j && r2.j.result && r2.j.result.browser_data;
      const steps = bd && (bd.js_scenario || bd.javascript_evaluation_results || bd.js_scenario_steps);
      const blob = JSON.stringify(bd || {});
      const mm = blob.match(JWT_RE);
      if (mm) { token = mm[0]; tokenSource = "localStorage/scenario"; }
      diag.browserDataLen = blob.length;
    } catch (_) {}
  }

  diag.tokenFound = !!token;
  diag.tokenSource = tokenSource;
  diag.tokenPreview = token ? token.slice(0, 18) + "…" : null;

  // 3) Consultar ws1 con el token (ws1 no tiene Cloudflare: fetch directo)
  const captured = [];
  const tryGet = async (path) => {
    for (const sch of (token ? ["JWT", "Bearer"] : [null])) {
      try {
        const headers = { accept: "application/json" };
        if (token && sch) headers.authorization = sch + " " + token;
        const r = await fetch("https://ws1.smn.gob.ar/v1/" + path, { headers });
        let body = null;
        try { body = await r.json(); }
        catch (_) { try { body = { _text: (await r.text()).slice(0, 200) }; } catch (e) {} }
        captured.push({ url: "v1/" + path, status: r.status, scheme: sch, json: body });
        if (r.status === 200) return;
      } catch (e) { captured.push({ url: "v1/" + path, _error: String(e).slice(0, 140) }); }
    }
  };
  await tryGet("warning/shortterm/");
  await tryGet("warning/alert/");

  // 4) Normalizar (dedup por identifier/id)
  const seen = new Set(); const alerts = [];
  const add = (a, kind) => {
    if (!a || typeof a !== "object") return;
    const id = a.identifier || a._id || a.id || a.hash || JSON.stringify(a).slice(0, 80);
    if (seen.has(id)) return; seen.add(id); alerts.push({ kind, id, raw: a });
  };
  for (const c of captured) {
    const d = c.json; if (!d || typeof d !== "object" || c.status !== 200) continue;
    const arr = Array.isArray(d) ? d : (d.results || d.alerts || d.warnings || d.data || d.items || d.features || []);
    const kind = c.url.includes("shortterm") ? "acp" : c.url.includes("alert") ? "alerta" : "otro";
    if (Array.isArray(arr)) arr.forEach((a) => add(a, kind));
  }

  const out = {
    generated: new Date().toISOString(),
    count: alerts.length,
    cfOk: captured.some((c) => c.status === 200),
    ...diag,
    endpoints: [...new Set(captured.map((c) => c.url))],
    alerts,
    _raw: captured.slice(0, 12),
  };
  fs.mkdirSync("docs", { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`count=${out.count} cfOk=${out.cfOk} token=${out.tokenFound}(${out.tokenSource}) scrapfly=${out.scrapflyHttp}/${out.pageStatus} htmlLen=${out.htmlLen}`);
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
