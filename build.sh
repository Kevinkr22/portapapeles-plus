#!/usr/bin/env bash
# Empaqueta Portapapeles+ para Chrome/Edge y Firefox (Ubuntu / Linux / macOS).
# Uso:  bash build.sh
# Resultado en dist/:
#   chrome/  y  portapapeles-plus-chrome-<versión>.zip   (Chrome Web Store / Edge Add-ons)
#   firefox/ y  portapapeles-plus-firefox-<versión>.zip  (addons.mozilla.org)
set -euo pipefail
cd "$(dirname "$0")"

version=$(grep -m1 '"version"' manifest.json | sed -E 's/.*"version": *"([^"]+)".*/\1/')
common=(background.js content.js offscreen.js popup.html popup.css popup.js options.html options.css options.js icons lib)

make_zip() { # carpeta destino.zip
  local dir=$1 out=$2
  rm -f "$out"
  if command -v zip >/dev/null; then
    (cd "$dir" && zip -qr -X "$out" .)
  else
    (cd "$dir" && python3 -c 'import os,sys,zipfile
with zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:
    for r,_,fs in os.walk("."):
        for f in fs:
            p=os.path.join(r,f); z.write(p,os.path.relpath(p,"."))' "$out")
  fi
}

rm -rf dist
mkdir -p dist/chrome dist/firefox
abs=$(pwd)/dist

cp -r "${common[@]}" manifest.json offscreen.html dist/chrome/
make_zip dist/chrome "$abs/portapapeles-plus-chrome-$version.zip"

cp -r "${common[@]}" dist/firefox/
cp platform/firefox/manifest.json platform/firefox/background.html dist/firefox/
make_zip dist/firefox "$abs/portapapeles-plus-firefox-$version.zip"

ls -lh dist/*.zip
