# SMN fetcher v2 (API interna, navegador headless)

Baja las alertas del SMN **desde la API interna que usa la app** (`ws1.smn.gob.ar/v1`),
que tiene los avisos en tiempo real — a diferencia del RSS/CAP, que va con retraso.
Esa API está detrás de **Cloudflare** y necesita un **navegador real** para pasar el
challenge, así que esto corre **Chromium headless (Playwright + stealth, bajo xvfb)**
dentro de **GitHub Actions** (gratis, sin PC propia) cada ~10 min, y publica
`docs/alerts.json` en **GitHub Pages** (sin WAF). El relay de Netlify lee ese JSON.

```
GitHub Actions (Playwright) → abre web del SMN, pasa Cloudflare,
   intercepta ws1.smn.gob.ar/v1/warning/shortterm (ACP) + warning/alert (SAT)
   → docs/alerts.json → GitHub Pages → relay Netlify (filtra por zona) → estaciones
```

## Archivos
```
fetch_smn.js                 # abre el SMN con Chromium y escribe docs/alerts.json
package.json                 # dependencias (playwright + stealth)
.github/workflows/smn.yml    # corre cada 10 min y commitea el JSON
docs/alerts.json             # lo sirve GitHub Pages (arranca vacío)
```

## Pasos (una sola vez)

1. **Creá un repo PÚBLICO** en GitHub (ej. `smn-fetcher`). Público porque GitHub
   Pages gratis necesita repo público.
2. **Subí estos archivos** manteniendo la estructura de carpetas (incluida
   `.github/workflows/smn.yml` y `docs/alerts.json`).
3. **Activá GitHub Pages:** *Settings → Pages → Source: Deploy from a branch →
   Branch: `main` / carpeta `/docs` → Save*. Te queda la URL:
   `https://TU_USUARIO.github.io/smn-fetcher/alerts.json`
4. **Activá Actions** si está deshabilitado: pestaña *Actions → enable*.
5. **Corré el workflow a mano** la primera vez: *Actions → "Fetch SMN alerts" →
   Run workflow*. Tarda unos minutos (instala Chromium la 1ª vez).
6. Cuando termine, **abrí `docs/alerts.json`** en el repo (o la URL de Pages) y
   **pasámelo tal cual**. Mirá sobre todo:
   - `"cfOk": true`  → pasó Cloudflare y capturó la API. 🎉
   - `"endpoints": [...]`  → qué endpoints respondieron.
   - `"_raw": [...]`  → el formato REAL de la API interna (lo necesito para
     escribir bien el parser y enchufar el relay).

   Si `"cfOk": false` o `count` es 0, **mandámelo igual** con el log del Action —
   con eso ajusto el fetcher (puede necesitar uno o dos retoques para el Cloudflare).

7. Con tu `alerts.json` real, yo termino el **parser** (normaliza evento/zona/
   severidad/texto por `identifier`) y apunto el **relay de Netlify** a tu URL de
   Pages. Las estaciones no cambian nada: siguen consultando Netlify por zona.

## Notas
- **Por qué navegador y no `curl_cffi`:** la API interna tiene challenge de
  JavaScript de Cloudflare; `curl_cffi` imita el TLS pero no ejecuta JS, así que no
  pasa. El RSS/CAP sí se puede con cliente pelado, pero es la data lenta.
- **Gratis y siempre disponible:** GitHub Actions corre en la nube, no necesitás
  PC prendida. El cron puede demorarse algunos minutos en horas pico; si el repo
  queda 60 días sin actividad, Actions se pausa (lo reactivás con un click).
- El `alerts.json` de alertas meteo no es información sensible, por eso el repo
  público no es problema.
