# Composants tiers

Talkaz utilise les composants ci-dessous. Chacun garde sa licence. Ce fichier ne change pas leurs conditions.

La licence de Talkaz lui-même (Business Source License 1.1) est dans le fichier `LICENSE`.
Le code du serveur n'a aucune dépendance npm : il utilise seulement les modules intégrés de Node.js.

## Polices (dans le module)

Licence : SIL Open Font License 1.1. Les textes complets sont dans `talkaz/app/src/server/fonts/OFL-*.txt`.

| Police | Auteurs | Fichier de licence |
| --- | --- | --- |
| Jura | The Jura Project Authors (https://github.com/ossobuffo/jura) | `OFL-Jura.txt` |
| Work Sans | The Work Sans Project Authors (https://github.com/weiweihuanghuang/Work-Sans) | `OFL-WorkSans.txt` |
| Geist Mono | The Geist Project Authors (https://github.com/vercel/geist-font) | `OFL-GeistMono.txt` |

## Modèle vocal (téléchargé pendant la construction de l'image)

| Composant | Licence | Source |
| --- | --- | --- |
| `vosk-model-small-fr-0.22` | Apache License 2.0 (indiquée sur la liste officielle des modèles, vérifiée le 19/12/2026) | https://alphacephei.com/vosk/models |

Le modèle n'est pas dans ce dépôt. Le build le télécharge et refuse tout fichier dont la somme SHA-256 diffère de `cabf6180e177eb9b3a9a9d43a437bd5e549f3a7d09525e5d69a3fed787be12ad`.

## Application Android (publiée dans les Releases, pas dans ce dépôt)

| Composant | Version | Licence |
| --- | --- | --- |
| Vosk (`com.alphacephei:vosk-android`) | 0.3.75 | Apache License 2.0 |
| ZXing core (`com.google.zxing:core`) | 3.5.3 | Apache License 2.0 |
| JNA (arrive avec Vosk) | selon Vosk | Apache License 2.0 ou LGPL 2.1 (double licence) |

## Image du module

| Composant | Licence | Source |
| --- | --- | --- |
| Image de base Home Assistant (`ghcr.io/home-assistant/base`), avec s6-overlay, bashio et tempio | Apache License 2.0 et licences de leurs composants | https://github.com/home-assistant/docker-base |
| Alpine Linux et ses paquets | licence propre à chaque paquet (voir `apk info -a <paquet>` dans l'image) | https://alpinelinux.org |
| Caddy (`caddy`, paquet Alpine) | Apache License 2.0 | https://github.com/caddyserver/caddy |
| Node.js (`nodejs`, paquet Alpine) | MIT et licences des composants intégrés | https://nodejs.org |
| jq (`jq`, paquet Alpine) | MIT | https://github.com/jqlang/jq |
| GNU Bash (`bash`, paquet Alpine) | GPL 3.0 ou ultérieure. Non modifié, utilisé comme interpréteur. | https://www.gnu.org/software/bash/ |
| curl (`curl`, paquet Alpine) | licence curl (de type MIT) | https://curl.se |

Les paquets Alpine sont installés tels quels, sans modification. Leur code source est disponible auprès d'Alpine Linux.

## Marques

Les noms Home Assistant, Caddy, Node.js, Vosk, Loxone et les autres appartiennent à leurs propriétaires. Talkaz n'est ni approuvé ni soutenu par eux.
