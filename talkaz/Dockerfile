# Image du module Talkaz. Contexte de build : ce dossier (talkaz/).
# Le build télécharge deux choses et vérifie chacune par une somme SHA-256 :
#   - le modèle vocal Vosk, somme écrite ci-dessous ;
#   - l'APK signé de la Release GitHub du même dépôt, somme écrite dans apk.sha256.
# La clé de signature de l'APK n'est jamais ici : l'APK est déjà signé quand il arrive.
FROM ghcr.io/home-assistant/base:3.22

ARG BUILD_VERSION
ARG VOSK_MODEL_NAME=vosk-model-small-fr-0.22
ARG VOSK_MODEL_SHA256=cabf6180e177eb9b3a9a9d43a437bd5e549f3a7d09525e5d69a3fed787be12ad
ARG VOSK_MODEL_URL=https://alphacephei.com/vosk/models/vosk-model-small-fr-0.22.zip
ARG APK_REPO=Math-MMO/talkaz-addon
# Facultatif : remplace l'adresse de l'APK (pour un essai local, par exemple file:///chemin/talkaz-1.0.1.apk).
ARG APK_URL=

LABEL io.hass.type="addon" \
      io.hass.name="Talkaz" \
      io.hass.description="Assistant vocal local pour l'habitat" \
      io.hass.url="https://github.com/Math-MMO/talkaz-addon" \
      org.opencontainers.image.title="Talkaz" \
      org.opencontainers.image.description="Assistant vocal local pour Home Assistant" \
      org.opencontainers.image.source="https://github.com/Math-MMO/talkaz-addon" \
      org.opencontainers.image.vendor="TOLTEK" \
      org.opencontainers.image.licenses="BUSL-1.1"

# Node >= 22 and Caddy (TLS front end, HTTP -> HTTPS redirect) from Alpine packages.
RUN apk add --no-cache nodejs caddy jq bash curl \
 && node -e "if (Number(process.versions.node.split('.')[0]) < 22) { console.error('Node >= 22 requis, trouvé ' + process.version); process.exit(1); }"

WORKDIR /app
COPY app/ /app/
COPY LICENSE THIRD_PARTY.md /app/

# Vosk model, served to the phones. A wrong checksum stops the build.
RUN mkdir -p /app/model \
 && curl -fsSL --retry 3 --retry-delay 5 -o "/app/model/${VOSK_MODEL_NAME}.zip" "${VOSK_MODEL_URL}" \
 && echo "${VOSK_MODEL_SHA256}  /app/model/${VOSK_MODEL_NAME}.zip" | sha256sum -c -

# Signed release APK + talkaz-apk.json. The pinned checksum (apk.sha256) is the only trust anchor: a wrong file stops the build.
# The APK version is independent of the module version: versionName and versionCode come from apk.json (written by scripts/pin-apk.sh).
COPY apk.sha256 apk.json config.yaml /tmp/build/
RUN set -eu; \
    VERSION="${BUILD_VERSION#v}"; \
    echo "${VERSION}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "BUILD_VERSION invalide : '${BUILD_VERSION}'" >&2; exit 1; }; \
    CONF_VERSION="$(sed -n 's/^version: *"\([^"]*\)".*/\1/p' /tmp/build/config.yaml)"; \
    [ "${VERSION}" = "${CONF_VERSION}" ] || { echo "BUILD_VERSION ${VERSION} différente de config.yaml ${CONF_VERSION}" >&2; exit 1; }; \
    CERT="$(sed -n 's/^  apk_cert_sha256: "\([0-9a-f]\{64\}\)".*/\1/p' /tmp/build/config.yaml)"; \
    [ -n "${CERT}" ] || { echo "apk_cert_sha256 introuvable dans config.yaml" >&2; exit 1; }; \
    PIN="$(cut -d' ' -f1 /tmp/build/apk.sha256)"; \
    [ "$(jq -r '.sha256' /tmp/build/apk.json)" = "${PIN}" ] || { echo "apk.json et apk.sha256 ne disent pas la même somme" >&2; exit 1; }; \
    URL="${APK_URL:-https://github.com/${APK_REPO}/releases/download/v${VERSION}/talkaz.apk}"; \
    mkdir -p /app/apk /tmp/apk; \
    curl -fsSL --retry 3 --retry-delay 5 -o /tmp/apk/talkaz.apk "${URL}"; \
    ( cd /tmp/apk && sha256sum -c /tmp/build/apk.sha256 ); \
    mv /tmp/apk/talkaz.apk /app/apk/talkaz.apk; \
    jq --arg cert "${CERT}" --argjson size "$(wc -c < /app/apk/talkaz.apk)" \
       '{versionCode:.versionCode, versionName:.versionName, sha256:.sha256, size:$size, certSha256:$cert}' /tmp/build/apk.json > /app/apk/talkaz-apk.json; \
    rm -rf /tmp/apk /tmp/build

# The base image starts /init (s6-overlay), which hides the container environment from CMD unless this is set.
# Without it, run.sh cannot see SUPERVISOR_TOKEN (the Home Assistant access of a new house).
ENV S6_KEEP_ENV=1

COPY Caddyfile /etc/caddy/Caddyfile
COPY run.sh /run.sh
RUN chmod +x /run.sh
CMD ["/run.sh"]
