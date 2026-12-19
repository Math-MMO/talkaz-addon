#!/bin/bash
# Écrit talkaz/apk.sha256 et talkaz/apk.json pour l'APK release à publier. À lancer sur le Mac du propriétaire, avant de créer la Release.
# Ce script ne signe rien et ne lit aucune clé. Il refuse l'APK si :
#   - le certificat de signature diffère de apk_cert_sha256 (talkaz/config.yaml) ;
#   - le versionCode est inférieur à celui déjà épinglé (talkaz/apk.json) : jamais de retour en arrière ;
#   - le fichier contient une adresse IP privée ou un certificat .pem embarqué non prévu.
# La version de l'APK est indépendante de celle du module : le script lit versionName et versionCode dans l'APK.
# L'asset de la Release s'appelle toujours talkaz.apk, dans la Release v<version du module>.
# Usage : scripts/pin-apk.sh /chemin/vers/app-release.apk
set -euo pipefail
cd "$(dirname "$0")/.."
APK="${1:?Usage : scripts/pin-apk.sh /chemin/vers/app-release.apk}"
[ -f "$APK" ] || { echo "APK introuvable : $APK" >&2; exit 1; }

ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT=$(ls -d "$ANDROID_HOME"/build-tools/*/ 2>/dev/null | sort -V | tail -1); BT=${BT%/}
[ -x "$BT/apksigner" ] && [ -x "$BT/aapt2" ] || { echo "apksigner ou aapt2 introuvable dans $ANDROID_HOME/build-tools" >&2; exit 1; }

VERSION=$(sed -n 's/^version: *"\([^"]*\)".*/\1/p' talkaz/config.yaml)   # version du module
CERT=$(sed -n 's/^  apk_cert_sha256: "\([0-9a-f]\{64\}\)".*/\1/p' talkaz/config.yaml)
[ -n "$VERSION" ] && [ -n "$CERT" ] || { echo "version ou apk_cert_sha256 introuvable dans talkaz/config.yaml" >&2; exit 1; }

OUT=$("$BT/apksigner" verify --print-certs "$APK" 2>&1) || { echo "apksigner refuse l'APK : $OUT" >&2; exit 1; }
CERTS=$(sed -n 's/.*certificate SHA-256 digest: //p' <<<"$OUT" | tr 'A-F' 'a-f' | sort -u)
[ "$CERTS" = "$CERT" ] || { echo "Certificat de l'APK ($CERTS) différent de apk_cert_sha256 ($CERT)." >&2; exit 1; }

BADGING=$("$BT/aapt2" dump badging "$APK" | sed -n 1p)
CODE=$(sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p" <<<"$BADGING"); NAME=$(sed -n "s/.*versionName='\([^']*\)'.*/\1/p" <<<"$BADGING")
[[ "$CODE" =~ ^[0-9]+$ ]] && [ -n "$NAME" ] || { echo "versionCode ou versionName illisible dans l'APK." >&2; exit 1; }
if [ -f talkaz/apk.json ]; then
  OLD=$(jq -r '.versionCode // 0' talkaz/apk.json)
  [ "$CODE" -ge "$OLD" ] || { echo "versionCode $CODE inférieur à celui déjà épinglé ($OLD) : refusé." >&2; exit 1; }
fi

# Contenu : aucune adresse privée dans les ressources ou le code de l'APK.
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
unzip -q "$APK" -d "$TMP"
if grep -rIaE '(^|[^0-9.])(192\.168\.[0-9]+\.[0-9]+|10\.[0-9]+\.[0-9]+\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+\.[0-9]+)' "$TMP" >/dev/null 2>&1 \
   || strings -a -n 6 "$TMP"/resources.arsc "$TMP"/classes*.dex 2>/dev/null | grep -Eq '(^|[^0-9.])(192\.168\.[0-9]+\.[0-9]+|10\.[0-9]+\.[0-9]+\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+\.[0-9]+)'; then
  echo "L'APK contient une adresse IP privée. Reconstruis-le avec un hôte neutre avant de le publier." >&2
  exit 1
fi

# Contenu : aucun certificat ou clé PEM embarqué (autorité locale d'une maison, par exemple).
if grep -rIaslE 'BEGIN (CERTIFICATE|[A-Z ]*PRIVATE KEY)' "$TMP" >/dev/null 2>&1 || find "$TMP" \( -name '*.pem' -o -name '*.crt' -o -name '*.jks' -o -name '*.p12' \) | grep -q .; then
  echo "L'APK embarque un certificat ou une clé PEM. Reconstruis-le sans, avant de le publier." >&2
  exit 1
fi

SHA=$(shasum -a 256 "$APK" | cut -d' ' -f1)
printf '%s  talkaz.apk\n' "$SHA" > talkaz/apk.sha256
jq -n --arg name "$NAME" --argjson code "$CODE" --arg sha "$SHA" '{versionName:$name, versionCode:$code, sha256:$sha}' > talkaz/apk.json
echo "APK $NAME (code $CODE), certificat vérifié. talkaz/apk.sha256 et talkaz/apk.json écrits."
echo "Asset à publier : talkaz.apk (copie le fichier sous ce nom), dans la Release v$VERSION."
