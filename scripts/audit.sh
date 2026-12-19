#!/bin/bash
# Audit avant publication. Code de sortie 1 si une règle trouve une correspondance non autorisée.
# Chaque correspondance est affichée avec le fichier et la ligne.
# Les exceptions sont dans scripts/audit-exceptions.txt : une ligne = « fichier|motif ERE de la ligne ».
# Une exception vaut pour un seul fichier et pour les lignes qui contiennent ce motif. Jamais pour un dossier.
set -uo pipefail
cd "$(dirname "$0")/.."

EXC=scripts/audit-exceptions.txt
SELF=(scripts/audit.sh "$EXC")
fail=0
used=$(mktemp); trap 'rm -f "$used"' EXIT

# Règles de contenu : nom|motif ERE (insensible à la casse).
RULES=(
  'ip-privee|(^|[^0-9.])(192\.168\.[0-9]{1,3}\.[0-9]{1,3}|10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3})([^0-9]|$)'
  'jwt|eyJ[A-Za-z0-9_-]{4,}'
  # Un mot-clé suivi d'une valeur littérale : chaîne entre guillemets (4 caractères ou plus), ou suite de 20 caractères ou plus sans point.
  'secret-avec-valeur|(token|password|passwd|secret|api[_-]?key)["'"'"']?[[:space:]]*[:=][[:space:]]*(["'"'"'`][^"'"'"'`$[:space:]]{4,}["'"'"'`]|[A-Za-z0-9+/=_-]{20,}([^A-Za-z0-9+/=_.-]|$))'
  'email|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
  'donnees-maison|mathieu|asili|chambre de|r[ée]glette'
  'uuid-loxone|2042d134-'
  'chemin-prive|~/\.habitat-voice'
)

# Une exception correspond-elle à ce fichier et à cette ligne ?
excepted() {
  local file=$1 text=$2 n=0 f p
  while IFS='|' read -r f p; do
    n=$((n+1))
    [[ -z "$f" || "$f" == \#* ]] && continue
    if [ "$f" = "$file" ] && [[ "$text" =~ $p ]]; then echo "$n" >> "$used"; return 0; fi
  done < "$EXC"
  return 1
}

# Liste des fichiers à lire (tout sauf .git et l'audit lui-même).
# (bash 3.2 de macOS : pas de mapfile)
FILES=()
while IFS= read -r f; do FILES+=("$f"); done < <(find . -path ./.git -prune -o -type f -print | sed 's|^\./||' | grep -vxF -f <(printf '%s\n' "${SELF[@]}") | sort)

for rule in "${RULES[@]}"; do
  name=${rule%%|*}; re=${rule#*|}
  hits=0
  while IFS= read -r line; do
    file=${line%%:*}; rest=${line#*:}; ln=${rest%%:*}; text=${rest#*:}
    excepted "$file" "$text" && continue
    printf 'REFUS [%s] %s:%s: %s\n' "$name" "$file" "$ln" "$(printf '%s' "$text" | cut -c1-160)"
    hits=$((hits+1))
  done < <(grep -nEiI -H -e "$re" "${FILES[@]}" 2>/dev/null)
  [ "$hits" -gt 0 ] && fail=1
done

# Fichiers interdits (par nom).
while IFS= read -r f; do
  printf 'REFUS [fichier-interdit] %s\n' "$f"; fail=1
done < <(find . -path ./.git -prune -o \( -name '.env' -o -name '.env.*' -o -name '*.pem' -o -name '*.jks' -o -name '*.p12' -o -name '*.key' -o -name '*.apk' -o -name 'devices.json' -o -name '.habitat-voice' \) -print | sed 's|^\./||')

# Une exception qui ne correspond plus à rien est une erreur : la liste reste exacte.
n=0
while IFS='|' read -r f p; do
  n=$((n+1)); [[ -z "$f" || "$f" == \#* ]] && continue
  grep -qx "$n" "$used" || { printf 'REFUS [exception-inutile] %s ligne %s : %s | %s\n' "$EXC" "$n" "$f" "$p"; fail=1; }
done < "$EXC"

# Cohérence : les copies de licence dans le contexte de build suivent les originaux.
for f in LICENSE THIRD_PARTY.md; do
  cmp -s "$f" "talkaz/$f" || { printf 'REFUS [copie-differente] talkaz/%s differe de %s\n' "$f" "$f"; fail=1; }
done

if [ "$fail" -eq 0 ]; then echo "AUDIT OK : aucune correspondance non autorisée ($(printf '%s\n' "${FILES[@]}" | wc -l | tr -d ' ') fichiers lus)."; else echo "AUDIT ECHEC : corrige ou justifie chaque ligne REFUS." >&2; fi
exit "$fail"
