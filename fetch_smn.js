/* ============================================================================
   fetch_smn.js  ·  Alertas del SMN desde su API interna (ws1.smn.gob.ar)
   ----------------------------------------------------------------------------
   Scrapfly trae la homepage pasando Cloudflare -> sacamos el token (JWT) del
   HTML -> consultamos ws1 (sin Cloudflare) con ese token. Normaliza cada alerta
   a un formato limpio y filtrable por zona. Descubre la ruta de las SAT probando
   varias candidatas con el mismo token (gratis) y mirando el HTML.

   Secret: SCRAPFLY_KEY. Corre en GitHub Actions. Escribe docs/alerts.json.
   Costo Scrapfly: 1 llamada por corrida (solo la homepage). Las consultas a ws1
   son gratis (no tienen Cloudflare).
   ============================================================================ */

const fs = require("node:fs");

const KEY  = process.env.SCRAPFLY_KEY;
const HOME = "https://www.smn.gob.ar/";
const OUT  = "docs/alerts.json";
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

// Endpoints a consultar en ws1 (con el token). shortterm = ACP (confirmado).
// Para las SAT probamos varias rutas candidatas: la que dé 200 con array queda.
const ENDPOINTS = [
  { path: "warning/shortterm/", kind: "acp" },
  { path: "warning/alert/",     kind: "sat" },
  { path: "warning/",           kind: "sat" },
  { path: "alert/",             kind: "sat" },
  { path: "warning/area/",      kind: "sat" },
  { path: "warning/alert/all/", kind: "sat" },
];

async function scrapfly(url, extra = {}) {
  const p = new URLSearchParams(Object.assign({
    key: KEY, url, asp: "true", render_js: "true", rendering_wait: "9000",
  }, extra));
  const r = await fetch("https://api.scrapfly.io/scrape?" + p.toString(),
                        { headers: { accept: "application/json" } });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { http: r.status, j };
}

function bbox(g) {
  try {
    const xs = [], ys = [];
    const walk = (c) => { if (typeof c[0] === "number") { xs.push(c[0]); ys.push(c[1]); } else c.forEach(walk); };
    if (g && g.coordinates) walk(g.coordinates);
    if (xs.length) return { w: Math.min(...xs), s: Math.min(...ys), e: Math.max(...xs), n: Math.max(...ys) };
  } catch (_) {}
  return null;
}

// Normaliza una alerta cruda del SMN a algo limpio y filtrable por zona.
function norm(a, kind) {
  const provinces = (a.provinces || []).map((p) => ({ id: p.id, name: p.name }));
  const locationIds = [].concat(...(a.provinces || []).map((p) => p.locations || []));
  return {
    id: a.id,
    source: kind,                          // "acp" (corto plazo) | "sat" (alerta)
    event: (a.title || "").trim(),
    severity: a.severity || "",
    from: a.date || a.onset || null,
    to: a.end_date || a.expires || null,
    region: a.region || "",
    zones: a.zones || [],                  // ["PROVINCIA: deptos..."]
    provinces,                             // para filtrar por provincia
    locationIds,                           // para filtrar por localidad (preciso)
    instructions: a.instructions || "",
    images: (a.images || []).filter((i) => i && i.url).map((i) => ({ title: i.title, url: i.url })),
    bbox: bbox(a.geometry),                // caja envolvente (sin el polígono completo)
  };
}

async function main() {
  if (!KEY) throw new Error("Falta el secret SCRAPFLY_KEY en el repo.");

  // 1) Homepage vía Scrapfly -> token
  const home = await scrapfly(HOME);
  const res = (home.j && home.j.result) ? home.j.result : {};
  const html = res.content || "";
  const diag = {
    scrapflyHttp: home.http, pageStatus: res.status_code, success: res.success,
    htmlLen: html.length,
    cfChallenge: /un momento|just a moment|checking your browser|cf-challenge/i.test(html),
  };
  if (!html) diag.scrapflyResp = JSON.stringify(home.j).slice(0, 400);

  let token = null, tokenSource = null;
  const mt = html.match(JWT_RE);
  if (mt) { token = mt[0]; tokenSource = "html"; }
  diag.tokenFound = !!token; diag.tokenSource = tokenSource;

  // Pistas de endpoints que menciona el HTML (para descubrir rutas)
  diag.apiHints = [...new Set((html.match(/\/v1\/[A-Za-z0-9/_-]+/g) || []))].slice(0, 30);

  // 2) Consultar ws1 con el token (gratis, sin Cloudflare)
  const captured = [];
  const endpointStatus = {};
  const getJson = async (path, scheme) => {
    const headers = { accept: "application/json" };
    if (token && scheme) headers.authorization = scheme + " " + token;
    const r = await fetch("https://ws1.smn.gob.ar/v1/" + path, { headers });
    let body = null;
    try { body = await r.json(); } catch (_) { try { body = { _text: (await r.text()).slice(0, 160) }; } catch (e) {} }
    return { status: r.status, body };
  };
  for (const ep of ENDPOINTS) {
    if (!token) break;
    let got = null;
    for (const sch of ["JWT", "Bearer"]) {
      try { got = await getJson(ep.path, sch); } catch (e) { got = { status: 0, body: { _error: String(e).slice(0, 120) } }; }
      if (got.status === 200) break;
    }
    endpointStatus[ep.path] = got ? got.status : "err";
    if (got && got.status === 200 && Array.isArray(got.body)) {
      captured.push({ path: ep.path, kind: ep.kind, arr: got.body });
    }
  }
  diag.endpointStatus = endpointStatus;

  // 3) Normalizar + dedup por (source,id)
  const seen = new Set(); const alerts = [];
  for (const c of captured) {
    for (const a of c.arr) {
      const key = c.kind + ":" + (a.id != null ? a.id : JSON.stringify(a).slice(0, 60));
      if (seen.has(key)) continue; seen.add(key);
      alerts.push(norm(a, c.kind));
    }
  }

  const out = {
    generated: new Date().toISOString(),
    count: alerts.length,
    ok: alerts.length > 0,
    ...diag,
    alerts,
  };
  fs.mkdirSync("docs", { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`count=${out.count} token=${out.tokenFound} scrapfly=${out.scrapflyHttp}/${out.pageStatus} endpoints=${JSON.stringify(endpointStatus)}`);
}

main().catch((e) => {
  console.error("ERROR:", e);
  try {
    fs.mkdirSync("docs", { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(
      { generated: new Date().toISOString(), count: 0, ok: false, error: String(e).slice(0, 400), alerts: [] }, null, 1));
  } catch (_) {}
  process.exit(1);
});
