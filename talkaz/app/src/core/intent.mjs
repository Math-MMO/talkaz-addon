// Deterministic intent engine: no LLM on the fast path.
import {normalize, canon} from './text.mjs';
import {canControl, canRead, canAlarm, isSensitiveText} from './devices.mjs';
import {ACTIVATE_TYPES, PRESS_TYPES, opSpec, validValue, OPERATIONS, VALUE_OPERATIONS} from './families.mjs';
import {frenchNumber} from './numbers.mjs';

// Canon index built once per device list: canon(id|name|alias) -> device ids, plus the token sets used for the "which one?" fallback.
const indexes = new WeakMap();
function indexOf(devices) {
  let idx = indexes.get(devices);
  if (!idx) {
    const exact = new Map(), tokens = [];   // tokens: per device, the word lists (in spoken order) of its id, name and aliases
    for (const d of devices) {
      const sets = [];
      for (const a of [d.id, d.name, ...d.aliases]) {
        const c = canon(a);
        if (!exact.has(c)) exact.set(c, new Set());
        exact.get(c).add(d.id);
        sets.push(c.split(' '));
      }
      tokens.push({d, sets});
    }
    idx = {exact, tokens, byId: new Map(devices.map(d => [d.id, d]))};
    indexes.set(devices, idx);
  }
  return idx;
}

/** Build the index of a device list ahead of time, so the first command after a list swap pays nothing. */
export const prepareIndex = indexOf;

const ON_VERBS = ['allume', 'allumer', 'active', 'activer', 'lance', 'lancer', 'mets', 'mettre', 'demarre', 'demarrer'];
// Vosk often writes the imperative "éteins" as "éteint".
const OFF_VERBS = ['eteins', 'eteint', 'eteinds', 'eteindre', 'desactive', 'desactiver', 'coupe', 'couper', 'arrete', 'arreter', 'stop', 'stoppe'];
const STOP_VERBS = ['arrete', 'arreter', 'stop', 'stoppe'];   // a cover stops where it is
const OPEN_VERBS = ['ouvre', 'ouvrir'], CLOSE_VERBS = ['ferme', 'fermer'];
// Alarm (ADR 0008). Only these verbs reach the alarm; "arme" and "désarme" reach nothing else. "arrête", "lance", "démarre" never touch it.
const ARM_VERBS = ['active', 'activer', 'arme', 'armer', 'mets', 'mettre'];
const DISARM_VERBS = ['desactive', 'desactiver', 'desarme', 'desarmer', 'coupe', 'couper', 'eteins', 'eteint', 'eteinds', 'eteindre'];
const ALARM_ONLY_VERBS = ['arme', 'armer', 'desarme', 'desarmer'];
const ACTION = new RegExp('^(?:s il te plait )?(' + [...ON_VERBS, ...OFF_VERBS, ...OPEN_VERBS, ...CLOSE_VERBS, ...ALARM_ONLY_VERBS].join('|') + ') (?:moi )?(.+?)(?: s il te plait)?$');
// "quelle l température du salon": the recogniser may insert short filler words (est, l, la, le) after "quel(le)".
const CHECK = /^(?:quel(?:le)? (?:(?:est|l|la|le) )*|c est quoi |donne moi |verifie |etat de |est ce que )(.+?)(?: est allume[e]?| est eteint[e]?| est active[e]?)?$/;
// "<device> est allumé" with no verb at the head. Vosk writes "est" as "et": "plafonnier du salon et allume".
const STATE_END = /^(.+?) (?:est|et) (?:allumee?|eteinte?|ouverte?|fermee?)$/;
const DENY = /\b(ne|pas|jamais|sauf|si|quand|puis|ensuite|demain|apres|avant|et|ou|sans)\b/;
const READ_ONLY_TYPES = ['sensor', 'binary_sensor'];
const SCENE_PREFIX = /^(?:(?:la|le|les|l|une|un) )?(?:scenes?|ambiances?|scripts?) /;

// Which operation can this device take for this verb? null when none.
// A verb 'x:<operation>' comes from the special phrases (temperature, volume, pause, dock, press): the family table decides.
function operationFor(verb, d) {
  if (verb.startsWith('x:')) { const op = verb.slice(2); return canControl(d) && opSpec(d.type, op) ? op : null; }
  if (d.type === 'alarm') return !canAlarm(d) ? null : ARM_VERBS.includes(verb) ? 'arm' : DISARM_VERBS.includes(verb) ? 'disarm' : null;
  if (ALARM_ONLY_VERBS.includes(verb)) return null;
  if (verb === 'state') return canRead(d) ? 'state' : null;
  if (!canControl(d)) return null;
  const open = OPEN_VERBS.includes(verb), close = CLOSE_VERBS.includes(verb);
  if (d.type === 'cover') return open ? 'on' : close ? 'off' : STOP_VERBS.includes(verb) ? 'stop' : null;   // a cover takes open, close and stop verbs
  if (open || close) return null;
  if (PRESS_TYPES.includes(d.type)) return null;   // a button is pressed by "appuie sur", never by a verb of on/off
  const on = ON_VERBS.includes(verb);
  if (ACTIVATE_TYPES.includes(d.type)) return on ? 'activate' : null;   // a scene or a script is only launched, never "turned off"
  return on ? 'on' : 'off';
}

// ---- special phrases (lot C2): temperature, volume, pause, dock, press. Matched on the normalised text, before the generic verbs.
// Each returns {verb: 'x:<operation>', target, value?, generic?} or null. `generic`: words that mean "the only device of that family".
const GENERIC_CLIMATE = /^(?:le |la |l |les )?(?:chauffage|climatisation|clim|thermostat|temperature|radiateurs?)$/;
const DET = '(?:(?:la|le|les|l|du|de|des|d) )*';
const P_SET_TEMP = new RegExp('^(?:s il te plait )?(?:regle|regler|mets|met|passe|programme|fixe|positionne) (?:la temperature )?' + DET + '(.+?) (?:a|sur|en) (.+?)(?: degres?| celsius)?(?: s il te plait)?$');
const P_ADJ_TEMP = new RegExp('^(?:s il te plait )?(monte|augmente|remonte|baisse|diminue|reduis|descends) ' + DET + '(.+?)(?: de (.+?) degres?)?(?: un peu)?(?: s il te plait)?$');
const P_VOL_SET = new RegExp('^(?:s il te plait )?(?:regle|mets|met|passe|monte|baisse) le (?:volume|son) ' + DET + '(?:(.+?) )?(?:a|sur|en) (.+?)(?: pour cent| pourcent)?(?: s il te plait)?$');
const P_VOL_ADJ = new RegExp('^(?:s il te plait )?(monte|augmente|baisse|diminue) le (?:volume|son)(?: ' + DET + '(.+?))?(?: s il te plait)?$');
const P_PAUSE = new RegExp('^(?:s il te plait )?(?:(?:mets|met) (?:en )?pause|pause)(?: ' + DET + '(.+?))?(?: s il te plait)?$');
const P_PAUSE_END = /^(?:s il te plait )?(?:mets|met) (?:la |le |l |les )?(.+?) en pause(?: s il te plait)?$/;
const P_PLAY = new RegExp('^(?:s il te plait )?(?:reprends|reprend|relance|remets|remet|joue|lecture|play)(?: ' + DET + '(.+?))?(?: s il te plait)?$');
const P_DOCK = new RegExp('^(?:s il te plait )?(?:renvoie|rappelle|ramene|rentre|envoie) ' + DET + '(.+?)(?: (?:a|sur) (?:la|sa) base| a la maison| au dock)?(?: s il te plait)?$');
const P_DOCK_B = new RegExp('^(?:s il te plait )?retour (?:a |de |du |sur )?(?:la )?base(?: ' + DET + '(.+?))?(?: s il te plait)?$');
const P_PRESS = new RegExp('^(?:s il te plait )?(?:appuie sur|appuyer sur|presse|clique sur) ' + DET + '(.+?)(?: s il te plait)?$');
const num = (text, lo, hi) => { const n = frenchNumber(text); return n !== null && n >= lo && n <= hi ? n : null; };
function special(s) {
  let m;
  if ((m = s.match(P_VOL_SET)) && num(m[2], 0, 100) !== null) return {verb: 'x:volume', target: m[1] ?? '', value: num(m[2], 0, 100), generic: 'media'};
  if ((m = s.match(P_VOL_ADJ))) return {verb: 'x:adjust_volume', target: m[2] ?? '', value: /^(?:monte|augmente)$/.test(m[1]) ? 10 : -10, generic: 'media'};
  if ((m = s.match(P_SET_TEMP)) && num(m[2], 5, 35) !== null) return {verb: 'x:set_temperature', target: m[1], value: num(m[2], 5, 35), generic: 'climate'};
  if ((m = s.match(P_ADJ_TEMP)) && (m[3] === undefined || num(m[3], 1, 5) !== null)) {
    const step = m[3] === undefined ? 1 : num(m[3], 1, 5);
    return {verb: 'x:adjust_temperature', target: m[2], value: /^(?:monte|augmente|remonte)$/.test(m[1]) ? step : -step, generic: 'climate'};
  }
  if ((m = s.match(P_PAUSE)) || (m = s.match(P_PAUSE_END))) return {verb: 'x:pause', target: m[1] ?? '', generic: 'media'};
  if ((m = s.match(P_PLAY))) return {verb: 'x:play', target: m[1] ?? '', generic: 'media'};
  if ((m = s.match(P_DOCK)) || (m = s.match(P_DOCK_B))) return {verb: 'x:dock', target: m[1] ?? '', generic: 'vacuum'};
  if ((m = s.match(P_PRESS))) return {verb: 'x:press', target: m[1]};
  return null;
}
// The family that a bare "le chauffage", "la musique" or "l'aspirateur" stands for, when exactly one such device exists.
const FAMILY_WORDS = {climate: GENERIC_CLIMATE, media: /^(?:le |la |l |les )?(?:musique|lecture|lecteur|tele|television|enceinte|radio)$/, vacuum: /^(?:le |la |l |les )?(?:aspirateur|robot)$/};
const FAMILY_TYPE = {climate: 'climate', media: 'media_player', vacuum: 'vacuum'};

// A device may be chosen on a partial match only when it is harmless to guess: lights, scenes, fans, media players,
// and switches whose name, reference and aliases carry no sensitive word. Never a cover, never allowSensitive.
const PARTIAL_TYPES = ['light', 'scene', 'fan', 'media_player', 'switch', 'humidifier', 'input_boolean', 'script'];
const partialSafe = d => PARTIAL_TYPES.includes(d.type) && !d.allowSensitive && !isSensitiveText(d.name, d.ref, ...d.aliases);

// True when every word of `want` appears in `words`, in the same order (other words may sit between them).
function inOrder(want, words) {
  let i = 0;
  for (const w of words) if (w === want[i]) i++;
  return i === want.length;
}

// A pronoun alone (la, le, les; never a bare "l") after an action verb: "éteins-la", "allume les", "éteint la" (Vosk). The target is the last device the session commanded.
const PRONOUN_ON = ['allume', 'rallume'], PRONOUN_OFF = ['eteins', 'eteint', 'eteinds', 'coupe'];
const PRONOUN = new RegExp('^(?:s il te plait )?(' + [...PRONOUN_ON, ...PRONOUN_OFF].join('|') + ') (?:la|le|les)(?: s il te plait)?$');
/** 'on' | 'off' when the whole phrase is a verb and a lone pronoun, else null. Never throws. */
export function pronounOperation(text) {
  const m = normalize(text).match(PRONOUN);
  return m ? (PRONOUN_ON.includes(m[1]) ? 'on' : 'off') : null;
}
/**
 * Intent for a pronoun: only a harmless device (same rule as a partial match: light, fan, media player, switch, no sensitive word,
 * no allowSensitive, never the alarm or a cover) taking this operation. Otherwise null.
 */
export function pronounIntent(operation, deviceId, devices) {
  const d = devices.find(x => x.id === deviceId);
  return d && partialSafe(d) && !ACTIVATE_TYPES.includes(d.type) ? validateIntent({operation, id: d.id}, devices) : null;
}

/** Question offered to the user when several devices match. */
export function askWhich(list) {
  const names = list.map(d => d.name);
  return names.length <= 4 ? 'Lequel : ' + names.slice(0, -1).join(', ') + ' ou ' + names.at(-1) + ' ?'
    : 'Lequel : ' + names.slice(0, 4).join(', ') + ' ou ' + (names.length - 4) + ' autre' + (names.length > 5 ? 's' : '') + ' ?';
}

/**
 * Returns {intent} (one device), {ambiguous: [devices]} (nothing must run: ask which) or null.
 * A device is chosen on an exact match of its id, name or alias, or on a partial match that names one device only
 * (two words or more, in order, never a sensitive device). Several partial matches: ask which.
 */
export function resolveIntent(text, devices) {
  const s = normalize(text);
  if (!s) return null;
  // Special phrases first (temperature, volume, pause, dock, press). Nothing found: the generic verbs below get their chance.
  const sp = special(s);
  if (sp) {
    const r = resolveTarget({verb: sp.verb, target: sp.target, denied: sp.target, sensorOnly: false, value: sp.value, generic: sp.generic}, devices);
    if (r) return r;
  }
  const action = s.match(ACTION), check = action ? null : s.match(CHECK), end = action || check ? null : s.match(STATE_END);
  if (action) return resolveTarget({verb: action[1], target: action[2], denied: s, sensorOnly: false}, devices);
  if (check) return resolveTarget({verb: 'state', target: check[1], denied: s, sensorOnly: false}, devices);
  if (end) return resolveTarget({verb: 'state', target: end[1], denied: end[1], sensorOnly: false}, devices);   // the trailing "et allume" is a state word, not a command
  return resolveTarget({verb: 'state', target: s, denied: s, sensorOnly: true}, devices);   // bare "température du couloir": a sensor name alone is a question
}

function resolveTarget({verb, target, denied, sensorOnly, value, generic}, devices) {
  // Deny ambiguous, conditional, negated and multi-step commands; no guessed actions.
  if (DENY.test(denied)) return null;
  const {exact, tokens, byId} = indexOf(devices);
  // "la scène nuit de la chambre" and "nuit de la chambre" name the same scene. A bare key obtained by removing
  // "scène"/"ambiance" can only target a scene: "active la scène salon" must never switch the salon light.
  const full = canon(target), bare = canon(target.replace(SCENE_PREFIX, ''));
  const keys = [{k: full, sceneOnly: false}];
  if (bare && bare !== full && SCENE_PREFIX.test(target)) keys.push({k: bare, sceneOnly: true});
  const withValue = i => value === undefined ? i : {...i, value};
  // A special phrase about a family ("mets le salon à 21": heating) may pick a device of that family on one word, because the family is already known
  // from the verb. Sensitive names stay out, like for every partial match.
  const partialOk = d => partialSafe(d) || Boolean(generic && d.type === FAMILY_TYPE[generic] && !d.allowSensitive && !isSensitiveText(d.name, d.ref, ...d.aliases));
  // A device family named by its generic word ("le chauffage", "la musique") or not named at all: the only device of that family.
  const family = generic && (!target.trim() || FAMILY_WORDS[generic].test(target.trim())) ? devices.filter(d => d.type === FAMILY_TYPE[generic] && operationFor(verb, d)) : null;
  if (family?.length === 1 && !exact.has(full)) { const intent = validateIntent(withValue({operation: verb.slice(2), id: family[0].id}), devices); return intent ? {intent} : null; }
  if (family && family.length > 1 && !exact.has(full)) return {ambiguous: family, choices: family.map(d => withValue({id: d.id, name: d.name, operation: verb.slice(2)}))};
  if (!full && !keys[1]) return null;
  // The alarm intent (arm, disarm) is built here only, from an exact match. validateIntent never accepts it: no client can send it to /api/execute.
  const intentFor = d => d.type === 'alarm' ? {operation: operationFor(verb, d), id: d.id} : validateIntent(withValue({operation: operationFor(verb, d), id: d.id}), devices);
  const choices = list => ({ambiguous: list, choices: list.map(d => withValue({id: d.id, name: d.name, operation: operationFor(verb, d)}))});
  for (const {k, sceneOnly} of keys) {
    if (!k) continue;
    const ids = exact.get(k);
    if (!ids) continue;
    const list = [...ids].map(id => byId.get(id)).filter(d => (!sceneOnly || ACTIVATE_TYPES.includes(d.type)) && (!sensorOnly || READ_ONLY_TYPES.includes(d.type)) && operationFor(verb, d));
    if (!list.length) continue;
    if (list.length > 1) return choices(list);
    const intent = intentFor(list[0]);
    return intent ? {intent} : null;
  }
  // No exact match. A bare sensor name needs an exact match.
  if (sensorOnly) return null;
  // Several devices that contain every word of the request -> ask which one.
  const last = keys.at(-1);
  if (!last.k) return null;
  const want = last.k.split(' ');
  const list = tokens.filter(({d, sets}) => (!last.sceneOnly || ACTIVATE_TYPES.includes(d.type)) && operationFor(verb, d) && sets.some(words => want.every(w => words.includes(w)))).map(t => t.d);
  if (list.length > 1) {
    // A sensitive device counts in the ambiguity but is never offered: fewer than two safe choices -> do nothing.
    const safe = list.filter(partialOk);
    return safe.length > 1 ? choices(safe) : null;
  }
  // Exactly one device: run it only for a request of two words or more, said in the order of a name or alias, with at most one word of
  // that name missing and not the first one ("active mode nuit" -> "mode bonne nuit"). Anything else does nothing.
  if (list.length === 1 && (want.length >= 2 || (generic && list[0].type === FAMILY_TYPE[generic]))) {
    const [d] = list, {sets} = tokens.find(t => t.d === d), byFamily = generic && d.type === FAMILY_TYPE[generic];
    if (partialOk(d) && sets.some(words => byFamily ? inOrder(want, words) : words.length - want.length <= 1 && words[0] === want[0] && inOrder(want, words))) {
      const intent = intentFor(d);
      return intent ? {intent} : null;
    }
  }
  return null;
}

// ---- the Assist fallback must not undo the owner's choices (lot C3). Called only when resolveIntent found nothing.
// true -> Home Assistant is NOT asked:
//  - the phrase is an action or a question that Talkaz rejected on purpose (negation, condition, "puis", "sauf"...: the DENY words);
//  - the phrase names a device that Talkaz knows and does not control (read-only by permission, downgraded, a script not allowed), or an
//    entity the owner set aside (`extraNames`). Assist would run what the owner kept away from the voice.
const ACTION_WORDS = new Set([...ON_VERBS, ...OFF_VERBS, ...OPEN_VERBS, ...CLOSE_VERBS, ...ALARM_ONLY_VERBS]);
const blockedForms = new WeakMap();
function blockedFormsOf(devices) {
  let f = blockedForms.get(devices);
  if (!f) {
    f = [];
    for (const d of devices) if (d.type !== 'alarm' && !READ_ONLY_TYPES.includes(d.type) && !canControl(d)) for (const a of [d.name, ...d.aliases]) { const c = canon(a); if (c) f.push(' ' + c + ' '); }
    blockedForms.set(devices, f);
  }
  return f;
}
export function blocksFallback(text, devices, extraNames = []) {
  const s = normalize(text);
  if (!s) return false;
  // A phrase with a command word and a DENY word ("ne mets pas", "puis", "sauf", "si") was refused on purpose: Assist would only guess what it means.
  if (DENY.test(s) && (ACTION.test(s) || CHECK.test(s) || STATE_END.test(s) || special(s) || s.split(' ').some(w => ACTION_WORDS.has(w)))) return true;
  const c = ' ' + canon(text) + ' ';
  if (blockedFormsOf(devices).some(f => c.includes(f))) return true;
  return extraNames.some(n => { const k = canon(n); return k && c.includes(' ' + k + ' '); });
}

export function localIntent(text, devices) { return resolveIntent(text, devices)?.intent ?? null; }

export function validateIntent(intent, devices) {
  if (!intent || !OPERATIONS.includes(intent.operation) || typeof intent.id !== 'string') return null;
  const device = devices.find(d => d.id === intent.id);
  if (!device) return null;
  const op = intent.operation;
  // Probe with a verb that belongs to the device: the operation must be exactly the one the device accepts.
  const verb = ['stop', 'press', 'play', 'pause', 'dock', ...VALUE_OPERATIONS].includes(op) ? 'x:' + op
    : op === 'state' ? 'state'
    : device.type === 'cover' ? (op === 'on' ? 'ouvre' : 'ferme')
    : op === 'off' ? 'eteins' : 'allume';
  if (operationFor(verb, device) !== op) return null;
  if (VALUE_OPERATIONS.includes(op)) {
    if (!Number.isInteger(intent.value) || !(op.startsWith('adjust') ? Math.abs(intent.value) <= Math.abs(opSpec(device.type, op).value[1]) && intent.value !== 0 : validValue(device.type, op, intent.value))) return null;
    return {operation: op, id: device.id, value: intent.value};
  }
  return {operation: op, id: device.id};
}
