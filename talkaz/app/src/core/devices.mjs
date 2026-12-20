// Normalised device model (v2). The engine and the server never read HA-specific fields.
import {canon, normalize} from './text.mjs';

import {TYPES as FAMILY_TYPES, ON_OFF_TYPES, ACTIVATE_TYPES, PRESS_TYPES, SENSITIVE_COVER_CLASSES as COVER_CLASSES} from './families.mjs';
export {ON_OFF_TYPES, ACTIVATE_TYPES, PRESS_TYPES};
export const TYPES = FAMILY_TYPES;
export const CAPABILITIES = ['on_off', 'activate', 'press', 'read', 'alarm'];
// Types that accept on/off, `activate` (scene, script) or `press` (button): the table of families (families.mjs) decides.
// Locks, alarms, cameras, sirens, valves and water heaters are absent on purpose (SECURITY section 6).
const defaultCaps = t => ACTIVATE_TYPES.includes(t) ? ['activate'] : PRESS_TYPES.includes(t) ? ['press'] : ON_OFF_TYPES.includes(t) ? ['on_off', 'read'] : ['read'];
const defaultPerms = t => ({read: !ACTIVATE_TYPES.includes(t) && !PRESS_TYPES.includes(t), control: !['climate', 'script', 'button'].includes(t) && (ACTIVATE_TYPES.includes(t) || PRESS_TYPES.includes(t) || ON_OFF_TYPES.includes(t))});   // a climate, a script and a button stay read-only unless the file says control:true (a script can do anything, e.g. open a lock)
export const CONNECTORS = ['ha', 'demo', 'loxone'];   // 'loxone' is reserved for the alarm device (ADR 0008)
export const MAX_DEVICES = 400;
const REGISTRY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const EXCLUDED_REF = /^(?:[a-z_]+\.[a-z0-9_]+|[A-Za-z0-9_-]{8,64})$/;   // an entity id, or a registry id
export const LOXONE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{16}$/i;
const HA_REF = new RegExp('^(' + FAMILY_TYPES.filter(t => t !== 'alarm').join('|') + ')\\.[a-z0-9_]+$');

// Words that mark an access or security device. A cover or switch that carries one is never controllable without allowSensitive:true.
// Text is normalised first (no accents). "cam" counts only as a whole word.
export const SENSITIVE_WORDS = /\b(?:garage|portail|portillon|gate|porte|door|serrure|verrou|gache|alarme|sirene|interphone|camera|cam\b|alarm|siren|lock|cadenas|barriere|congel|frigo|chauffe|cumulus|pompe)/;
export const SENSITIVE_COVER_CLASSES = COVER_CLASSES;
export const isSensitiveText = (...parts) => SENSITIVE_WORDS.test(normalize(parts.join(' ')));

// Families added in 1.0.0 (no existing devices.json holds one): an access word in their name also needs allowSensitive:true.
const NEW_SENSITIVE_CHECKED = ['input_boolean', 'humidifier', 'vacuum', 'script', 'button', 'climate'];

const fail = msg => { throw Error(msg); };

// Convert one V0.1 entry ({id,name,entity_id,aliases}) to the v2 shape.
function fromLegacy(d, connector) {
  if (!d || typeof d.entity_id !== 'string') fail('Appareil invalide ou dupliqué');
  const type = d.entity_id.split('.')[0];
  return {
    id: d.id, name: d.name, type, aliases: d.aliases, connector, ref: d.entity_id,
    capabilities: type === 'light' ? ['on_off', 'read'] : ['read'],
    permissions: {read: true, control: type === 'light'}
  };
}

function normalizeOne(d, connector) {
  if (!d || typeof d !== 'object') fail('Appareil invalide');
  if (!/^[a-z0-9_-]+$/.test(d.id ?? '')) fail('Identifiant d’appareil invalide');
  if (typeof d.name !== 'string' || !d.name.trim() || d.name.length > 100) fail('Nom d’appareil invalide : ' + d.id);
  if (!TYPES.includes(d.type)) fail('Type d’appareil interdit : ' + d.id);
  if (!Array.isArray(d.aliases) || d.aliases.length < 1 || d.aliases.some(a => typeof a !== 'string' || !canon(a))) fail('Alias invalides : ' + d.id);
  if (d.room !== undefined && (typeof d.room !== 'string' || d.room.length > 60)) fail('Pièce invalide : ' + d.id);
  if (d.coverClass !== undefined && (d.type !== 'cover' || typeof d.coverClass !== 'string' || !/^[a-z_]{1,20}$/.test(d.coverClass))) fail('Classe de volet invalide : ' + d.id);
  const isAlarm = d.type === 'alarm';
  const capabilities = isAlarm ? ['alarm'] : d.capabilities ?? defaultCaps(d.type);
  if (!Array.isArray(capabilities) || capabilities.some(c => !CAPABILITIES.includes(c))) fail('Capacité interdite : ' + d.id);
  if (capabilities.includes('on_off') && !ON_OFF_TYPES.includes(d.type)) fail('Action interdite pour ce type : ' + d.id);
  if (capabilities.includes('activate') && !ACTIVATE_TYPES.includes(d.type)) fail('Action interdite pour ce type : ' + d.id);
  if (capabilities.includes('press') && !PRESS_TYPES.includes(d.type)) fail('Action interdite pour ce type : ' + d.id);
  if (!isAlarm && capabilities.includes('alarm')) fail('Capacité interdite : ' + d.id);
  const p = isAlarm ? {read: false, control: d.permissions?.control ?? true} : d.permissions ?? defaultPerms(d.type);
  if (typeof p.read !== 'boolean' || typeof p.control !== 'boolean') fail('Permissions invalides : ' + d.id);
  if (d.allowSensitive !== undefined && typeof d.allowSensitive !== 'boolean') fail('allowSensitive invalide : ' + d.id);
  if (d.gender !== undefined && d.gender !== 'f') fail('gender invalide ("f" ou absent) : ' + d.id);
  if ((['cover', 'switch'].includes(d.type) || NEW_SENSITIVE_CHECKED.includes(d.type)) && p.control && d.allowSensitive !== true && isSensitiveText(d.name, d.ref, ...d.aliases))
    fail('Équipement sensible (accès, alarme) : pilotage refusé sans allowSensitive:true : ' + d.id);
  if (isAlarm) {
    // ADR 0008: the alarm is a Loxone control. The owner must say so twice (allowSensitive and a biometric confirmation).
    if (d.allowSensitive !== true) fail('Alarme : allowSensitive:true obligatoire : ' + d.id);
    if (d.alarm?.confirm !== 'biometric') fail('Alarme : alarm.confirm "biometric" obligatoire : ' + d.id);
    if (d.connector !== undefined && d.connector !== 'loxone') fail('Alarme : connecteur loxone seulement : ' + d.id);
    if (typeof d.ref !== 'string' || !LOXONE_UUID.test(d.ref)) fail('Alarme : référence Loxone invalide (uuidAction 8-4-4-16 attendu) : ' + d.id);
    if (d.loxone !== undefined && d.loxone !== d.ref) fail('Alarme : loxone doit valoir ref : ' + d.id);
  }
  const conn = isAlarm ? 'loxone' : connector ?? d.connector;
  if (!CONNECTORS.includes(conn) || (conn === 'loxone' && !isAlarm)) fail('Connecteur inconnu : ' + d.id);
  if (typeof d.ref !== 'string' || !d.ref) fail('Référence manquante : ' + d.id);
  if (conn === 'ha' && (!HA_REF.test(d.ref) || d.ref.split('.')[0] !== d.type)) fail('Référence HA interdite : ' + d.id);
  if (conn === 'demo' && !/^[a-z0-9_.-]{1,64}$/.test(d.ref)) fail('Référence invalide : ' + d.id);
  if (d.loxone !== undefined && (typeof d.loxone !== 'string' || !LOXONE_UUID.test(d.loxone))) fail('Référence Loxone invalide (uuidAction 8-4-4-16 attendu) : ' + d.id);
  if (d.registryId !== undefined && (typeof d.registryId !== 'string' || !REGISTRY_ID.test(d.registryId))) fail('registryId invalide : ' + d.id);
  const out = {id: d.id, name: d.name, type: d.type, aliases: [...d.aliases], capabilities: [...capabilities], permissions: {read: p.read, control: p.control}, connector: conn, ref: d.ref};
  if (d.allowSensitive === true) out.allowSensitive = true;
  if (d.gender === 'f') out.gender = 'f';   // optional: feminine name, for the agreement of the answer ("allumée")
  if (d.room !== undefined) out.room = d.room;
  if (d.coverClass !== undefined) out.coverClass = d.coverClass;   // optional: the HA device_class of a cover; only the group phrases ("ferme tous les volets") read it
  if (d.registryId !== undefined) out.registryId = d.registryId;   // optional HA registry id: lets the synchronisation follow an entity_id rename across restarts
  if (isAlarm) { out.alarm = {confirm: 'biometric'}; out.loxone = d.ref; }   // the monitor follows the control to confirm the state
  else if (d.loxone !== undefined) out.loxone = d.loxone;   // read-only observation of the Miniserver; never sent to clients
  return out;
}

/**
 * Validate and normalise a device list. Accepts the v2 file ({version:2,devices}) or the
 * legacy V0.1 array. `connector` forces the connector (demo mode forces 'demo').
 * Throws on duplicates, forbidden types/actions and ambiguous aliases.
 */
export function loadDevices(raw, {connector, allowEmpty = false} = {}) {
  let list;
  if (Array.isArray(raw)) list = raw.map(d => fromLegacy(d, connector ?? 'ha'));
  else if (raw && raw.version === 2 && Array.isArray(raw.devices)) list = raw.devices;
  else fail('Format de liste d’appareils non reconnu');
  if (!list.length && !allowEmpty) fail('Liste appareils vide');   // allowEmpty: a new house starts empty, the HA synchronisation fills it
  if (list.length > MAX_DEVICES) fail('Trop d’appareils : ' + list.length + ' (maximum ' + MAX_DEVICES + ')');
  const devices = [], ids = new Set(), owners = new Map();
  for (const d of list) {
    const n = normalizeOne(d, connector);
    if (ids.has(n.id)) fail('Appareil dupliqué : ' + n.id);
    ids.add(n.id);
    const names = new Set([n.id, n.name].map(canon));
    for (const c of new Set([n.id, n.name, ...n.aliases].map(canon))) {
      if (!c) fail('Alias vide après normalisation : ' + n.id);
      // Two read-only sensors may share a word that is an alias for both ("température salon"): the engine then asks which one.
      // A light and a thermostat may bear the same name ("Lumières entrée" and "Entrée"): "la lumière de l'entrée" keeps only the light, "le chauffage" only the thermostat.
      const o = owners.get(c), lit = t => t === 'light' || t === 'switch';
      const shared = o && o.id !== n.id && ((o.type === 'sensor' && n.type === 'sensor' && !o.name && !names.has(c)) || (lit(o.type) && n.type === 'climate') || (o.type === 'climate' && lit(n.type)));
      if (o && o.id !== n.id && !shared) throw Object.assign(new Error('Alias ambigu « ' + c + ' » : ' + o.id + ' et ' + n.id), {name: 'DeviceListError', conflict: {alias: c, ids: [o.id, n.id]}});   // conflict: lets the synchronisation withdraw an alias it derived itself
      if (!shared) owners.set(c, {id: n.id, type: n.type, name: names.has(c)});
    }
    devices.push(n);
  }
  return devices;
}
export const validateDevices = loadDevices;

/**
 * Entities the owner set aside (root key `excluded` of devices.json v2): the synchronisation never adds them back.
 * Returns a sorted, de-duplicated list of entity ids. Throws on a malformed value.
 */
export function loadExcluded(raw) {
  const list = raw && !Array.isArray(raw) ? raw.excluded : undefined;
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > 2000 || list.some(r => typeof r !== 'string' || !EXCLUDED_REF.test(r))) fail('Liste « excluded » invalide (références d’entités HA attendues)');
  return [...new Set(list)].sort();
}

export const canControl = d => d.permissions.control === true
  && (ACTIVATE_TYPES.includes(d.type) ? d.capabilities.includes('activate') : PRESS_TYPES.includes(d.type) ? d.capabilities.includes('press') : ON_OFF_TYPES.includes(d.type) && d.capabilities.includes('on_off'));
export const canRead = d => d.permissions.read === true && !ACTIVATE_TYPES.includes(d.type) && !PRESS_TYPES.includes(d.type);   // a scene, a script or a button has no state to read

/** The alarm is armed and disarmed by its own operations (arm, disarm), never by on/off. The owner can switch it off with permissions.control:false. */
export const canAlarm = d => d.type === 'alarm' && d.permissions.control === true;
