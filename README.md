# Talkaz : module Home Assistant

Talkaz est un assistant vocal local pour la maison. Tu parles à ton téléphone Android. Talkaz comprend la phrase sur le téléphone, puis commande tes appareils par Home Assistant. Rien ne sort de ton réseau local.

Ce dépôt contient le module (add-on) Home Assistant de Talkaz. Il fonctionne sur Home Assistant OS, en aarch64 (Raspberry Pi 4) et en amd64.

> Licence : Business Source License 1.1. Tu peux l'utiliser pour **ta propre maison**. Tu ne peux pas l'installer chez des tiers sans licence commerciale TOLTEK. Voir « Licence » plus bas.

## Installer le module

Pour un installateur ou pour toi-même.

Avant de commencer :
- Home Assistant OS tourne sur le réseau de la maison.
- Tu as un compte administrateur de Home Assistant.
- Le téléphone Android est sur le même Wi-Fi.

Étapes :
1. Dans Home Assistant, ouvre **Paramètres > Applications > Boutique des applications**.
2. Clique sur le menu ⋮ en haut à droite, puis **Dépôts**.
3. Ajoute cette adresse : `https://github.com/Math-MMO/talkaz-addon`. Clique **Ajouter**.
4. Recharge la page. Ouvre **Talkaz** dans la boutique, puis clique **Installer**.
5. Ouvre l'onglet **Configuration**. Les valeurs par défaut conviennent à une maison neuve. Change seulement :
   - `home_name` : le nom de la maison, affiché dans l'application ;
   - `host_addresses` : seulement si la page Talkaz dit « Adresse inconnue » (mets l'adresse IP fixe de la maison) ;
   - `loxone_url`, `loxone_user`, `loxone_password` : seulement si la maison a un Miniserver Loxone.
6. Clique **Enregistrer**. Ouvre l'onglet **Informations**, puis clique **Démarrer**.
7. Active **Démarrer au démarrage**. Talkaz s'ajoute seul à la barre latérale au premier démarrage.
   S'il n'y est pas (installation faite avant la version 1.2.4), active **Afficher dans la barre latérale**.
8. Clique **Talkaz** dans la barre latérale. La page montre l'état de la maison et un **QR de mise en service**.
9. Installe l'application sur le téléphone : touche **Télécharger l'application** sur cette page, puis ouvre le fichier.
10. Avec un seul téléphone : sur la page Talkaz, touche **Ouvrir dans Talkaz**. Talkaz s'ouvre et affiche la maison. Confirme.
    Avec deux téléphones : scanne le QR depuis l'application (**Ajouter une maison**).
11. Dans Talkaz, touche **Activer l'empreinte**. Elle sert à désarmer l'alarme.
12. Expose tes appareils à Assist (**Paramètres > Assistants vocaux > Exposer**). Dis « allume le salon » pour tester.
13. Pour la famille : crée un compte Home Assistant **non administrateur** pour chaque proche. Le proche ouvre Talkaz dans Home Assistant sur son téléphone, télécharge l'application, puis touche **Ouvrir dans Talkaz**. Il devient membre, sans QR.

Le guide complet, le dépannage et la liste des options sont dans [`talkaz/DOCS.md`](talkaz/DOCS.md). Home Assistant l'affiche dans l'onglet **Documentation** du module.

## Licence

Le code est sous **Business Source License 1.1** (fichier [`LICENSE`](LICENSE)). En clair :

| Tu peux | Tu ne peux pas, sans licence commerciale |
| --- | --- |
| Lire, copier et modifier le code | Installer, configurer ou maintenir Talkaz chez des tiers |
| Utiliser Talkaz en production pour **ta propre maison ou ton propre bâtiment** | Revendre ou redistribuer Talkaz comme produit ou service |
| Utiliser Talkaz sans limite pour des essais, des tests et le développement | Vendre un service d'intégration, d'installation ou de maintenance basé sur Talkaz |

Points à retenir :
- Le propriétaire des droits est TOLTEK.
- Le **19 décembre 2030**, le code passe sous licence **Apache 2.0** (c'est la « Change Date »). Chaque version peut aussi y passer plus tôt, quatre ans après sa première publication.
- Les noms « Talkaz », « TOLTEK » et le logo T ne sont pas concédés par la licence. Voir [`TRADEMARKS.md`](TRADEMARKS.md).
- Les composants tiers gardent leur propre licence. Voir [`THIRD_PARTY.md`](THIRD_PARTY.md).
- Ce résumé n'a pas de valeur juridique. Seul le texte de `LICENSE` fait foi.

## Contact commercial

Tu veux installer Talkaz chez tes clients, l'intégrer à une offre, ou obtenir un accord de marque ? Ouvre une discussion dans l'onglet **Discussions** de ce dépôt GitHub : https://github.com/Math-MMO/talkaz-addon/discussions.

Pour une faille de sécurité, n'utilise pas les discussions : suis [SECURITY.md](SECURITY.md).

## Sécurité

Pour signaler une faille, lis [`SECURITY.md`](SECURITY.md). N'ouvre pas de ticket public pour une faille.

## Ce que contient le dépôt

| Chemin | Rôle |
| --- | --- |
| `repository.yaml` | description du dépôt pour Home Assistant |
| `talkaz/` | le module : `config.yaml`, `Dockerfile`, `DOCS.md`, `CHANGELOG.md`, icônes |
| `talkaz/app/` | le code du serveur (copié depuis le dépôt de développement de TOLTEK) |
| `talkaz/apk.sha256`, `talkaz/apk.json` | somme SHA-256, versionName et versionCode de l'application Android publiée dans la Release |
| `scripts/audit.sh` | audit avant publication (secrets, adresses privées, données de maison) |
| `scripts/export-from-private.sh` | copie le code depuis le dépôt de développement, puis lance l'audit |
| `scripts/pin-apk.sh` | contrôle l'APK à publier et écrit `talkaz/apk.sha256` et `talkaz/apk.json` |
| `.github/workflows/build.yaml` | construit et publie l'image aarch64 et amd64 sur GHCR |

L'image est publiée sous `ghcr.io/math-mmo/talkaz-aarch64` et `ghcr.io/math-mmo/talkaz-amd64`.

## Pour les mainteneurs

Le code du serveur vient du dépôt privé de TOLTEK. Ne le modifie pas ici : modifie-le dans le dépôt privé, puis lance
`scripts/export-from-private.sh <chemin du dépôt privé>`. Le script copie une liste blanche de fichiers et lance l'audit.

Publier une version :
1. Exporte le code, puis lance `scripts/audit.sh`.
2. Construis l'APK release signé (la clé de signature reste sur le Mac, jamais dans ce dépôt).
3. Lance `scripts/pin-apk.sh <apk>`. Le script lit la version de l'APK (indépendante de celle du module), contrôle le certificat, refuse un `versionCode` plus ancien, puis écrit `talkaz/apk.sha256` et `talkaz/apk.json`.
4. Mets la version du module à jour dans `talkaz/config.yaml` si elle change. Commite et pousse.
5. Crée la Release `vX.Y.Z` (version du module) avec l'APK nommé `talkaz.apk` en pièce jointe. La publication lance le workflow, qui construit et publie l'image.
