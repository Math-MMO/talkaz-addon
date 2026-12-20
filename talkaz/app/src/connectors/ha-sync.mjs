// Pure logic shared by scripts/import-ha.mjs (one-shot proposal) and the server (automatic synchronisation, ADR 0007).
// It reads the Home Assistant inventory ({states, entities, devices, areas}) and never does any I/O.
// HA-specific formats live here, in the connector layer: the engine and the server only see the normalised model.
import {canon, normalize} from '../core/text.mjs';
import {loadDevices, isSensitiveText, SENSITIVE_COVER_CLASSES, MAX_DEVICES} from '../core/devices.mjs';
import {FAMILIES, SENSITIVE_DOMAINS as FAMILY_SENSITIVE, CONTROL_DOMAINS_ALL, ACTIVATE_TYPES, PRESS_TYPES} from '../core/families.mjs';

const CONTROL_DOMAINS = ['light', 'switch', 'fan', 'cover', 'media_player', 'scene'];
// Never imported as control (SECURITY §6): they need an explicit confirmation policy and an ADR first.
const SENSITIVE_DOMAINS = ['alarm_control_panel', 'lock', 'camera', 'siren'];
// Families added in 1.0.0 whose name needs a human decision when it carries an access word (see devices.mjs).
const NAME_CHECKED = ['switch', 'cover', 'scene', 'input_boolean', 'humidifier', 'vacuum', 'script', 'button', 'climate'];
// Families that run arbitrary things in HA: never commandable by the voice until the administrator says so.
export const NEEDS_ALLOW = ['script', 'button'];
/**
 * Entities that the voice may not command until the administrator allows them (exposed mode): scripts and buttons, the switches of an add-on
 * (platform hassio: Frigate, ...) and every entity of category config or diagnostic. `entry` is the registry entry (may be missing).
 */
export const needsAllow = (domain, entry) => NEEDS_ALLOW.includes(domain) || (domain === 'switch' && entry?.platform === 'hassio') || entry?.entity_category === 'config' || entry?.entity_category === 'diagnostic';
// A lock that only belongs to a plug ("child lock") is not a security device: HA files it as a configuration entity.
// Plain on/off things ("Cuisine" as a light and as a plug) can be the same thing seen twice; a thermostat or a shutter is another family.
const SWITCHABLE = ['light', 'switch', 'input_boolean', 'fan', 'humidifier'];
const familyOf = domain => SWITCHABLE.includes(domain) ? 'switchable' : domain;
const isChildLock = e => e?.entity_category === 'config' || e?.translation_key === 'child_lock';
const SENSOR_CLASSES = {temperature: 'température', humidity: 'humidité'};
const PRIORITY = Object.fromEntries(['light', 'switch', 'fan', 'cover', 'media_player', 'scene', 'sensor'].map((t, i) => [t, i]));
// Technical settings that HA exposes as plain switches (no entity_category).
const TECHNICAL = /(ne pas d[ée]ranger|do not disturb|m[ée]langer|r[ée]p[ée]ter|shuffle|repeat|privacy|patrol|detection|d[ée]tection|capteur|presence|pr[ée]sence|notification|firmware|reboot|tracking|track\b|amazon kids|ascending|night mode|monitoring|focus mode|diagnos|calibrat)/i;

// ---------------------------------------------------------------- pure proposal logic
const words = s => normalize(s).split(' ').filter(Boolean);
const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const slug = entityId => entityId.replace('.', '_');
const dropArticle = s => s.replace(/^(?:(?:la|le|les|un|une)\s+|l['’]\s*)/i, '').trim();

// A word that names a whole family ("chauffage", "volet"): never an alias of one device, it would aim "éteins le chauffage" at a single zone.
const GENERIC_WORDS = new Set(['chauffage', 'thermostat', 'radiateur', 'clim', 'climatisation', 'climatiseur', 'lumiere', 'eclairage', 'lampe', 'ampoule', 'musique', 'enceinte', 'aspirateur',
  'volet', 'store', 'prise', 'ventilateur', 'tele', 'television', 'humidificateur', 'interrupteur', 'lecteur', 'scene', 'script', 'bouton', 'capteur', 'radio', 'barre de son',
  ...Object.values(FAMILIES).map(f => normalize(f.label))]);
const isGeneric = f => { const n = normalize(dropArticle(f)); return GENERIC_WORDS.has(n) || (n.endsWith('s') && GENERIC_WORDS.has(n.slice(0, -1))); };

// Technical identifiers HA puts in device names and makers: an IP or MAC address, a hexadecimal id, a code made mostly of digits, "Unknown manufacturer".
export function isNoiseName(f) {
  const t = clean(f);
  if (!t) return true;
  if (/^unknown(?:\s+manufacturer)?$/i.test(t)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(t)) return true;                              // IPv4
  if (/^\[?[0-9a-f]*(?::[0-9a-f]*){2,}\]?(?:%\w+)?$/i.test(t)) return true;                  // IPv6 and MAC with ":"
  if (/^[0-9a-f]{2}(?:[-.][0-9a-f]{2}){5}$/i.test(t)) return true;                               // MAC with "-" or "."
  const compact = t.replace(/[\s\-_.:]/g, '');
  if (/^[0-9a-f]{6,}$/i.test(compact) && /\d/.test(compact)) return true;                        // hexadecimal id
  const digits = (compact.match(/\d/g) ?? []).length, letters = (compact.match(/\p{L}/gu) ?? []).length;
  return digits >= 3 && digits > letters;                                                         // "NPX542-180"
}

// Remove the room words from a name ("Salle de bain Plafonnier" -> "Plafonnier").
function withoutRoom(name, room) {
  if (!room) return name;
  const rw = words(room), parts = name.split(/[\s-]+/).filter(Boolean), ns = parts.map(p => normalize(p));
  for (let i = 0; i + rw.length <= ns.length; i++) {
    if (rw.every((w, k) => ns[i + k] === w)) return parts.slice(0, i).concat(parts.slice(i + rw.length)).join(' ');
  }
  return name;
}

/** Class of a cover: live state first, then the registry (a restored, unavailable cover has no class in its state). null = unknown. */
export const coverClass = (attributes, entry) => attributes?.device_class ?? entry?.device_class ?? entry?.original_device_class ?? null;
export const UNKNOWN_COVER_NOTE = 'sensible : classe du cover inconnue, à valider à la main';

export const SENSITIVE_NAME_NOTE = 'sensible : nom ou identifiant d’accès/sécurité, à valider à la main';

/**
 * Why a scene, switch or cover must not be controlled without a human decision (SECURITY §6): an access/security word in its name
 * or id, or a scene that acts on a sensitive member. Returns a reason, or null.
 */
export function sensitivityOf(domain, id, name, attributes, byEntity, clsOf = e => byEntity.get(e)?.attributes?.device_class ?? null, aliases = []) {
  if (domain === 'cover') { const cls = clsOf(id, attributes); if (!cls) return UNKNOWN_COVER_NOTE; if (SENSITIVE_COVER_CLASSES.includes(cls)) return 'sensible : cover ' + cls; }
  if (domain === 'scene') {
    const member = (Array.isArray(attributes?.entity_id) ? attributes.entity_id : []).find(m => {
      const md = String(m).split('.')[0], ms = byEntity.get(m);
      return SENSITIVE_DOMAINS.includes(md) || (md === 'cover' && (!ms || !clsOf(m) || SENSITIVE_COVER_CLASSES.includes(clsOf(m)) || isSensitiveText(m, ms.attributes?.friendly_name))) || (md === 'switch' && isSensitiveText(m, ms?.attributes?.friendly_name));
    });
    if (member) return 'sensible : la scène agit sur ' + member + ', à valider à la main';
  }
  if (NAME_CHECKED.includes(domain) && isSensitiveText(name, id, ...aliases)) return SENSITIVE_NAME_NOTE;   // the aliases too: "la porte" said for a switch
  return null;
}

/**
 * Classify the HA inventory against the devices already known. Pure, never throws on content.
 * `existing.devices` are the owner's devices (their refs, names and aliases are reserved); `skipRefs` are entities the owner set aside.
 * Returns the proposed new devices (doubtful ones carry `review` and control:false), the excluded entities with their reason, and the conflicts.
 */
export function proposeDevices({states, entities = [], devices = [], areas = [], existing = null, skipRefs = null, exposed = null, haAliases = {}, voiceAllowed = new Set()}) {
  // `exposed` (a Set of entity ids): the owner chose what Assist sees (lot C1). Only those entities are candidates, in every control family
  // of the table, and the technical filters (hidden, category, technical switch) are left to the owner's choice. Without it: the 0.6.0 rules.
  const sensitiveDomains = exposed ? FAMILY_SENSITIVE : SENSITIVE_DOMAINS, controlDomains = exposed ? CONTROL_DOMAINS_ALL : CONTROL_DOMAINS;
  const reg = new Map(entities.map(e => [e.entity_id, e]));
  const dev = new Map(devices.map(d => [d.id, d]));
  const areaName = new Map(areas.map(a => [a.area_id, a.name]));
  const areaList = areas.map(a => ({name: a.name.toLowerCase(), key: words(a.name)})).sort((a, b) => b.key.length - a.key.length);
  const excluded = {};
  const exclude = (reason, entityId) => { (excluded[reason] ??= []).push(entityId); };

  // Devices that own a camera, lock, alarm or siren: nothing of theirs is imported.
  const sensitiveDevices = new Set();
  for (const s of states) if (sensitiveDomains.includes(s.entity_id.split('.')[0])) { const r = reg.get(s.entity_id); if (r?.device_id && !(s.entity_id.startsWith('lock.') && isChildLock(r))) sensitiveDevices.add(r.device_id); }

  const existingList = existing?.devices ?? [];
  const existingRefs = new Set(existingList.map(d => d.ref));
  const roomOf = (entity, name) => {
    const a = entity?.area_id ?? dev.get(entity?.device_id)?.area_id;
    if (a && areaName.has(a)) return areaName.get(a).toLowerCase();
    const nw = words(name);
    for (const ar of areaList) for (let i = 0; i + ar.key.length <= nw.length; i++) if (ar.key.every((w, k) => nw[i + k] === w)) return ar.name;
    return null;
  };

  // ---- 1. which entities become candidates
  const byEntity = new Map(states.map(s => [s.entity_id, s]));
  const clsOf = (id, attrs) => coverClass(attrs ?? byEntity.get(id)?.attributes, reg.get(id));
  const cands = [];
  for (const s of states) {
    const id = s.entity_id, domain = id.split('.')[0], e = reg.get(id), a = s.attributes ?? {};
    const name = clean(a.friendly_name || id);
    if (existingRefs.has(id)) { exclude('déjà dans devices.json', id); continue; }
    if (skipRefs?.has(id)) { exclude('écarté par le propriétaire (excluded)', id); continue; }
    if (exposed && !exposed.has(id)) { exclude('non exposée à Assist', id); continue; }
    if (sensitiveDomains.includes(domain)) { exclude('sensible (' + domain + ', SECURITY §6)', id); continue; }
    if (e?.device_id && sensitiveDevices.has(e.device_id)) { exclude('appareil de sécurité (caméra, alarme, serrure, sirène)', id); continue; }
    const isSensor = domain === 'sensor' && SENSOR_CLASSES[a.device_class];
    if (!controlDomains.includes(domain) && !isSensor) { exclude(domain === 'sensor' ? 'capteur hors température/humidité' : 'domaine non importé (' + domain + ')', id); continue; }
    const cls = domain === 'cover' ? coverClass(a, e) : a.device_class;
    if (domain === 'cover' && SENSITIVE_COVER_CLASSES.includes(cls)) { exclude('sensible (cover ' + cls + ')', id); continue; }
    if (e?.disabled_by) { exclude('désactivé', id); continue; }
    if (!exposed && e?.hidden_by) { exclude('caché', id); continue; }
    if (!exposed && e?.entity_category) { exclude('catégorie ' + e.entity_category, id); continue; }
    if (!exposed && domain === 'switch' && TECHNICAL.test(name + ' ' + id)) { exclude('réglage technique (switch)', id); continue; }
    const c = {entity: id, domain, name, room: roomOf(e, name), cls, restricted: Boolean(exposed) && needsAllow(domain, e), unavailable: s.state === 'unavailable' || Boolean(a.restored)};
    if (exposed) {   // what HA knows about this entity: the aliases the owner wrote, the device name, the maker ("Dyson")
      const dv = dev.get(e?.device_id);
      c.haAliases = haAliases[id] ?? [];
      c.deviceName = clean(dv?.name_by_user || dv?.name);
      c.maker = clean(dv?.manufacturer);
    }
    // Access/security words in the name or id, and scenes that act on a sensitive member: a human decides (SECURITY §6).
    const why = sensitivityOf(domain, id, name, a, byEntity, clsOf, [...(c.haAliases ?? []), c.deviceName, c.maker].filter(Boolean));
    if (why) c.sensitive = why;
    cands.push(c);
  }
  cands.sort((x, y) => PRIORITY[x.domain] - PRIORITY[y.domain] || x.entity.localeCompare(y.entity));

  // ---- 2. identity: names and ids must be unique once normalised (the engine refuses anything else)
  const existingKeys = d => new Set([d.id, d.name, ...d.aliases].map(canon));
  const exKeys = existingList.map(d => ({d, keys: existingKeys(d)}));
  const owners = new Map();   // canon(id|name) -> owner id
  for (const {d, keys} of exKeys) for (const k of keys) owners.set(k, d.id);
  const sameRoom = (a, b) => (a ?? null) === (b ?? null);
  const conflicts = [], seen = new Map();   // seen: canon(name)|room -> first new device
  for (const c of cands) {
    c.id = slug(c.entity);
    const k = canon(c.name);   // a duplicate is a device of the same family: a light and a thermostat with the same name are two devices
    const ex = exKeys.find(x => x.keys.has(k) && sameRoom(x.d.room, c.room) && familyOf(x.d.type) === familyOf(c.domain));
    const prev = seen.get(k + '|' + (c.room ?? '') + '|' + familyOf(c.domain));
    if (c.sensitive) c.review = c.sensitive;
    else if (ex || prev) {
      c.review = 'doublon probable de ' + (ex ? ex.d.id : prev.id);
      conflicts.push({kind: 'doublon', id: c.id, of: ex ? ex.d.id : prev.id, name: c.name, room: c.room});
    } else seen.set(k + '|' + (c.room ?? '') + '|' + familyOf(c.domain), c);
  }
  const live = cands.filter(c => !c.review);
  const nameCount = new Map();
  for (const c of live) nameCount.set(canon(c.name), (nameCount.get(canon(c.name)) ?? 0) + 1);
  for (const c of live) {
    c.displayName = c.name;
    if ((nameCount.get(canon(c.name)) > 1 || owners.has(canon(c.name))) && c.room && !words(c.name).join(' ').includes(words(c.room).join(' '))) c.displayName = c.name + ' ' + c.room;
  }
  for (const c of cands) {
    if (c.review) c.displayName = c.name + ' (' + c.entity + ')';
    owners.set(canon(c.id), c.id);
  }
  // Last resort: any name still colliding gets its entity id.
  const taken = new Map();
  const famOf = new Map([...exKeys.map(x => [x.d.id, familyOf(x.d.type)]), ...cands.map(c => [c.id, familyOf(c.domain)])]);
  for (const c of cands) {
    let k = canon(c.displayName);
    // A rename is for a collision inside one family: a light "Lumières entrée" and a thermostat "Entrée" share a canon but are told apart by the family word.
    const sameFam = o => famOf.get(o) === familyOf(c.domain);
    if ((owners.has(k) && owners.get(k) !== c.id && sameFam(owners.get(k))) || (taken.has(k) && taken.get(k) !== c.id && sameFam(taken.get(k))) || !k) { c.displayName = c.name + ' (' + c.entity + ')'; k = canon(c.displayName); }
    taken.set(k, c.id); owners.set(k, c.id);
  }

  // ---- 3. aliases: only the ones nobody else claims
  const claimers = new Map();   // canon alias -> set of owners (existing devices and live candidates)
  const claim = (k, id) => { if (!claimers.has(k)) claimers.set(k, new Set()); claimers.get(k).add(id); };
  for (const {d, keys} of exKeys) for (const k of keys) claim(k, d.id);
  const forms = c => {
    const out = [c.displayName, c.name, ...(c.haAliases ?? [])];
    const derived = [];   // words HA did not give as a name or an alias: dropped when generic or technical
    const takesCommands = c.domain !== 'sensor' && c.domain !== 'binary_sensor';   // a sensor adds no device-level word (device name, maker) that would take it from the device it belongs to
    if (takesCommands && c.deviceName && canon(c.deviceName) !== canon(c.name)) derived.push(c.deviceName);
    // "allume le dyson": only a device that takes commands carries the maker; a Dyson sensor beside a Dyson fan does not take the word from it.
    // Two commandable devices of the same maker claim it both, and the claim rules below drop it (never a guess).
    if (c.maker && canon(c.maker).length >= 3 && takesCommands) derived.push(c.maker);
    const bare = withoutRoom(c.name, c.room);
    if (bare && canon(bare)) { derived.push(bare); if (c.room) out.push(bare + ' ' + c.room); }
    const short = c.name.replace(/\s*\([^)]*\)/g, '').trim();
    if (short && short !== c.name) derived.push(short);
    if (c.domain === 'scene' || c.domain === 'script') { const p = bare.replace(/^(?:sc[eè]ne|script)\s+/i, ''); if (p) derived.push(p); }
    if (c.domain === 'sensor' && c.room) out.push(SENSOR_CLASSES[c.cls] + ' ' + c.room);
    out.push(...derived.filter(f => !isNoiseName(f) && !isGeneric(f)));
    return out.map(dropArticle).concat(out).map(clean).filter(f => canon(f));
  };
  for (const c of live) { c.forms = forms(c); for (const f of c.forms) claim(canon(f), c.id); }
  const droppedAliases = new Map();
  const sensorIds = new Set(live.filter(c => c.domain === 'sensor').map(c => c.id));   // read-only: two sensors may share a word, the question then asks which one
  const proposals = cands.map(c => {
    let aliases;
    if (c.review) aliases = [c.entity.replace(/[._]/g, ' ')];
    else {
      aliases = [];
      for (const f of c.forms) {
        const k = canon(f), others = [...claimers.get(k)].filter(o => o !== c.id && !(sensorIds.has(c.id) && sensorIds.has(o)));
        const isName = k === canon(c.displayName);   // a name always beats someone else's alias
        if (!isName && (others.length || (owners.has(k) && owners.get(k) !== c.id))) { droppedAliases.set(k, [...(droppedAliases.get(k) ?? []), c.id]); continue; }
        if (!aliases.some(a => canon(a) === k)) aliases.push(f);
      }
    }
    // A script or a button can do anything (open a lock): in the exposed mode it is read-only until the administrator allows it (voice-allow, page d'installation).
    const control = c.domain !== 'sensor' && !c.review && (!c.restricted || voiceAllowed.has(c.entity));
    const d = {id: c.id, name: c.displayName, type: c.domain};
    if (c.room) d.room = c.room;
    if (c.domain === 'cover' && c.cls) d.coverClass = c.cls;
    d.aliases = aliases;
    const act = ACTIVATE_TYPES.includes(c.domain), prs = PRESS_TYPES.includes(c.domain);
    d.capabilities = act ? ['activate'] : prs ? ['press'] : c.domain === 'sensor' ? ['read'] : ['on_off', 'read'];
    d.permissions = {read: !act && !prs, control};
    d.connector = 'ha'; d.ref = c.entity;
    if (c.review) d.review = c.review;
    if (c.unavailable) d.note = 'indisponible à l’import, appareil hors ligne ou entité restaurée';
    return d;
  });
  for (const [alias, ids] of droppedAliases) {
    const holders = [...new Set([...(claimers.get(alias) ?? []), ...ids])];
    if (holders.length > 1) conflicts.push({kind: 'alias', alias, holders});
  }
  return {added: proposals, excluded, conflicts};
}

// ---------------------------------------------------------------- automatic synchronisation (ADR 0007)
const keysOf = d => [d.id, d.name, ...d.aliases].map(canon).filter(Boolean);

/**
 * The active device list = the owner's settings (`overrides`, normalised devices from devices.json) merged with what HA offers now.
 * Pure: the same inventory always gives the same list. Never throws on content, except loadDevices on the final list
 * (an empty or invalid result), which the caller treats as "keep the last valid list".
 *
 * Rules (the owner always wins):
 *  - An override whose entity exists keeps its id, name, aliases, permissions and `loxone`. The HA friendly name is added as an alias
 *    when it is not one of its names yet and nobody else owns it.
 *  - An entity_id renamed in HA is followed through its registry id (`registryId` pinned in devices.json, or learned from `known`
 *    during an earlier synchronisation of this process). Without that identity the device is unavailable.
 *  - An override whose entity is gone (no state, not in the registry or disabled) leaves the list; it returns with the entity.
 *  - A new entity follows the import rules (sensitive excluded, probable duplicate: control:false, otherwise usable), unless the
 *    owner listed it in `excluded`.
 *  - An access/security name or class on an override (renamed in HA) turns control off, unless allowSensitive:true.
 *  - Alias conflicts: the alias leaves the newcomer. A newcomer whose id or name collides is skipped. Overrides come first when
 *    the list is longer than `max`.
 *
 * @returns {{devices, unavailable, followed, added, aliasesAdded, downgraded, skipped, truncated, known}}
 */
export function computeActive({overrides, excluded = [], inventory, known = new Map(), max = MAX_DEVICES, source = 'devices_json', voiceAllowed = new Set()}) {
  const {states = [], entities = [], devices = [], areas = [], exposure = null, aliases: haAliases = {}} = inventory;
  // source 'exposed' (lot C1): the entities exposed to Assist are the catalogue; without the exposure list nothing can be said, so the caller keeps the last list.
  if (source === 'exposed' && !exposure) throw Object.assign(Error('exposition à Assist illisible'), {name: 'ConnectorError'});
  const byEntity = new Map(states.map(s => [s.entity_id, s]));
  const regByRef = new Map(entities.map(e => [e.entity_id, e]));
  const regById = new Map(entities.filter(e => e.id).map(e => [e.id, e]));
  const nextKnown = new Map(known);
  const clsOf = (id, attrs) => coverClass(attrs ?? byEntity.get(id)?.attributes, regByRef.get(id));
  // The HA area of an entity (its own, else its device's), lower case: the room of an override that does not name one. Registry data only, no I/O.
  const areaNames = new Map(areas.map(a => [a.area_id, a.name])), devById = new Map(devices.map(x => [x.id, x]));
  const areaOf = ref => { const e = regByRef.get(ref), a = e?.area_id ?? devById.get(e?.device_id)?.area_id; return a && areaNames.has(a) ? String(areaNames.get(a)).toLowerCase() : null; };
  // A registry entry without a state is an entity HA has not loaded yet (restart): it still exists unless disabled.
  const exists = ref => byEntity.has(ref) || (regByRef.has(ref) && !regByRef.get(ref).disabled_by);
  const domainOf = ref => ref.slice(0, ref.indexOf('.'));
  function resolve(ref, pinned) {
    const id = pinned ?? known.get(ref), e = id ? regById.get(id) : null;
    // Registry identity first: the entity may have been renamed, and its old entity_id given to another entity.
    if (e && domainOf(e.entity_id) === domainOf(ref) && exists(e.entity_id)) { nextKnown.set(ref, id); return {ref: e.entity_id, from: e.entity_id === ref ? null : ref}; }
    if (exists(ref)) { const rid = regByRef.get(ref)?.id; if (rid) nextKnown.set(ref, rid); return {ref, from: null}; }
    return null;
  }

  // 1. The owner's devices. All of them reserve their names, even those that are unavailable now.
  const owners = new Map(), famById = new Map(overrides.map(o => [o.id, familyOf(o.type)]));   // famById: a light and a thermostat may share a name, two lights may not
  for (const o of overrides) for (const k of keysOf(o)) owners.set(k, o.id);
  const active = [], unavailable = [], followed = [], aliasesAdded = [], downgraded = [], taken = new Set();
  for (const o of overrides) {
    // A device of another connector (the Loxone alarm) has nothing to do with the HA inventory: it stays as the owner wrote it.
    if (o.connector !== 'ha') { active.push({...o, aliases: [...o.aliases], permissions: {...o.permissions}}); continue; }
    const r = resolve(o.ref, o.registryId);
    if (!r || taken.has(r.ref)) { unavailable.push(o.id); continue; }
    taken.add(r.ref);
    const a = byEntity.get(r.ref)?.attributes ?? {}, haName = clean(a.friendly_name);
    const d = {...o, aliases: [...o.aliases], permissions: {...o.permissions}, ref: r.ref};
    if (r.from) followed.push({id: o.id, from: r.from, to: r.ref});
    if (!d.room) { const ar = areaOf(r.ref); if (ar) d.room = ar.slice(0, 60); }   // group phrases ("les lumières du salon") need the room
    if (d.type === 'cover') { const cc = clsOf(r.ref); if (cc) d.coverClass = cc; }   // the live class wins over the file
    const k = canon(haName);
    if (k && !keysOf(d).includes(k) && !owners.has(k)) { d.aliases.push(haName); owners.set(k, d.id); aliasesAdded.push({id: d.id, alias: haName}); }
    if (source === 'exposed') for (const al of haAliases[r.ref] ?? []) {   // the aliases the owner wrote in HA join the override, when nobody owns them
      const ka = canon(al);
      if (ka && !keysOf(d).includes(ka) && !owners.has(ka)) { d.aliases.push(clean(al)); owners.set(ka, d.id); aliasesAdded.push({id: d.id, alias: clean(al)}); }
    }
    if (d.permissions.control && d.allowSensitive !== true) {
      const why = sensitivityOf(d.type, r.ref, haName, a, byEntity, clsOf, d.aliases);
      if (why) { d.permissions = {...d.permissions, control: false}; downgraded.push({id: d.id, reason: why}); }
    }
    active.push(d);
  }

  // 2. Entities the owner set aside stay aside, even renamed.
  const skip = new Set();
  for (const ref of excluded) {
    if (!ref.includes('.')) { const e = regById.get(ref); if (e) skip.add(e.entity_id); continue; }   // a registry id: survives a rename and a restart
    skip.add(ref); const r = resolve(ref, null); if (r) skip.add(r.ref);
  }

  // 3. New entities, classified like the import does. Every override reserves its names (its own, and those it gained above).
  const current = new Map(active.map(d => [d.id, d]));
  const reserved = overrides.map(o => current.get(o.id) ?? o);
  const proposal = proposeDevices({states, entities, devices, areas, existing: {devices: reserved}, skipRefs: skip, ...(source === 'exposed' ? {exposed: exposure, haAliases, voiceAllowed} : {})});
  const ids = new Set(overrides.map(o => o.id)), added = [], skipped = [], sensorAlias = new Map();   // alias key -> 'sensor' while only sensors hold it
  for (const p of proposal.added) {
    const own = [...new Set([canon(p.id), canon(p.name)])];
    if (ids.has(p.id) || own.some(k => !k || (owners.has(k) && famById.get(owners.get(k)) === familyOf(p.type)))) { skipped.push({ref: p.ref, why: 'nom ou identifiant déjà pris'}); continue; }
    const aliases = p.aliases.filter(x => { const k = canon(x); return k && (!owners.has(k) || (p.type === 'sensor' && sensorAlias.get(k) === 'sensor')) && !own.includes(k); });
    const seen = new Set(), unique = aliases.filter(x => { const k = canon(x); if (seen.has(k)) return false; seen.add(k); return true; });
    const d = {...p, aliases: unique.length ? unique : [p.name]};
    delete d.review; delete d.note;
    try { loadDevices({version: 2, devices: [d]}, {connector: 'ha'}); } catch (e) { skipped.push({ref: p.ref, why: e.message}); continue; }
    ids.add(d.id); famById.set(d.id, familyOf(d.type)); for (const k of own) owners.set(k, d.id);
    for (const k of unique.map(canon)) { if (d.type === 'sensor' && (!owners.has(k) || sensorAlias.get(k) === 'sensor')) sensorAlias.set(k, 'sensor'); if (!owners.has(k)) owners.set(k, d.id); }
    added.push(d);
  }
  const room = Math.max(0, max - active.length), truncated = Math.max(0, added.length - room);
  const newcomers = added.slice(0, room);
  // Names and aliases that Talkaz derived itself (room added to a name, "nom + pièce") may collide between two new devices of different families
  // ("Living room" as a thermostat and as a fan, both in "Salon"). A derived word never sinks the whole list: it is withdrawn from the new devices.
  // An alias the owner wrote (devices.json, alias HA) stays strict: loadDevices still throws when it collides.
  const fresh = new Map(newcomers.map(d => [d.id, d]));
  let finalList;
  for (let guard = 0; ; guard++) {
    try { finalList = loadDevices({version: 2, devices: [...active, ...newcomers]}, {connector: 'ha', allowEmpty: source === 'exposed'}); break; }
    catch (e) {
      const cf = e.conflict, mine = cf ? cf.ids.map(i => fresh.get(i)).filter(Boolean) : [];
      if (!mine.length || guard > 2 * newcomers.length + 10) throw e;
      const fixed = d => canon(d.id) === cf.alias || canon(d.name) === cf.alias;   // the key is its id or its name: the device keeps it
      const keepers = cf.ids.filter(i => !fresh.has(i) || fixed(fresh.get(i)));   // owner devices, or new devices whose name it is
      for (const d of mine) {
        const before = d.aliases.length;
        d.aliases = d.aliases.filter(x => canon(x) !== cf.alias);
        if (!d.aliases.length) d.aliases = [d.name];
        // Two new devices share the same name: the second one takes its entity id as a suffix.
        if (keepers.length > 1 && fixed(d) && d !== fresh.get(keepers.find(i => fresh.has(i)))) { d.name = d.name + ' (' + d.ref + ')'; d.aliases = d.aliases.filter(x => canon(x) !== canon(d.name)).concat(d.name); }
        else if (!fixed(d) && d.aliases.length === before && !keepers.length) throw e;
      }
    }
  }
  const commandable = new Set(finalList.filter(d => d.connector === 'ha' && d.permissions.control).map(d => d.ref));
  const fixed = new Set(overrides.map(o => o.ref));   // devices.json decides for these: the switch of the page does not apply
  const voice = exposure ? [...exposure].filter(id => { const dm = id.slice(0, id.indexOf('.')); return CONTROL_DOMAINS_ALL.includes(dm) && needsAllow(dm, regByRef.get(id)); }).sort().map(id => ({entity: id, name: clean(byEntity.get(id)?.attributes?.friendly_name || id).slice(0, 60),
    type: id.slice(0, id.indexOf('.')), allowed: commandable.has(id), fixed: fixed.has(id)})) : [];
  // Names HA's Assist would answer to but that the owner kept away from the voice: entities set aside in devices.json (`excluded`). Used to keep the fallback away from them.
  const blocked = [...skip].filter(ref => byEntity.has(ref)).flatMap(ref => [clean(byEntity.get(ref).attributes?.friendly_name), ...(haAliases[ref] ?? [])]).filter(Boolean).map(x => x.slice(0, 60)).slice(0, 200);
  // A house that exposes nothing yet has an empty list (source 'exposed'); the 0.6.0 rules keep refusing an empty result.
  return {devices: finalList, unavailable, followed, added: newcomers.map(d => d.id),
    aliasesAdded, downgraded, skipped, truncated, known: nextKnown, exposure: exposure ? 'known' : 'unknown', sensitiveExposed: sensitiveExposed(exposure, byEntity, regByRef, {haAliases, commandable}), voice, blocked};
}

/** Counts of what changed between two normalised lists (by id): added, removed, renamed (name, aliases or ref changed). */
export function diffDevices(prev, next) {
  const before = new Map(prev.map(d => [d.id, d])), after = new Map(next.map(d => [d.id, d]));
  const added = next.filter(d => !before.has(d.id)).map(d => d.id), removed = prev.filter(d => !after.has(d.id)).map(d => d.id);
  const renamed = next.filter(d => { const o = before.get(d.id); return o && (o.name !== d.name || o.ref !== d.ref || o.aliases.join('\u0000') !== d.aliases.join('\u0000')); }).map(d => d.id);
  const control = next.filter(d => { const o = before.get(d.id); return o && o.permissions.control !== d.permissions.control; }).map(d => d.id);
  return {added, removed, renamed, control};
}

/**
 * Entities exposed to Assist that belong to a sensitive family: lock, alarm panel, valve, water heater, camera, siren, or a cover of class garage,
 * door or gate. Home Assistant could command them without the Talkaz confirmation, so the Assist fallback stays off while one exists (lot C3).
 * @returns {{entity: string, name: string, family: string}[]} sorted by entity id
 */
export function sensitiveExposed(exposure, byEntity, regByRef = new Map(), {haAliases = {}, commandable = null} = {}) {
  if (!exposure) return [];
  const out = [];
  for (const id of exposure) {
    // An entity with no state, disabled or removed (still exposed in HA's list) does nothing: Assist cannot run it, it no longer cuts the fallback.
    // A restored entity (a lock after a restart of HA) stays sensitive: it comes back to life as soon as its integration loads.
    if (!byEntity.has(id) || regByRef.get(id)?.disabled_by) continue;
    const domain = id.slice(0, id.indexOf('.')), st = byEntity.get(id), a = st?.attributes, cls = coverClass(a, regByRef.get(id));
    const wording = isSensitiveText(a?.friendly_name, id, ...(haAliases[id] ?? []));   // an access word in the name or in an alias HA knows
    // A cover of an unknown class counts as sensitive too (the class is read again at every synchronisation): it may be a garage door.
    // A script or a button that the voice does not run (not allowed) is sensitive: Assist could run it, and it can do anything.
    // A switch with an access word ("portail") is the relay of a gate.
    const family = FAMILY_SENSITIVE.includes(domain) ? domain
      : domain === 'cover' && !cls ? 'cover classe inconnue'
      : domain === 'cover' && SENSITIVE_COVER_CLASSES.includes(cls) ? 'cover ' + cls
      : domain === 'cover' && wording ? 'cover nom sensible'
      : NEEDS_ALLOW.includes(domain) && !(commandable?.has(id)) ? domain + ' non autorisé'
      : domain === 'switch' && wording ? 'switch nom sensible'
      : null;
    if (family) out.push({entity: id, name: clean(a?.friendly_name || regByRef.get(id)?.name || regByRef.get(id)?.original_name || id).slice(0, 60), family});
  }
  return out.sort((a, b) => a.entity.localeCompare(b.entity));
}
