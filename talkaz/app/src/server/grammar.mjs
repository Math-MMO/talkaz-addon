// Grammaire Vosk (liste de mots + "[unk]") construite depuis les appareils.
// Source unique : le serveur (route /api/model/grammar) et android/app/make-grammar.mjs l'utilisent tous les deux.
// Aucun nom d'équipement n'est écrit dans le dépôt : les noms viennent de devices.json.

// Verbes et mots de liaison du parseur, plus les mots de l'alarme (décision 0008).
const FIXED = `allume éteins éteint active lance mets coupe arrête ouvre ferme quelle est la le les de du des l d
  température humidité scène ambiance mode un une et à au aux sur dans
  alarme désactive désarme arme
  règle régler passe programme fixe monte augmente remonte baisse diminue réduis descends degré degrés celsius en pour cent pourcent
  volume son pause reprends reprend relance remets remet joue lecture renvoie rappelle ramène rentre envoie retour base dock appuie presse clique stop stoppe script scripts
  tous toutes lumière lumières lampe lampes éclairage volet volets store stores rideau rideaux
  zéro deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize vingt vingts trente quarante cinquante soixante`.split(/\s+/);   // lot C2: temperature, volume, pause, dock, press, spoken numbers

/** @param {Array<{name?:string, room?:string, aliases?:string[]}>} devices @returns {string} JSON : liste triée de mots, puis "[unk]". */
export function buildGrammarJson(devices) {
  const words = new Set(FIXED);
  const add = s => {
    if (typeof s !== 'string') return;
    for (const w of s.toLowerCase().split(/[^a-zàâäçéèêëîïôöùûüÿœæ]+/)) if (w) words.add(w);
  };
  for (const d of devices ?? []) {
    add(d.name); add(d.room);
    for (const a of d.aliases ?? []) add(a);
  }
  const list = [...words].sort();
  list.push('[unk]');
  return JSON.stringify(list);
}
