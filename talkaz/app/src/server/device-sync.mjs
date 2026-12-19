// Automatic device synchronisation with Home Assistant (ADR 0007).
// The owner's file (devices.json) stays the source of the owner's settings and is never written. The active list is
// computed from it and from the HA inventory: at startup (first snapshot), then after every registry change (debounced).
// A failed synchronisation keeps the last valid list. Nothing here runs on the command path: a command only reads the list.
import {computeActive, diffDevices} from '../connectors/ha-sync.mjs';
import {MAX_DEVICES} from '../core/devices.mjs';

const sameList = (a, b) => a.length === b.length && JSON.stringify(a) === JSON.stringify(b);

/**
 * @param {object} o
 * @param {object} o.connector     needs inventory(), setDevices(list), subscribeChanges(cb)
 * @param {Array}  o.overrides     the owner's devices (normalised, from devices.json)
 * @param {string[]} [o.excluded]  entities the owner set aside
 * @param {Function} o.apply       (list) => void, synchronous: swaps the active list everywhere (atomic for the callers)
 * @param {'exposed'|'devices_json'} [o.source]  'exposed': the entities exposed to Assist are the catalogue (lot C1). 'devices_json': the 0.6.0 rules.
 * @param {Function} [o.voiceAllowed] () => Set of the script and button entities the administrator allowed to the voice
 * @param {number} [o.refreshMs]  with the exposure watched: one more run after this time without any run (the age check below needs a recent read)
 * @param {number} [o.maxAgeMs]   the exposure read is stale after this time without a good run: the Assist fallback then reports 'unknown' (off)
 * @param {boolean} [o.watchExposure]  read the exposure even in devices_json mode: the Assist fallback needs to know about sensitive entities (lot C3)
 */
export function createDeviceSync({connector, overrides, excluded = [], apply, source = 'devices_json', watchExposure = false, voiceAllowed = () => new Set(), refreshMs = 300000, maxAgeMs = 600000, log = () => {}, now = Date.now, debounceMs = 2000, maxDebounceMs = 30000, retryMs = 600000, retryMinMs = Math.min(30000, retryMs), max = MAX_DEVICES}) {
  let active = overrides, known = new Map(), debounceTimer = null, retryTimer = null, firstEventAt = null, attempts = 0, running = null, again = false, stopped = false, unsubscribe = null, lastError = null;
  let assist = {exposure: null, sensitive: [], voice: [], blocked: [], at: null};   // what the last good inventory said about Assist, and when
  const status = {lastAt: null, added: 0, renamed: 0, removed: 0, total: overrides.length, unavailable: 0, error: null};

  // Two independent timers: events restart the quiet period (capped, so a constant stream cannot postpone forever);
  // the retry timer never replaces a nearer debounce, and any run cancels both.
  const clearTimers = () => { clearTimeout(debounceTimer); clearTimeout(retryTimer); debounceTimer = retryTimer = null; firstEventAt = null; };
  const fire = () => { clearTimers(); run(); };
  const schedule = ms => {
    if (stopped) return;
    clearTimeout(debounceTimer);
    const t = now(); firstEventAt ??= t;
    debounceTimer = setTimeout(fire, Math.max(0, Math.min(ms, firstEventAt + maxDebounceMs - t)));
    debounceTimer.unref?.();
  };
  // Retry: 30 s, then doubling up to retryMs.
  const scheduleRetry = () => {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(fire, Math.min(retryMs, retryMinMs * 2 ** Math.min(attempts++, 16)));
    retryTimer.unref?.();
  };

  // Without an event, a quiet house would never read the exposure again. One run every refreshMs keeps the read recent; older than maxAgeMs it counts as unknown.
  let refreshTimer = null;
  const scheduleRefresh = () => {
    if (stopped || !(source === 'exposed' || watchExposure)) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (!stopped) run(); }, refreshMs);
    refreshTimer.unref?.();
  };

  async function once() {
    let result;
    try {
      const inventory = await connector.inventory({exposure: source === 'exposed' || watchExposure, aliasRefs: source === 'exposed' ? overrides.filter(o => o.connector === 'ha').map(o => o.ref) : []});
      if (stopped) return;
      result = computeActive({overrides, excluded, inventory, known, max, source, voiceAllowed: voiceAllowed()});
    } catch (e) {
      if (stopped) return;
      // Keep the last valid list. Only a neutral message: the error text may come from the network layer.
      connector.setDevices(active);   // also releases the states held for the failed inventory
      assist = {...assist, exposure: 'unknown'};   // HA unreadable: we do not know what Assist sees any more. The fallback stays off until a good run.
      status.error = e?.name === 'ConnectorError' ? String(e.message).slice(0, 120) : 'liste invalide, dernière liste conservée';
      if (status.error !== lastError) log('Équipements : synchronisation impossible (' + status.error + '), liste précédente conservée');
      lastError = status.error;
      scheduleRetry();
      return;
    }
    if (stopped) return;
    lastError = null; status.error = null;
    known = result.known;
    assist = {exposure: result.exposure, sensitive: result.sensitiveExposed, voice: result.voice, blocked: result.blocked, at: now()};
    status.lastAt = new Date(now()).toISOString();
    status.unavailable = result.unavailable.length;
    const diff = diffDevices(active, result.devices);
    const changed = !sameList(active, result.devices);
    if (changed) {
      apply(result.devices);   // synchronous: connector allow-list, intent index, Loxone, catalogue, all at once
      active = result.devices;
    } else connector.setDevices(active);
    status.total = active.length;
    if (changed) {
      Object.assign(status, {added: diff.added.length, renamed: diff.renamed.length, removed: diff.removed.length});
      log('Équipements : ' + active.length + ' (+' + diff.added.length + ', ' + diff.renamed.length + ' renommé' + (diff.renamed.length > 1 ? 's' : '') + ', −' + diff.removed.length + ')'
        + (result.unavailable.length ? ', ' + result.unavailable.length + ' indisponible' + (result.unavailable.length > 1 ? 's' : '') : ''));
    }
    for (const f of result.followed) log('Équipements : ' + f.id + ' suit le nouvel identifiant HA (' + f.from + ' → ' + f.to + '). Mettre à jour devices.json.');
    for (const d of result.downgraded) if (changed) log('Équipements : ' + d.id + ' passe en lecture seule (' + d.reason + ')');
    if (result.truncated) log('Équipements : ' + result.truncated + ' équipement(s) ignoré(s), maximum ' + max + ' (vos réglages passent en premier)');
    if (changed && result.skipped.length) log('Équipements : ' + result.skipped.length + ' entité(s) ignorée(s) (nom ou identifiant déjà pris)');
    // Something is unavailable: HA may still be loading. Look again later, without waiting for an event.
    if (result.unavailable.length) scheduleRetry(); else attempts = 0;
    scheduleRefresh();
  }

  function run() {
    if (stopped) return Promise.resolve();
    if (running) { again = true; return running; }   // events during a run: one more run afterwards
    running = (async () => {
      try { clearTimers(); do { again = false; await once(); } while (again && !stopped); }
      catch (e) { log('Équipements : erreur interne de synchronisation (' + (e?.name ?? 'erreur') + ')'); }
      finally { running = null; }
    })();
    return running;
  }

  return {
    /** Hook the connector: first snapshot and reconnections run at once, registry events after a quiet period. */
    start() { unsubscribe = connector.subscribeChanges(kind => schedule(kind === 'ready' ? 0 : debounceMs)); },
    /** Synchronise now (tests, manual use). */
    run,
    /** What the last good inventory said about Assist: {exposure: 'known'|'unknown'|null (never read), sensitive: [{entity, name, family}]}. */
    assist() {
      const stale = assist.exposure === 'known' && now() - assist.at > maxAgeMs;
      return {exposure: stale ? 'unknown' : assist.exposure, sensitive: assist.sensitive.map(x => ({...x})), blocked: [...assist.blocked]};
    },
    /** Exposed scripts and buttons: [{entity, name, type, allowed, fixed}]. `fixed`: devices.json decides, the page cannot change it. */
    voice() { return assist.voice.map(x => ({...x})); },
    status() { const {error, ...rest} = status; return error ? {...rest, error} : {...rest}; },
    /** Stops at once and returns the promise of a run in flight, which the caller awaits after closing the connector. */
    stop() { stopped = true; clearTimers(); clearTimeout(refreshTimer); unsubscribe?.(); return running ?? Promise.resolve(); }
  };
}
