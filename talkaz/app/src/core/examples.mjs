// The "not understood" answer, with examples taken from the real house (1.3.3).
// Read aloud, so it stays short. Built once per device list (the caller keeps the result), never per request.
// Every example is checked with the real engine: it must run the device it names. A sensitive device is never named.
import {canon, normalize} from './text.mjs';
import {canControl, canRead, isSensitiveText} from './devices.mjs';
import {resolveIntent} from './intent.mjs';

export const NOT_UNDERSTOOD = 'Commande non reconnue.';
export const NO_DEVICE = NOT_UNDERSTOOD + ' Aucun appareil n’est encore disponible.';
const MAX_NAME = 40;

const harmless = d => !d.allowSensitive && !isSensitiveText(d.name, d.ref, d.room, ...(d.aliases ?? []));
const spoken = name => typeof name === 'string' ? name.replace(/[«»"\n\r]/g, ' ').replace(/\s+/g, ' ').trim() : '';
const lowerFirst = s => /^\p{Lu}\p{Ll}/u.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
const byName = (a, b) => canon(a.name).localeCompare(canon(b.name)) || String(a.id).localeCompare(String(b.id));

/** Phrase that switches one device on, or null. The engine must resolve it to that device. */
function switchPhrase(devices) {
  for (const type of ['light', 'switch']) {
    for (const d of devices.filter(x => x.type === type && canControl(x) && harmless(x)).sort(byName)) {
      const name = spoken(d.name);
      if (!name || name.length > MAX_NAME) continue;
      const phrase = 'Allume ' + lowerFirst(name);
      if (resolveIntent(phrase, devices)?.intent?.id === d.id) return phrase;
    }
  }
  return null;
}

/** Question about a temperature, or null: a sensor or a thermostat whose name starts with « Température ». */
function temperaturePhrase(devices) {
  for (const d of devices.filter(x => ['sensor', 'climate'].includes(x.type) && canRead(x) && harmless(x)).sort(byName)) {
    const name = spoken(d.name);
    if (!name || name.length > MAX_NAME || !/^temperature\b/.test(normalize(name))) continue;
    const phrase = 'Quelle est la ' + lowerFirst(name);
    if (resolveIntent(phrase, devices)?.intent?.id === d.id) return phrase + ' ?';
  }
  return null;
}

const groupPhrase = devices => (resolveIntent('éteins toutes les lumières', devices)?.group?.ids.length ?? 0) >= 2 ? 'Éteins toutes les lumières' : null;

/** @returns {string[]} the example phrases of this house (0 to 3), in a stable order. */
export function buildExamples(devices) {
  const list = Array.isArray(devices) ? devices : [];
  return [switchPhrase(list), temperaturePhrase(list), groupPhrase(list)].filter(Boolean);
}

const quote = ex => { const q = ex.map(e => '« ' + e + ' »'); return q.length === 1 ? q[0] : q.slice(0, -1).join(', ') + ' ou ' + q.at(-1); };

/** « Essayez « A », « B » ou « C ». » or '' when the house has no example. */
export function tryLine(devices) {
  const q = buildExamples(devices).map(e => '« ' + e + ' »');
  return q.length ? 'Essayez ' + (q.length === 1 ? q[0] : q.slice(0, -1).join(', ') + ' ou ' + q.at(-1)) + '.' : '';
}

/** The answer to a phrase that nothing understood. */
export function notUnderstoodText(devices) {
  const list = Array.isArray(devices) ? devices : [];
  if (!list.length) return NO_DEVICE;
  const line = tryLine(list);
  return line ? NOT_UNDERSTOOD + ' ' + line : NOT_UNDERSTOOD;
}

export const UNKNOWN_WORD = 'Je ne connais pas ce mot.';
/** Answer to a phrase that holds a word outside the closed vocabulary ("[unk]") and that nothing understood: short, with the two simplest examples. */
export function unknownWordText(devices) {
  const list = Array.isArray(devices) ? devices : [];
  const ex = [switchPhrase(list), groupPhrase(list)].filter(Boolean);
  return ex.length ? UNKNOWN_WORD + ' Essayez ' + quote(ex) + '.' : UNKNOWN_WORD;
}
