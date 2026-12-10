/* ============================================================================
   fetch_smn.js  ·  Alertas del SMN desde su API interna (ws1.smn.gob.ar)
   ----------------------------------------------------------------------------
   El SMN publica un token (JWT) en el HTML de su homepage. Con ese token se
   consulta ws1 (que NO tiene Cloudflare y es GRATIS). La homepage sí tiene
   Cloudflare, así que para sacar el token se pasa por Scrapfly (residencial).

   AHORRO DE CRÉDITOS — caché de token:
     1) Si hay token guardado (docs/token.txt), se prueba ws1 directo (gratis).
     2) Solo si ese token venció (401/403) se llama a Scrapfly para renovarlo,
        primero sin render_js (barato) y, si no aparece, con render_js (caro).
   Así la mayoría de las corridas NO gastan Scrapfly: consultan ws1 con el token
   cacheado. Solo se gasta un puñado de créditos cuando el JWT vence.

   Secret: SCRAPFLY_KEY. Corre en GitHub Actions. Escribe docs/alerts.json y,
   cuando renueva, docs/token.txt.
   ============================================================================ */

const fs = require("node:fs");

const KEY        = process.env.SCRAPFLY_KEY;
const HOME       = "https://www.smn.gob.ar/";
const OUT        = "docs/alerts.json";
const TOKEN_FILE = "docs/token.txt";
const JWT_RE     = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

async function scrapfly(url, extra = {}) {
  const p = new URLSearchParams(Object.assign({ key: KEY, url, asp: "true" }, extra));
  const r = await fetch("https://api.scrapfly.io/scrape?" + p.toString(),
                        { headers: { accept: "application/json" } });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { http: r.status, j };
}

// Consulta ws1 con el token (JWT). Gratis, sin Cloudflare.
async function ws1(path, token) {
  const r = await fetch("https://ws1.smn.gob.ar/v1/" + path, {
    headers: { accept: "application/json", authorization: "JWT " + token },
  });
  let body = null;
  try { body = await r.json(); } catch (_) {}
  return { status: r.status, body };
}

// exp del JWT (para saber cuánto dura y afinar la frecuencia del cron).
function jwtExp(t) {
  try {
    const seg = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const p = JSON.parse(Buffer.from(seg, "base64").toString("utf8"));
    if (p && p.exp) return { exp: p.exp, inMin: Math.round((p.exp * 1000 - Date.now()) / 60000) };
  } catch (_) {}
  return null;
}

// Renueva el token vía Scrapfly: barato primero (sin JS), caro si hace falta.
async function refreshToken(diag) {
  for (const js of ["false", "true"]) {
    const extra = js === "true" ? { render_js: "true", rendering_wait: "9000" } : {};
    const { http, j } = await scrapfly(HOME, extra);
    const res = (j && j.result) ? j.result : {};
    const html = res.content || "";
    diag.scrapfly.push({
      render_js: js, scrapflyHttp: http, pageStatus: res.status_code, htmlLen: html.length,
      cf: /un momento|just a moment|checking your browser/i.test(html),
    });
    const m = html.match(JWT_RE);
    if (m) return m[0];
  }
  return null;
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
  return {
    id: a.id,
    source: kind,                          // "acp" (aviso a corto plazo)
    event: (a.title || "").trim(),
    severity: a.severity || "",
    from: a.date || a.onset || null,
    to: a.end_date || a.expires || null,
    region: a.region || "",
    zones: a.zones || [],                  // ["PROVINCIA: deptos..."]  -> filtro por zona
    provinces: (a.provinces || []).map((p) => ({ id: p.id, name: p.name })),
    locationIds: [].concat(...(a.provinces || []).map((p) => p.locations || [])),
    instructions: a.instructions || "",
    images: (a.images || []).filter((i) => i && i.url).map((i) => ({ title: i.title, url: i.url })),
    bbox: bbox(a.geometry),
  };
}

async function main() {
  if (!KEY) throw new Error("Falta el secret SCRAPFLY_KEY en el repo.");

  const diag = { scrapfly: [], usedScrapfly: false, tokenSource: null };

  // 1) token cacheado -> probar ws1 gratis
  let token = null;
  try { if (fs.existsSync(TOKEN_FILE)) token = fs.readFileSync(TOKEN_FILE, "utf8").trim() || null; } catch (_) {}
  diag.hadCachedToken = !!token;

  let acp = token ? await ws1("warning/shortterm/", token) : { status: 0 };

  // 2) si el token venció (o no había), renovar con Scrapfly y reintentar
  if (acp.status !== 200) {
    diag.cachedTokenStatus = acp.status;
    const fresh = await refreshToken(diag);
    diag.usedScrapfly = true;
    if (fresh) {
      token = fresh; diag.tokenSource = "scrapfly";
      try { fs.mkdirSync("docs", { recursive: true }); fs.writeFileSync(TOKEN_FILE, token); } catch (_) {}
      acp = await ws1("warning/shortterm/", token);
    }
  } else {
    diag.tokenSource = "cache";
  }

  diag.tokenFound = !!token;
  diag.tokenExp = token ? jwtExp(token) : null;
  diag.acpStatus = acp.status;

  // 3) normalizar
  const alerts = [];
  if (acp.status === 200 && Array.isArray(acp.body)) {
    for (const a of acp.body) alerts.push(norm(a, "acp"));
  }

  const out = {
    generated: new Date().toISOString(),
    count: alerts.length,
    ok: acp.status === 200,
    ...diag,
    alerts,
  };
  fs.mkdirSync("docs", { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`count=${out.count} acp=${acp.status} tokenSource=${diag.tokenSource} scrapfly=${diag.usedScrapfly} exp=${diag.tokenExp ? diag.tokenExp.inMin + "min" : "?"}`);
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
