// Read-only watcher: follows the states of one Loxone control (and its sub-controls).
import {createLoxoneClient, LoxoneError} from './ws-client.mjs';

export const LIGHT_TYPES = new Set(['LightControllerV2', 'LightController', 'Switch', 'Dimmer', 'EIBDimmer', 'ColorPickerV2', 'LightsceneRGB', 'Lumitech']);
const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

// Flat list of controls and sub-controls with their room, states and parent.
export function flattenControls(structure) {
  const out = [];
  const roomName = id => structure.rooms?.[id]?.name ?? '';
  for (const [uuid, c] of Object.entries(structure.controls ?? {})) {
    const room = roomName(c.room);
    out.push({uuid, uuidAction: c.uuidAction, name: c.name, type: c.type, room, states: c.states ?? {}, parent: null, details: c.details});
    for (const [subId, s] of Object.entries(c.subControls ?? {}))
      out.push({uuid: subId, uuidAction: s.uuidAction, name: s.name, type: s.type, room: roomName(s.room) || room, states: s.states ?? {}, parent: uuid});
  }
  return out;
}

// By uuid, uuidAction, exact name ("Chambre Lumière" or "name") or "room name" / "room / name". Ambiguity throws.
export function findControl(structure, query) {
  const q = norm(query), all = flattenControls(structure).filter(c => !c.parent);
  let hits = all.filter(c => norm(c.uuid) === q || norm(c.uuidAction) === q);
  if (!hits.length) hits = all.filter(c => norm(c.name) === q || norm(`${c.room} ${c.name}`) === q || norm(`${c.room} / ${c.name}`) === q);
  if (!hits.length) hits = all.filter(c => LIGHT_TYPES.has(c.type) && (norm(c.name).includes(q) || norm(`${c.room} ${c.name}`).includes(q)));
  if (hits.length !== 1) throw Error(hits.length ? `Plusieurs contrôles correspondent : ${hits.map(h => `${h.room}/${h.name} (${h.uuidAction})`).join(', ')}` : `Aucun contrôle ne correspond à « ${query} »`);
  return hits[0];
}

// uuid of each state -> {uuid, nomEtat, source}; includes the sub-controls of the chosen control.
export function stateMap(structure, control) {
  const map = new Map();
  for (const c of flattenControls(structure).filter(c => c.uuid === control.uuid || c.parent === control.uuid))
    for (const [nomEtat, ids] of Object.entries(c.states))
      for (const id of [].concat(ids)) if (typeof id === 'string') map.set(id.toLowerCase(), {nomEtat: c.parent ? `${c.name}.${nomEtat}` : nomEtat, control: c.name});
  return map;
}

// createLoxoneWatcher({host, user, password, target, onEvent, onStructure, onError, clientUuid})
// onError(err): connection-level error (e.g. Miniserver out of service); the client closes itself.
// onEvent({t, uuid, nomEtat, valeur, initial}); t = ms since epoch with decimals, taken when the frame arrives.
export function createLoxoneWatcher({host, user, password, target, onEvent, onStructure, onError, clientUuid, client: given, info}) {
  const client = given ?? createLoxoneClient({host, user, password, clientUuid, info});
  let map = null;
  const seen = new Set();
  const emit = (uuid, valeur, t) => {
    const s = map?.get(uuid); if (!s) return;
    const initial = !seen.has(uuid); seen.add(uuid);
    onEvent({t, uuid, nomEtat: s.nomEtat, valeur, initial});
  };
  client.on('valueState', e => emit(e.uuid, e.value, e.t));
  client.on('error', e => onError?.(e));
  client.on('textState', e => emit(e.uuid, e.text, e.t));
  return {
    client,
    // Connects, resolves the target, then subscribes. Returns {control, states}.
    async start() {
      await client.connect();
      try {
        const structure = await client.getStructure();
        await onStructure?.(structure);
        const control = findControl(structure, target);
        map = stateMap(structure, control);
        await client.enableStatusUpdates();
        return {control: {name: control.name, room: control.room, type: control.type, uuidAction: control.uuidAction}, states: [...map].map(([uuid, s]) => ({uuid, nomEtat: s.nomEtat}))};
      } catch (e) { await client.close(); throw e; }
    },
    stop: () => client.close()
  };
}
export {LoxoneError};
