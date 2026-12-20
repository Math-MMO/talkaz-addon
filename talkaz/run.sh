#!/bin/bash
# Talkaz add-on entry point. Reads /data/options.json, never prints a secret.
# Test hooks: OPTIONS_FILE, DATA_DIR, MIGRATION_DIR, APP_DIR and CADDYFILE replace /data/options.json, /data, /app and the Caddyfile (test/run-sh.test.mjs).
set -euo pipefail
OPT="${OPTIONS_FILE:-/data/options.json}"
DATA="${DATA_DIR:-/data}"
get() { jq -r --arg k "$1" '.[$k] // ""' "$OPT"; }

export HOME="$DATA"
umask 077
# Sidebar (1.2.4): the mark is written before any other file. A new /data (no devices.json, no .habitat-voice) is a new installation:
# "pending", and server.mjs turns ingress_panel on once. A house that already started gets "done": a panel the owner removed stays removed.
PANEL_MARK="$DATA/ingress-panel.mark"
if [ ! -e "$PANEL_MARK" ]; then
  if [ -e "$DATA/devices.json" ] || [ -e "$DATA/.habitat-voice" ]; then echo done > "$PANEL_MARK"; else echo pending > "$PANEL_MARK"; fi
fi
export INGRESS_PANEL_MARK="$PANEL_MARK"
# One-time data migration (1.3.2, slug habitat-voice -> talkaz). The owner copies the old /data/.habitat-voice to MIGRATION_DIR
# (/share/talkaz-migration/.habitat-voice). The copy runs only when the source has home.json and the new /data has none. Existing data is never touched.
# It runs after the mark above (a new /data stays "pending") and before any mkdir. Nothing from the data is printed.
MIGRATION_SRC="${MIGRATION_DIR:-/share/talkaz-migration}/.habitat-voice"
if [ -f "$MIGRATION_SRC/home.json" ] && [ ! -e "$DATA/.habitat-voice/home.json" ]; then
  MIGRATION_TMP="$DATA/.habitat-voice.migrating"
  rm -rf "$MIGRATION_TMP"
  if ! { cp -a "$MIGRATION_SRC" "$MIGRATION_TMP" && { [ ! -e "$DATA/.habitat-voice" ] || rmdir "$DATA/.habitat-voice"; } && mv "$MIGRATION_TMP" "$DATA/.habitat-voice"; }; then
    rm -rf "$MIGRATION_TMP"
    echo "Échec de la reprise des données de l'ancien module (habitat-voice). Rien n'a été modifié." >&2
    exit 1
  fi
  echo "Données reprises de l'ancien module (habitat-voice)."
fi
mkdir -p "$DATA/.habitat-voice" "$DATA/tls" "$DATA/caddy"

# Home Assistant: the long-lived token (ha_token) wins when it is filled (existing house). Else the Supervisor proxy is used
# with SUPERVISOR_TOKEN, which the Supervisor puts in the environment (homeassistant_api: true).
export MODE="$(get mode)" HA_URL="$(get ha_url)" HA_TOKEN="$(get ha_token)"
# Shared key: legacy (1.0). legacy_app_key first, then the old option name app_key (house installed before 1.0). Empty is valid.
APP_KEY="$(get legacy_app_key)"; [ -n "$APP_KEY" ] || APP_KEY="$(get app_key)"; export APP_KEY
export LOXONE_URL="$(get loxone_url)" LOXONE_USER="$(get loxone_user)" LOXONE_PASSWORD="$(get loxone_password)" LOXONE_VISU_PASSWORD="$(get loxone_visu_password)" LOXONE_PUBLIC_KEY_SHA256="$(get loxone_public_key_sha256)"
export NOTIFY_SERVICE="$(get notify_service)" NOTIFY_SERVICES="$(get notify_services)" APK_CERT_SHA256="$(get apk_cert_sha256)" APK_URL="$(get apk_url)"
# AI: off while no key is given (all three values are needed).
export AI_BASE_URL="$(get ai_base_url)" AI_MODEL="$(get ai_model)" AI_API_KEY="$(get ai_api_key)" AI_REASONING_EFFORT="$(get ai_reasoning_effort)"
export HOME_NAME="$(get home_name)" HOST_ADDRESSES="$(get host_addresses)"
# Phones come in on 8443 (Caddy). The installer page comes in on 8099, only from the ingress gateway (see ha-addon/config.yaml).
export ADMIN_STDIN=1 HOST=127.0.0.1 PORT=8787 PUBLIC_PORT=8443 INGRESS_PORT=8099 DEVICE_FILE="$DATA/devices.json" HOME_FILE="$DATA/.habitat-voice/home.json" TLS_DIR="$DATA/tls"

if [ -n "$APP_KEY" ] && [ "${#APP_KEY}" -lt 32 ]; then echo "La clé partagée (legacy_app_key) est trop courte (32 caractères minimum). Vide-la ou allonge-la." >&2; exit 1; fi
if [ -z "$HA_TOKEN" ] && [ -z "${SUPERVISOR_TOKEN:-}" ]; then echo "Pas d'accès à Home Assistant : ni ha_token, ni jeton du Supervisor." >&2; exit 1; fi

# devices.json: the options carry it. Empty is valid: a new house starts with no device, the synchronisation with Home Assistant fills the list.
get devices_json > "$DATA/devices.json"
if grep -q '[^[:space:]]' "$DATA/devices.json"; then HAS_DEVICES=1; else HAS_DEVICES=0; echo '{"version":2,"devices":[]}' > "$DATA/devices.json"; fi   # jq writes a lone newline for an empty option

# Where the names come from (lot C1). device_source empty: a house that already has a devices.json keeps it (devices_json), a new house reads
# the entities exposed to Assist (exposed). The Assist fallback (lot C3) is on unless the option is false (jq: false // "" is "", so test it apart).
DEVICE_SOURCE="$(get device_source)"
if [ -z "$DEVICE_SOURCE" ]; then if [ "$HAS_DEVICES" = 1 ]; then DEVICE_SOURCE=devices_json; else DEVICE_SOURCE=exposed; fi; fi
export DEVICE_SOURCE
export HA_ASSIST_FALLBACK="$(jq -r 'if .ha_assist_fallback == false then "false" else "true" end' "$OPT")"

# Certificate: options tls_cert / tls_key if both are filled, else one made for this house at the first start.
get tls_cert > "$DATA/tls/option-cert.pem"
get tls_key > "$DATA/tls/option-key.pem"
cd "${APP_DIR:-/app}"
TLS_OUT="$(node scripts/tls-init.mjs)"
while IFS='=' read -r k v; do case "$k" in TLS_CERT_FILE|TLS_KEY_FILE|TLS_SOURCE) export "$k=$v" ;; esac; done <<<"$TLS_OUT"
[ -n "${TLS_CERT_FILE:-}" ] && [ -n "${TLS_KEY_FILE:-}" ] || { echo "Certificat introuvable." >&2; exit 1; }

node server.mjs <&0 &   # stdin kept: the Supervisor sends owner commands there (stdin: true)
NODE_PID=$!
caddy run --config "${CADDYFILE:-/etc/caddy/Caddyfile}" &
CADDY_PID=$!
trap 'kill $NODE_PID $CADDY_PID 2>/dev/null || true' TERM INT
# If one process stops, stop the other and let the Supervisor restart the add-on.
while kill -0 $NODE_PID 2>/dev/null && kill -0 $CADDY_PID 2>/dev/null; do sleep 2; done
kill $NODE_PID $CADDY_PID 2>/dev/null || true
exit 1
