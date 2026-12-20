# Talkaz

## 1.3.3
- Application 1.3.1 : l'écran n'affiche plus « [unk] ». Quand un mot est inconnu, il dit « Je ne connais pas ce mot. », comme la voix.
- Correction : la réponse « Commande non reconnue » donne maintenant des exemples tirés de votre maison, et non plus « Allume le salon ». Aucun appareil sensible n'est cité.
- Mot inconnu du téléphone : réponse « Je ne connais pas ce mot. Essayez … » au lieu de « [unk] » lu à voix haute.

## 1.3.2
- Le nom Talkaz partout : journaux, page d'installation, application web, documentation. Le module prend l'identifiant `talkaz`.
- Reprise unique des données de l'ancien module (`/share/talkaz-migration/.habitat-voice`), si le nouveau module n'a pas encore de données. Le module lit `/share` en lecture seule, le temps de la migration.

## 1.3.1
- Correction : sur une installation neuve, deux appareils de même nom dans la même pièce (par exemple un thermostat et un ventilateur « Living room » dans « Salon ») faisaient échouer toute la liste d'appareils. La liste se charge maintenant normalement. Si deux noms sont identiques, le second reçoit le nom de son entité entre parenthèses.

## 1.3.0
- Application 1.3.0 : bouton micro au centre de l'écran, ondes qui suivent la voix pendant l'écoute, bouton « Revenir à Home Assistant » au premier lancement.
Nouveau
- Historique des phrases : la page Talkaz de Home Assistant montre les 20 dernières phrases. Chaque ligne donne l'heure, la phrase, l'appareil, l'action, qui a répondu (Talkaz, secours Assist, refus, question « Lequel ? ») et le téléphone. Seuls les administrateurs la voient. Les phrases restent en mémoire : un redémarrage les efface, rien n'est écrit sur le disque.
- La réponse dit la famille de l'appareil quand son nom ne la dit pas. Exemple : « Chauffage Salon allumé » au lieu de « Salon allumé ».
- « Vu pour la dernière fois » se met à jour à chaque requête du téléphone, plus seulement une fois par heure.
- Phrases de groupe : « éteins toutes les lumières », « allume les lumières du salon », « ferme tous les volets », « ouvre les volets de la chambre ». Il faut « tous », « toutes » ou « les », et le mot lumière, lampe, éclairage, volet, store ou rideau. Talkaz commande seulement les lumières et les volets commandables et non sensibles (jamais prise, portail, garage, porte). La réponse est courte : « 4 lumières éteintes. » ou « 3 lumières sur 4 éteintes. Lampe bureau ne répond pas. ». Au plus 30 appareils par phrase. Une négation, une condition ou deux pièces sont refusées.
- Une phrase provisoire (transcription en cours) n'exécute jamais d'action.

Corrections de la commande vocale
- « Allume la lumière du salon » : une scène, un interrupteur virtuel ou un ventilateur dont le nom contient « lumière » ou « éclairage » reste commandable.
- « Allume la lumière du salon » ne commande plus le thermostat nommé « Salon ». Les mots « lumière » et « éclairage » ne désignent qu'une lumière ou une prise. Un thermostat ne répond à « allume » et « éteins » que si vous dites chauffage, thermostat, radiateur ou clim.
- Une lumière et un thermostat qui portent le même nom ne sont plus pris pour des doublons. Seuls deux appareils de même famille, dans la même pièce, restent des doublons.
- Talkaz ne crée plus d'alias génériques comme « Chauffage » ou « Lumière » à partir d'un nom comme « Chauffage salon ». Si vous avez plusieurs zones, « éteins le chauffage » ne vise plus une seule zone au hasard.
- Un « à » dans un nom ne casse plus la phrase de température (« mets le chauffage de la salle à manger à 20 »).
- Les verbes des volets « monte », « baisse », « descends » et « remonte » sont compris.
- Les noms qui contiennent « avant », « après », « et » ou « si » sont de nouveau accessibles (« active la scène avant film »).
- Deux capteurs de température dans la même pièce : Talkaz demande « Lequel ? » au lieu de ne rien répondre.
- Les interrupteurs d'applications (Frigate par exemple) et les entités de configuration ne sont plus commandés à la voix sans votre accord. Vous les autorisez dans la page Talkaz, section « Scripts et boutons ».
- Une prise avec « sécurité enfant » n'est plus écartée comme appareil de sécurité.
- Les alias parasites disparaissent : adresses IP, « Unknown manufacturer » et noms techniques ne deviennent plus des mots de commande.

Autres corrections
- Le secours Assist reste coupé tant qu'une serrure ou un autre appareil sensible est exposé, même juste après un redémarrage de Home Assistant.
- Les téléphones restent connectés : le renouvellement de la session fonctionne aussi après un rechargement du fichier de sessions.
- Les noms contenant « led », « tube », « télé » ou « tv » ne reçoivent plus un mauvais libellé de famille.

## 1.2.5
- Application 1.2.0 : widget « bouton micro » pour l'écran d'accueil. Une touche, et Talkaz écoute.

## 1.2.4
- Talkaz s'ajoute à la barre latérale de Home Assistant au premier démarrage d'une nouvelle installation. Il le fait une seule fois.
- Si vous retirez Talkaz de la barre latérale, il ne s'y remet pas.
- Installation faite avec la version 1.2.3 ou plus ancienne : Talkaz ne s'ajoute pas seul. Ouvrez Paramètres > Applications > Talkaz, puis activez « Afficher dans la barre latérale ».

## 1.2.3
- Une maison sans jeton Home Assistant personnel démarre avec l'accès donné par Home Assistant lui-même.

## 1.2.2
- Correction : une session créée pendant l'écriture du fichier des sessions pouvait être supprimée à tort (le téléphone recevait alors « Clé d'accès requise »).

## 1.2.1
- Application 1.1.1 : elle cherche une mise à jour à chaque ouverture, et affiche sa version en bas des Réglages.

## 1.2.0
- Activer l'empreinte d'un téléphone est plus simple : la demande reste valable 24 heures, et le téléphone peut la renouveler depuis ses réglages.
- Les administrateurs sont prévenus de chaque demande : dans Home Assistant, et sur leur téléphone (option « notify_services »).
- Avant d'approuver, Talkaz demande de vérifier que le code est le même sur les deux téléphones.

## 1.1.1
- Application 1.0.3 : après un changement d'accès, chaque écran de l'application relit l'accès en cours (les écrans d'administration ne disparaissent plus).

## 1.1.0
- Un proche télécharge l'application depuis Home Assistant, avec un compte simple (non administrateur). Il faut Home Assistant Core et Supervisor 2026.11.0 ou plus récent.
- La page Talkaz s'ouvre à tous les utilisateurs de Home Assistant (`panel_admin: false`). Un non-administrateur voit seulement « Télécharger l'application » et « Ouvrir dans Talkaz ».
- « Ouvrir dans Talkaz » : le proche rejoint la maison depuis son téléphone, sans QR et sans validation. Rôle membre, lien de 10 minutes, un seul usage.
- Limites : 3 téléphones par utilisateur Home Assistant, 10 invitations par heure pour la maison.
- La liste Appareils indique « via Home Assistant : nom ».
- La page d'installation reste réservée au groupe `system-admin`, contrôlé par le module. Sans l'en-tête de groupe, personne n'est administrateur.

## 1.0.2
- Application 1.0.2 : identique pour toutes les maisons, sans adresse ni certificat intégrés.
- Premier lancement : « Scanner le QR » ou « Coller l'invitation » seulement.

## 1.0.1
- Bouton « Ouvrir dans Talkaz » : la mise en service se fait depuis un seul téléphone.
- Bouton « Copier le lien », en secours.
- Application 1.0.1 proposée aux téléphones.

## 1.0.0
- Mise en service par QR depuis cette page, sans clé à taper.
- Un accès par téléphone, administrateurs et membres, approbation des empreintes depuis le téléphone.
- Noms des appareils lus dans Home Assistant (exposés à Assist), toutes les familles d'appareils.
- Filet de secours par l'assistant local de Home Assistant.
- Téléchargement et mise à jour de l'application depuis cette page.
- Historique de l'alarme.
