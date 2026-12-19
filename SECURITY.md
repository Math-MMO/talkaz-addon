# Politique de sécurité

## Signaler une faille

N'ouvre pas de ticket public.

Utilise « Report a vulnerability » dans l'onglet **Security** de ce dépôt GitHub : https://github.com/Math-MMO/talkaz-addon/security/advisories/new. Seul TOLTEK voit ton signalement.

Donne la version de Talkaz, les étapes pour reproduire et l'effet.

## Versions suivies

Seule la dernière version publiée reçoit des correctifs de sécurité.

## Principes du produit

- Moindre privilège : Talkaz ne voit et ne commande que les appareils exposés à Assist, ou listés par le propriétaire.
- Les serrures, l'alarme de Home Assistant, les vannes, les chauffe-eau, les caméras, les sirènes, les portes de garage, les portails et les portes ne se commandent jamais à la voix.
- Aucune action sur une phrase partielle. Aucune réussite annoncée sans confirmation d'état.
- Le port 8443 reste sur le réseau local. Le module n'ouvre aucun accès depuis Internet.
- Un accès par téléphone, lié à une clé matérielle et approuvé depuis un téléphone administrateur.
- L'IA est désactivée par défaut. Si tu l'actives, elle reçoit la phrase et le catalogue (noms, alias), jamais un jeton.
- Le modèle vocal et l'application Android sont vérifiés par leur somme SHA-256 à la construction de l'image et au démarrage.
- L'image ne contient aucun secret. Les options sensibles (`ha_token`, `loxone_password`, `ai_api_key`, `tls_key`) sont des champs « mot de passe » de Home Assistant.
