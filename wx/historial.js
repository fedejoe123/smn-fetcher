// Guarda en docs/historial.json un reporte del tiempo de la estación.
// Se conecta a APRS-IS en solo lectura, espera la próxima baliza y termina.
// Sin dependencias. La corre .github/workflows/historial.yml.
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

const STATION = process.env.STATION || "LU4AFJ-13";
const LOGIN = process.env.APRS_LOGIN || "LU4AFJ-WX"; // distinto del de la estación: APRS-IS no admite repetidos
const HOST = process.env.APRS_HOST || "rotate.aprs2.net";
const PORT = Number(process.env.APRS_PORT || 14580);
const WAIT_MIN = Number(process.env.WAIT_MIN || 65); // la baliza sale cada 30 min y a veces no la oye ningún iGate
const FILE = process.env.OUT_FILE || path.join(__dirname, "..", "docs", "historial.json");

const round1 = (v) => Math.round(v * 10) / 10;

// "LU4AFJ-13>APWX01,...:@231100z3437.98S/05824.24W_045/010g018t072r004p038P025h81b10086 comentario"
function parseWx(line, station) {
  const m = /^([^>]+)>[^:]*:(.*)$/.exec(line);
  if (!m || m[1].toUpperCase() !== station.toUpperCase()) return null;
  const w = /^(?:[@\/]\d{6}[zh\/]|[!=])\d{4}\.\d\d[NS].\d{5}\.\d\d[EW]_(\d{3}|\.{3}|\s{3})\/(\d{3}|\.{3}|\s{3})(.*)$/.exec(m[2]);
  if (!w) return null;
  // Los campos van pegados al viento; el comentario no puede confundirse con ellos.
  const block = /^(?:g[\d. ]{3}|t[-\d. ][\d. ]{2}|r[\d. ]{3}|p[\d. ]{3}|P[\d. ]{3}|h[\d. ]{2}|b[\d. ]{5})+/.exec(w[3]);
  const get = (k, n) => {
    const f = block && new RegExp(k + "(-?\\d+)").exec(block[0]);
    return f && f[1].length === n ? Number(f[1]) : null;
  };
  const conv = (v, fn) => (v === null ? null : round1(fn(v)));
  const mph = (v) => v * 1.609344, mm = (v) => v * 0.254;
  const raw = (s) => (/^\d+$/.test(s) ? Number(s) : null);
  const hum = get("h", 2);
  const r = {
    temp: conv(get("t", 3), (f) => ((f - 32) * 5) / 9),
    hum: hum === 0 ? 100 : hum, // en APRS, h00 es 100 %
    pres: conv(get("b", 5), (v) => v / 10),
    viento: conv(raw(w[2]), mph),
    rafaga: conv(get("g", 3), mph),
    dir: raw(w[1]),
    lluvia24: conv(get("p", 3), mm),
    lluviaDia: conv(get("P", 3), mm),
  };
  return Object.values(r).some((v) => v !== null) ? r : null;
}

function waitForReport() {
  return new Promise((resolve, reject) => {
    let sock, retry, buf = "", tries = 0, done = false;
    const end = (fn, v) => { done = true; clearTimeout(timer); clearTimeout(retry); sock?.destroy(); fn(v); };
    const timer = setTimeout(() => end(resolve, null), WAIT_MIN * 60000);
    const connect = () => {
      buf = "";
      sock = net.connect(PORT, HOST);
      sock.setTimeout(90000, () => sock.destroy(new Error("servidor en silencio"))); // manda un "#" cada ~20 s
      sock.on("connect", () => sock.write(`user ${LOGIN} pass -1 vers wx-historial 1.0 filter b/${STATION}\r\n`));
      sock.on("data", (d) => {
        buf += d.toString("latin1");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const l of lines) {
          if (l.startsWith("#")) { if (/logresp|aprsc|javAPRS/i.test(l) && !/GMT/.test(l)) console.log(l); continue; }
          console.log("oído:", l);
          const r = parseWx(l, STATION);
          if (r) return end(resolve, r);
        }
      });
      sock.on("error", (e) => console.log("conexión:", e.message));
      sock.on("close", () => {
        if (done) return;
        if (++tries > 10) return end(reject, new Error("APRS-IS no aceptó la conexión"));
        retry = setTimeout(connect, 10000);
      });
    };
    connect();
  });
}

function append(report) {
  let rows = [];
  if (fs.existsSync(FILE)) rows = JSON.parse(fs.readFileSync(FILE, "utf8"));
  rows.push({ t: new Date().toISOString().slice(0, 16) + "Z", ...report });
  // Una fila por línea: cada commit agrega una sola.
  fs.writeFileSync(FILE, "[\n" + rows.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n");
}

if (require.main === module) {
  waitForReport().then((r) => {
    if (!r) return console.log(`::warning::${STATION} no emitió ningún reporte en ${WAIT_MIN} minutos`);
    append(r);
    console.log("guardado:", JSON.stringify(r));
  }).catch((e) => { console.error(e.message); process.exit(1); });
}
module.exports = { parseWx };
