# SMN fetcher (GitHub Actions) — vence el WAF del SMN

El SMN bloquea a los clientes "pelados" (ESP32, fetch de Netlify) con 503.
`curl_cffi` imita la huella TLS real de Chrome y pasa el filtro. Esto corre
**gratis en GitHub Actions** (nube, sin PC) cada ~10 min, baja las alertas y las
publica como `alerts.json` en **GitHub Pages** (sin WAF). El relay de Netlify lee
ese JSON y lo filtra por zona para cada estación.

```
GitHub Actions (curl_cffi) → docs/alerts.json → GitHub Pages
        → Netlify /api/smn (filtra por zona) → estaciones
```

## Archivos
```
fetch_smn.py                     # baja el SMN con curl_cffi y escribe docs/alerts.json
.github/workflows/smn.yml        # corre cada 10 min y commitea el JSON
docs/alerts.json                 # lo sirve GitHub Pages (arranca vacío)
```

## Pasos (una sola vez, ~10 min)

1. **Creá un repo** en GitHub (ej. `smn-fetcher`), **público** (Pages gratis necesita público en cuentas free).
2. **Subí estos archivos** manteniendo la estructura de carpetas (incluida `.github/workflows/smn.yml` y `docs/alerts.json`).
   - Por web: *Add file → Upload files* y arrastrá todo. GitHub respeta las carpetas si subís el árbol completo (o creá los archivos uno por uno con *Create new file* usando la ruta con `/`).
3. **Habilitá GitHub Pages:** *Settings → Pages → Source: Deploy from a branch → Branch: `main` / carpeta `/docs` → Save*.
   - Te queda la URL: `https://TU_USUARIO.github.io/smn-fetcher/alerts.json`
4. **Habilitá Actions** si está deshabilitado: pestaña *Actions → I understand… enable*.
5. **Corré el workflow a mano** la primera vez: *Actions → "Fetch SMN alerts" → Run workflow*.
   - Cuando termine (tilde verde), abrí `https://TU_USUARIO.github.io/smn-fetcher/alerts.json` en el navegador. Si ves `{"generated":..., "count":N, "alerts":[...]}` con alertas → **funcionó, venció el WAF**. 🎉
   - (Puede tardar 1-2 min en aparecer en Pages la primera vez.)

6. **Pasame esa URL de Pages** (`.../alerts.json`). Yo la configuro en el relay de
   Netlify (variable `SMN_SOURCE_URL`) y redeployo. Desde ahí, las estaciones
   consultan Netlify como siempre y reciben las alertas.

## Notas
- **curl_cffi** es la clave: imita el TLS de Chrome, así que pasa el anti-bot
  venga de donde venga (incluido el datacenter de GitHub).
- GitHub Actions free: el cron puede demorarse algunos minutos en horas pico, y
  si el repo queda 60 días sin actividad, Actions se pausa (lo reactivás con un
  click). Para alertas meteo cada 10-15 min está perfecto.
- Si preferís no exponer el repo público, se puede usar GitHub Pages privado solo
  en planes pagos; alternativamente lo dejamos público (el JSON de alertas no es
  información sensible).
