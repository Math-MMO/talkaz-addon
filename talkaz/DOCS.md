# Talkaz : module pour Home Assistant

Talkaz est un assistant vocal local pour la maison. Ce module fait tourner le serveur de Talkaz dans Home Assistant OS (Raspberry Pi 4 ou PC, aarch64 ou amd64).
Il contient Node 22 (serveur) et Caddy (HTTPS, et redirection de HTTP vers HTTPS).
Il n'ouvre aucun port sur Internet. Le port 8443 reste sur le réseau local.

Licence : Business Source License 1.1. L'usage de production est permis pour ta propre maison. Pour installer Talkaz chez des tiers, il faut une licence commerciale TOLTEK. Voir `LICENSE` et le `README.md` du dépôt.

## Installer le module

Avant de commencer :
- Home Assistant OS tourne sur le réseau de la maison.
- Tu as un compte **administrateur** de Home Assistant.
- Ton téléphone Android est sur le même Wi-Fi.

Étapes :
1. Dans Home Assistant : **Paramètres > Applications > Boutique des applications** > menu ⋮ > **Dépôts**. Ajoute `https://github.com/Math-MMO/talkaz-addon`.
2. Ouvre **Talkaz** dans la boutique, puis clique **Installer**.
3. Ouvre l'onglet **Configuration**. Remplis seulement ce dont tu as besoin :
   - `home_name` : le nom de la maison. Il s'affiche dans l'application.
   - `host_addresses` : seulement si la page Talkaz dit « Adresse inconnue ». Mets l'adresse IP fixe de la maison.
   - `loxone_url`, `loxone_user`, `loxone_password` : seulement si la maison a un Miniserver Loxone.
   - Laisse vides `ha_token`, `tls_cert`, `tls_key` et `legacy_app_key`.
   - Laisse vides les options `ai_*` : l'assistant IA reste désactivé.
4. Clique **Enregistrer**. Ouvre l'onglet **Informations** et clique **Démarrer**. Active **Démarrer au démarrage**. Au premier démarrage, Talkaz s'ajoute seul à la barre latérale. S'il n'y est pas, active **Afficher dans la barre latérale**.
5. Lis l'onglet **Journal**. Le premier démarrage écrit « Certificat de la maison créé ».
6. Expose à Assist les appareils que la maison commande à la voix : **Paramètres > Assistants vocaux > Exposer**. Talkaz ne voit que ceux-là. Les serrures, l'alarme, les portails, les portes de garage et les caméras ne se commandent jamais à la voix, même exposés.

## Mettre en service le premier téléphone

Le premier téléphone devient **administrateur** de la maison. C'est en général celui du propriétaire.

Sur ce téléphone, dans l'application Home Assistant (Companion) :
1. Ouvre **Talkaz** dans la barre latérale.
2. Touche **Télécharger l'application**. Ouvre le fichier et accepte l'installation.
3. Reviens sur la page Talkaz. Touche **Ouvrir dans Talkaz**. Talkaz s'ouvre et affiche la maison. Confirme.
4. Si rien ne s'ouvre : touche **Copier le lien**, ouvre Talkaz, puis choisis **Coller l'invitation**.
5. Dans Talkaz, touche **Activer l'empreinte**. L'empreinte sert à désarmer l'alarme.
6. Dis une phrase à voix haute pour vérifier (« allume le salon »).

Le lien vaut 30 minutes et ne sert qu'une fois. Il donne accès à la maison : ne l'envoie à personne.

**Avec un deuxième appareil** (la tablette de l'installateur, par exemple) : ouvre la page Talkaz dans Home Assistant sur cet appareil. Sur le téléphone, installe Talkaz, choisis **Scanner le QR** et scanne le **QR de mise en service** affiché. Le QR vaut 30 minutes et ne sert qu'une fois.

## Ajouter la famille

Chaque proche a son propre compte Home Assistant, **sans** droits d'administrateur. Il fait tout depuis son téléphone, sans QR.

1. Un administrateur crée le compte du proche : **Paramètres > Personnes > Ajouter une personne**, avec connexion autorisée.
2. Le proche se connecte à Home Assistant sur son téléphone et ouvre **Talkaz** dans la barre latérale.
3. Il touche **Télécharger l'application** et l'installe.
4. Il revient sur la page Talkaz et touche **Ouvrir dans Talkaz**. Il devient **membre** de la maison.
5. Pour désarmer l'alarme à la voix, il touche **Activer l'empreinte** dans Talkaz. Un code à 6 chiffres s'affiche.
6. Les administrateurs reçoivent une notification. Sur un téléphone administrateur : ouvre Talkaz, ouvre la demande, vérifie que le code est le même sur les deux téléphones, puis touche **Oui, identique**.

Limites : 3 téléphones par compte Home Assistant. Un membre pilote la maison, mais ne gère pas les appareils.

Pour les notifications sur le téléphone des administrateurs, remplis l'option `notify_services` (par exemple `notify.mobile_app_telephone_de_paul`). Sans elle, la demande s'affiche seulement dans les notifications de Home Assistant.

**Pour inviter un téléphone sans compte Home Assistant** : dans Talkaz, **Réglages > Inviter un téléphone**. Choisis le rôle, donne un nom, confirme avec ton empreinte. Le nouveau téléphone scanne le QR affiché (10 minutes, un seul scan).

## Si tous les téléphones sont perdus

Ouvre la page Talkaz dans Home Assistant. Retire les appareils perdus. Si aucun administrateur ne reste, le QR de mise en service revient tout seul. Sinon clique **Nouvelle mise en service**.

## Dépannage

| Constat | Cause probable | Action |
| --- | --- | --- |
| Le module s'arrête, journal « Pas d'accès à Home Assistant » | L'accès à l'API de Home Assistant manque | Mets le module à jour (version 1.0.0 ou plus). |
| Journal « Options tls_cert / tls_key invalides » | Un seul des deux est rempli, ou ils ne vont pas ensemble | Vide les deux options. |
| Page : « Adresse inconnue » | Le Supervisor n'a pas donné l'adresse du réseau | Remplis `host_addresses`. |
| Page : « Certificat du module introuvable » | Le module vient de démarrer | Attends 10 secondes, recharge la page. |
| Le QR est refusé (« jeton invalide ») | QR déjà scanné, ou plus de 30 minutes | Clique **Nouvelle mise en service**, ou recrée une invitation. |
| L'application ne joint pas la maison | Le téléphone n'est pas sur le Wi-Fi de la maison, ou l'adresse a changé | Vérifie le Wi-Fi. Réserve une adresse fixe à la maison (DHCP de la box). |
| « Trop de sessions actives » | 20 téléphones sont déjà enregistrés | Retire les anciens dans **Appareils**. |
| Les routes `/api/app` ou `/api/model` répondent 404 | Un fichier de l'image est absent ou a une mauvaise somme | Le journal le dit. Mets le module à jour ou réinstalle-le. |

## Réseau et sécurité

- Port 8443/tcp : les téléphones (HTTPS, réseau local seulement). HTTP est redirigé vers HTTPS.
- Port 8099 : la page d'installation (ingress). Le serveur répond seulement à la passerelle ingress du Supervisor. Le port n'est pas publié.
- Pas de `host_network`, donc pas d'annonce mDNS. Le QR porte les adresses IPv4 de la maison.
- `homeassistant_api: true` : le module parle à Home Assistant par le Supervisor, avec un accès **administrateur** de Home Assistant. `hassio_api: true` (rôle par défaut) : lecture de l'adresse du réseau.
- Certificat : celui de `tls_cert` / `tls_key` s'ils sont remplis, sinon un certificat fait pour la maison dans `/data/tls/auto/`. L'application épingle l'empreinte de sa clé publique, donnée par le QR. **Ne supprime pas ce certificat** : tous les téléphones devraient rescanner un QR.
- Les sessions, comptes, clés et mesures vivent dans `/data/.habitat-voice/` (propre au module, sauvegardé avec lui).

## Appareils : exposer et nommer dans Home Assistant

Talkaz reconnaît les appareils que **Home Assistant expose à Assist**. Tu n'écris aucun fichier.

Pour ajouter un appareil :
1. Ajoute l'appareil dans Home Assistant comme d'habitude.
2. Ouvre **Paramètres > Assistants vocaux > onglet Exposer**.
3. Clique **Exposer des entités**, coche l'appareil, valide.
4. Donne-lui un **nom que le client dit vraiment** (« Lampe du salon », pas « Hue color 3 »).
5. Ajoute des **alias** si besoin : **Paramètres > Voix > Alias** de l'entité (« séjour », « la lumière du fond »).
6. Mets l'appareil dans une **pièce** : Talkaz s'en sert pour distinguer deux lampes de même nom.
7. Attends quelques secondes, puis dis la phrase. Le modèle vocal du téléphone se met à jour au prochain démarrage de l'application.

Talkaz ajoute tout seul la marque de l'appareil (« allume le Dyson », si un seul appareil de cette marque est exposé), la pièce et le nom donné par Home Assistant.

Ce qui se commande : lumières, prises, interrupteurs virtuels, ventilateurs, humidificateurs, volets (ouvrir, fermer, arrêter), chauffage (« mets le salon à 21 »), lecteurs (lecture, pause, volume), aspirateurs, scènes, scripts, boutons. Les capteurs se lisent.

Ce qui ne se commande **jamais** à la voix : serrures, alarme de Home Assistant, vannes, chauffe-eau, caméras, sirènes, portes de garage, portails, portes. Même exposés, Talkaz les ignore.

### Scripts et boutons

Un script ou un bouton peut tout faire, même ouvrir une serrure. Talkaz ne le lance donc pas à la voix tout seul.
1. Expose le script ou le bouton à Assist.
2. Ouvre la page Talkaz, section « Scripts et boutons ».
3. Clique « Autoriser à la voix » sur chaque script ou bouton voulu. Le choix reste après un redémarrage.
4. Tant qu'un script ou un bouton exposé n'est pas autorisé, le secours de Home Assistant reste coupé.

### Le secours de Home Assistant

Si Talkaz ne comprend pas une phrase, il la passe à l'assistant local de Home Assistant (1,5 seconde au plus). Option `ha_assist_fallback` (activée par défaut).
- Il se coupe tout seul tant qu'un appareil sensible est exposé à Assist, et si Home Assistant n'est plus lisible. La page Talkaz liste ces appareils.
- Pour le rallumer : **Paramètres > Assistants vocaux > Exposer**, puis décoche chaque appareil sensible de la liste.
- L'application affiche discrètement qui a répondu (Talkaz, Home Assistant ou l'IA).

## Options

| Option | Rôle |
| --- | --- |
| `mode` | `ha` (réel) ou `demo` |
| `home_name` | nom de la maison, montré dans l'application (40 caractères) |
| `host_addresses` | adresses IPv4 (ou noms) de la maison, séparées par des virgules, pour le QR. Facultatif |
| `ha_url`, `ha_token` | facultatifs. Vides : le module utilise le Supervisor. Remplis : jeton longue durée de Home Assistant, prioritaire |
| `legacy_app_key` | ancienne clé d'appairage partagée (32 caractères minimum). Vide par défaut. Réservé aux anciennes installations |
| `loxone_url`, `loxone_user`, `loxone_password` | observation Loxone (facultatif) |
| `loxone_visu_password` | mot de passe de visualisation du contrôle d'alarme, seulement si Loxone le demande |
| `loxone_public_key_sha256` | empreinte de la clé publique du Miniserver, facultative. Sans elle, la clé est mémorisée à la première connexion réussie |
| `notify_service` | service de notification Home Assistant (`notify.mobile_app_...`), facultatif : prévient à chaque nouvelle clé de téléphone |
| `apk_cert_sha256` | empreinte SHA-256 du certificat de signature de l'application. Déjà remplie. C'est une empreinte publique |
| `apk_url` | lien de téléchargement de l'application, affiché sur la page d'installation, facultatif |
| `tls_cert`, `tls_key` | facultatifs. Remplis tous les deux : ils passent avant le certificat automatique |
| `devices_json` | facultatif. Réglages avancés (droits, genre, alias, alarme Loxone). Vide : la liste vient de Home Assistant |
| `device_source` | `exposed` (appareils exposés à Assist, par défaut) ou `devices_json` (anciennes règles) |
| `ha_assist_fallback` | secours : une phrase non comprise va à l'assistant local de Home Assistant. Vrai par défaut |
| `ai_base_url`, `ai_model`, `ai_api_key`, `ai_reasoning_effort` | assistant IA. Désactivé tant que les trois premiers ne sont pas remplis. Tu utilises ta propre clé |

## Modèle vocal et application Android

Le module contient le modèle Vosk `vosk-model-small-fr-0.22` (42 Mo, licence Apache 2.0) et l'application Android signée par TOLTEK.
Les téléphones les téléchargent sur le Wi-Fi local. Le modèle et l'application sont vérifiés par leur somme SHA-256 à la construction de l'image, puis au démarrage du module.

- `GET /api/model/manifest`, `GET /api/model/zip`, `GET /api/model/grammar` : modèle vocal et grammaire. Reprise par `Range`.
- `GET /api/app/latest`, `GET /api/app/apk` : version de l'application et fichier.
- Ces routes exigent une session valide (401 sinon), avec des limites par session et par heure (429).
- L'application contrôle elle-même la somme SHA-256, le nom du paquet, la signature et la version avant toute mise à jour. Jamais de retour à une version plus ancienne.

## Licence

Business Source License 1.1 (`LICENSE`). Composants tiers : `THIRD_PARTY.md`.
