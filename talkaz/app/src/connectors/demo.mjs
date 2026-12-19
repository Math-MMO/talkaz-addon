// Simulated connector: in-memory state, optional delayed state feedback.
import {StateCache} from './state-cache.mjs';
import {ConnectorError} from './errors.mjs';
import {ON_OFF_TYPES, ACTIVATE_TYPES, PRESS_TYPES} from '../core/devices.mjs';
import {serviceFor} from '../core/families.mjs';

export function create({confirmDelayMs = 0} = {}) {
  const cache = new StateCache();
  const switchable = new Set(), scenes = new Set(), types = new Map();
  const timers = new Set();
  let since = new Date().toISOString();
  const r1 = x => Math.round(x * 10) / 10;
  return {
    name: 'demo',
    async start(devices) {
      for (const d of devices) {
        if (d.connector !== 'demo') continue;   // the alarm belongs to Loxone
        if (ON_OFF_TYPES.includes(d.type)) switchable.add(d.ref);
        types.set(d.ref, d.type);
        if (ACTIVATE_TYPES.includes(d.type) || PRESS_TYPES.includes(d.type)) scenes.add(d.ref);
        else cache.set(d.ref, ON_OFF_TYPES.includes(d.type) || d.type === 'binary_sensor' ? 'off' : '24.5', d.type === 'sensor' || d.type === 'climate' ? '°C' : null, 'sim');
      }
      since = new Date().toISOString();
    },
    async stop() { for (const t of timers) clearTimeout(t); timers.clear(); cache.cancelAll(); },
    status() { return {connected: true, transport: 'sim', lastError: null, since}; },
    getState(ref) { const s = cache.get(ref); return s && {...s, source: 'sim'}; },
    async readState(ref) { const s = this.getState(ref); if (!s) throw new ConnectorError('Appareil inconnu'); return s; },
    async execute(ref, action, value) {
      const t0 = performance.now();
      if (['activate', 'press'].includes(action) && scenes.has(ref)) return {ackMs: r1(performance.now() - t0)};   // a scene, a script or a button has no state
      // Other operations of the families table (stop, play, pause, dock, temperature, volume): accepted, nothing to simulate.
      if (!['on', 'off'].includes(action) && switchable.has(ref) && serviceFor(types.get(ref), action, value)) return {ackMs: r1(performance.now() - t0)};
      if (!['on', 'off'].includes(action) || !switchable.has(ref)) throw new ConnectorError('Action refusée');
      if (confirmDelayMs > 0) {
        const t = setTimeout(() => { timers.delete(t); cache.set(ref, action, null, 'sim'); }, confirmDelayMs);
        t.unref(); timers.add(t);
      } else cache.set(ref, action, null, 'sim');
      return {ackMs: r1(performance.now() - t0)};
    },
    async readAttributes(ref) { return {state: cache.get(ref)?.value ?? 'unknown', attributes: {}}; },
    waitForState(ref, value, timeoutMs) { return cache.waitFor(ref, value, timeoutMs); }
  };
}
