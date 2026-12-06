#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
fetch_smn.py  ·  Baja las alertas del SMN venciendo el WAF (curl_cffi)
---------------------------------------------------------------------
El SMN (ssl.smn.gob.ar) rebota a clientes "pelados" con 503. curl_cffi imita la
huella TLS real de Chrome, así que pasa el filtro. Corre en GitHub Actions cada
~10 min, parsea las alertas CAP y escribe docs/alerts.json, que GitHub Pages
sirve sin WAF. El relay de Netlify lee ese JSON y lo filtra por zona.

Requisitos:  pip install curl_cffi
"""

import re
import json
import datetime
import unicodedata
from curl_cffi import requests

SMN_INDEX = "https://ssl.smn.gob.ar/CAP/AR.php"
IMPERSONATE = "chrome"          # imita el TLS/JA3 de Chrome
TIMEOUT = 30
OUT = "docs/alerts.json"


def strip_accents(s):
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))


def tag(xml, name):
    m = re.search(r"<(?:cap:)?%s>([\s\S]*?)</(?:cap:)?%s>" % (name, name), xml)
    return m.group(1).strip() if m else ""


def all_tags(xml, name):
    return [x.strip() for x in re.findall(r"<(?:cap:)?%s>([\s\S]*?)</(?:cap:)?%s>" % (name, name), xml)]


def get(url):
    r = requests.get(url, impersonate=IMPERSONATE, timeout=TIMEOUT)
    r.raise_for_status()
    return r.text


def main():
    idx = get(SMN_INDEX)
    urls = []
    for m in re.finditer(r"https://[^\s\"'<>]+?\.xml", idx):
        u = m.group(0)
        if "smn.gob.ar" in u and u not in urls:
            urls.append(u)

    alerts = []
    for u in urls:
        try:
            cap = get(u)
        except Exception as e:
            print("skip", u, e)
            continue
        sev = tag(cap, "severity")
        color = {"Extreme": "ROJA", "Severe": "NARANJA", "Moderate": "AMARILLA"}.get(sev, "")
        alerts.append({
            "id": tag(cap, "identifier") or u,
            "severity": sev,
            "color": color,
            "event": tag(cap, "event"),
            "areas": all_tags(cap, "areaDesc"),
            "expires": tag(cap, "expires"),
        })

    import os
    os.makedirs("docs", exist_ok=True)
    out = {
        "generated": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "count": len(alerts),
        "alerts": alerts,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    print(f"OK: {len(alerts)} alertas escritas en {OUT}")


if __name__ == "__main__":
    main()
