#!/bin/bash
# Copie depuis le dépôt privé les fichiers de la liste blanche ci-dessous, puis lance l'audit.
# Le dépôt privé reste la source du code. Ce script ne lit rien d'autre que ces fichiers.
# Usage : scripts/export-from-private.sh [chemin-du-dépôt-privé]
#   Le chemin peut aussi venir de HV_PRIVATE.
set -euo pipefail
cd "$(dirname "$0")/.."

# Le chemin du dépôt privé n'est écrit nulle part dans ce dépôt public : donne-le en argument ou dans HV_PRIVATE.
PRIVATE="${1:-${HV_PRIVATE:-}}"
[ -n "$PRIVATE" ] || { echo "Usage : scripts/export-from-private.sh <chemin du dépôt privé>   (ou HV_PRIVATE)" >&2; exit 1; }
[ -f "$PRIVATE/server.mjs" ] && [ -f "$PRIVATE/ha-addon/config.yaml" ] || { echo "Dépôt privé introuvable : $PRIVATE" >&2; exit 1; }
APP=talkaz/app

# --- Liste blanche (aucun dossier entier sans filtre) ---
# Fichiers nommés un par un.
FILES_APP=(
  server.mjs
  devices.example.json
  scripts/tls-init.mjs
  public/app.js public/index.html public/style.css public/sw.js
  public/manifest.webmanifest public/icon.svg public/icon-192.png public/icon-512.png
)
FILES_ADDON=( ha-addon/run.sh ha-addon/Caddyfile ha-addon/CHANGELOG.md )
# Dossier src/ : seulement ces extensions, sans tests ni sauvegardes.
SRC_EXT=( -name '*.mjs' -o -name 'version.js' -o -name '*.woff2' -o -name 'OFL-*.txt' )

# 1. Le module doit rester identique au privé : même schéma d'options.
schema() { sed -n '/^schema:/,$p' "$1"; }
if ! diff <(schema "$PRIVATE/ha-addon/config.yaml") <(schema talkaz/config.yaml) >/dev/null; then
  echo "Le bloc schema: de talkaz/config.yaml diffère du privé. Corrige-le à la main, puis relance." >&2
  diff <(schema "$PRIVATE/ha-addon/config.yaml") <(schema talkaz/config.yaml) >&2 || true
  exit 1
fi
# La version du privé doit égaler celle du module public.
priv_v=$(sed -n 's/^version: *"\{0,1\}\([^"]*\)"\{0,1\} *$/\1/p' "$PRIVATE/ha-addon/config.yaml" | head -1)
pub_v=$(sed -n 's/^version: *"\{0,1\}\([^"]*\)"\{0,1\} *$/\1/p' talkaz/config.yaml | head -1)
[ "$priv_v" = "$pub_v" ] || { echo "Version privée ($priv_v) différente de talkaz/config.yaml ($pub_v). Mets config.yaml à jour." >&2; exit 1; }

# 2. Copie. On vide seulement ce que le script écrit.
rm -rf "$APP" talkaz/run.sh talkaz/Caddyfile talkaz/CHANGELOG.md
mkdir -p "$APP"
for f in "${FILES_APP[@]}"; do
  mkdir -p "$APP/$(dirname "$f")"
  cp -p "$PRIVATE/$f" "$APP/$f"
done
( cd "$PRIVATE" && find src -type f \( "${SRC_EXT[@]}" \) ! -name '*.test.*' ! -name '*.bak' ! -name '*~' -print0 ) |
  while IFS= read -r -d '' f; do
    mkdir -p "$APP/$(dirname "$f")"
    cp -p "$PRIVATE/$f" "$APP/$f"
  done
cp -p "$PRIVATE/ha-addon/run.sh" talkaz/run.sh
cp -p "$PRIVATE/ha-addon/Caddyfile" talkaz/Caddyfile
cp -p "$PRIVATE/ha-addon/CHANGELOG.md" talkaz/CHANGELOG.md
chmod +x talkaz/run.sh

# package.json réduit : le privé a un script de test qui vise des fichiers non exportés.
node -e '
const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const out = {name: "talkaz", version: p.version, private: true, type: p.type, engines: p.engines, scripts: {start: "node server.mjs"}, license: "SEE LICENSE IN LICENSE"};
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
' "$PRIVATE/package.json" > "$APP/package.json"

# 3. Versions : package.json, src/version.js et config.yaml doivent dire la même chose.
v_js=$(sed -n "s/.*VERSION = '\([^']*\)'.*/\1/p" "$APP/src/version.js")
[ "$v_js" = "$pub_v" ] || { echo "src/version.js ($v_js) différent de config.yaml ($pub_v)." >&2; exit 1; }

echo "Export terminé : $(find "$APP" -type f | wc -l | tr -d ' ') fichiers dans $APP."
# 4. Audit. Un échec ici arrête le script avec le code 1.
exec scripts/audit.sh
