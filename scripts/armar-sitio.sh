#!/usr/bin/env bash
# Arma el sitio de la Billetera para Cloudflare Pages en la carpeta _sitio/.
# Cloudflare: Build command = bash scripts/armar-sitio.sh  ·  Build output = _sitio
#
# Qué hace:
#  - Copia la app (iPhone y Mac), el candado, el service worker, los manifiestos y los íconos.
#  - Cloudflare Pages sirve "mac.html" como "/mac" (y "index.html" como "/"): si no, redirige,
#    y Safari no abre desde la copia guardada una página redirigida. Por eso en la copia
#    para Cloudflare se usan las direcciones sin ".html".
#  - Agrega _headers (no indexar, no guardar en caché del navegador) y robots.txt.
set -euo pipefail
cd "$(dirname "$0")/.."

SAL=_sitio
rm -rf "$SAL"
mkdir -p "$SAL"

cp index.html mac.html candado.js sw.js manifest.json manifest-mac.json icon-180.png icon-512.png "$SAL/"

# Direcciones sin .html (solo en la copia para Cloudflare; el repo sigue igual).
sed -i \
  -e "s|'index.html', ||" \
  -e "s|'mac.html'|'mac'|" \
  "$SAL/sw.js"
sed -i -e 's|"./mac.html"|"./mac"|' "$SAL/manifest-mac.json"

# Controles: que no quede nada viejo.
if grep -q "mac\.html\|'index\.html'" "$SAL/sw.js" "$SAL/manifest-mac.json"; then
  echo "ERROR: quedaron direcciones con .html en sw.js o manifest-mac.json" >&2
  exit 1
fi

cat > "$SAL/_headers" <<'H'
/*
  X-Robots-Tag: noindex, nofollow, noarchive
  Cache-Control: no-cache
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
H

printf 'User-agent: *\nDisallow: /\n' > "$SAL/robots.txt"

echo "Sitio armado en $SAL/:"
ls -la "$SAL"
