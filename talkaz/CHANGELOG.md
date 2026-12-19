# Talkaz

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
