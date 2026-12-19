// Read-only Loxone observer: one persistent WebSocket that follows the controls referenced by devices.json
// (`loxone` field) and their sub-controls. For each command, arm() records t0 and waits for the first real
// state change seen by the Miniserver. It never sends a command (the client allow-list is read-only), never
// does network work on the command path, and a Loxone failure never affects a command.
// Secrets stay in the client closure: nothing here logs a password, a token or a uuid.
import {createLoxoneClient} from '../connectors/loxone/ws-client.mjs';
import {flattenControls, stateMap} from '../connectors/loxone/watcher.mjs';

const FATAL_CODES = new Set([401, 412, 4003, 'key-mismatch']);   // authentication refused / account blocked: never retry in a loop
// States that change on their own or carry configuration, not the light itself (names from the structure file).
export const DEFAULT_IGNORED_STATES = /^(presence\w*|daylight\w*|automaticConfig|moodList|favoriteMoods|additionalMoods|circuitNames|jLocked|prevMoods|moodOutputsVersion|min|max|step|sequence\w*)$/i;
const NOISE = 0.01;   // numeric differences below this are not changes
const r1 = x => Math.round(x * 10) / 10;
const epochNow = () => performance.timeOrigin + performance.now();

const INACTIVE = Object.freeze({
  start() {}, async stop() {}, arm: () => null, watch: () => null, setDevices() {},
  status: () => ({enabled: false, connected: false, controls: 0})
});

/**
 * @param {object} o
 * @param {{host,user,password}|null} o.credentials  null = inactive
 * @param {Array} o.devices                          normalised devices (those with `loxone` are observed)
 * @param {Function} [o.clientFactory]               () => client (createLoxoneClient shape); injectable for tests
 */
export function createLoxoneMonitor({
  credentials, devices, clientFactory, pin = null, log = () => {}, clock = epochNow,
  windowMs = 5000, settleMs = 3000, stableMs = 30000, ignoredStates = DEFAULT_IGNORED_STATES, reconnectMinMs = 1000, reconnectMaxMs = 60000, stopTimeoutMs = 3000
}) {
  let wanted = (devices ?? []).filter(d => d.loxone);
  if (!credentials || !wanted.length) return INACTIVE;
  const makeClient = clientFactory ?? (() => createLoxoneClient({host: credentials.host, user: credentials.user, password: credentials.password, info: 'habitat-voice-monitor', pin}));

  let stopped = false, connected = false, fatal = false, fatalCode = null, generation = 0, current = null, runPromise = null;
  let sleepTimer = null, wake = () => {}, dropNow = () => {};
  let byState = new Map();          // state uuid (lower case) -> [device ids]
  let tracked = new Set();          // device ids resolved to a control
  const last = new Map();           // state uuid -> last known value
  const armed = new Map();          // device id -> Set of pending arms
  const warned = new Set();         // unknown references: one warning per device
  const waiters = new Set();        // watch(): waits for a state to reach a value
  let baselineUntil = 0;
  let structure = null;             // last structure file, to re-resolve the controls when the device list changes

  const finish = (a, reason, loxState = null) => {
    if (a.over) return;
    a.over = true; clearTimeout(a.timer);
    armed.get(a.deviceId)?.delete(a);
    a.resolve({loxMs: a.loxMs, reason, loxState, loxOverlap: a.loxOverlap});
  };
  const releaseAll = reason => {
    for (const set of armed.values()) for (const a of [...set]) finish(a, reason);
    for (const w of [...waiters]) w.end(false, reason);
  };

  function onValue(gen, uuid, value, t) {
    if (gen !== generation) return;
    const owners = byState.get(String(uuid).toLowerCase()); if (!owners) return;
    const key = String(uuid).toLowerCase(), known = last.has(key), prev = last.get(key);
    const same = typeof value === 'number' && typeof prev === 'number' ? Math.abs(value - prev) < NOISE : prev === value;
    const changed = known ? !same : t >= baselineUntil;   // unseen state: its first value is a baseline for the first seconds
    last.set(key, value);
    for (const {id, state} of owners) for (const w of [...waiters]) if (w.deviceId === id && w.state === state && w.test(value)) w.end(true, 'seen');
    if (!changed) return;
    for (const {id, state} of owners) for (const a of [...(armed.get(id) ?? [])]) {
      if (t < a.t0) continue;
      a.loxMs = r1(t - a.t0); finish(a, 'seen', state);
    }
  }

  function resolveControls(structure) {
    const tops = flattenControls(structure).filter(c => !c.parent);
    byState = new Map(); tracked = new Set();
    for (const d of wanted) {
      const control = tops.find(c => String(c.uuidAction).toLowerCase() === d.loxone.toLowerCase());
      if (!control) { if (!warned.has(d.id)) { warned.add(d.id); log('Loxone : contrôle introuvable pour l’équipement ' + d.id + ' (ignoré)'); } continue; }
      let any = false;
      for (const [uuid, s] of stateMap(structure, control)) {
        if (ignoredStates.test(s.nomEtat.split('.').pop())) continue;
        any = true; (byState.get(uuid) ?? byState.set(uuid, []).get(uuid)).push({id: d.id, state: s.nomEtat});
      }
      if (any) tracked.add(d.id);
    }
  }

  const pause = ms => new Promise(r => { wake = r; sleepTimer = setTimeout(r, ms); sleepTimer.unref?.(); });
  const closeClient = async c => { try { await Promise.race([c.close(), new Promise(r => setTimeout(r, stopTimeoutMs).unref?.())]); } catch { /* already closed */ } };

  async function run() {
    let attempt = 0, failureLogged = false;
    while (!stopped && !fatal) {
      const gen = ++generation;
      let client = null;
      try {
        client = current = makeClient();
        const dropped = new Promise(r => { dropNow = r; });
        client.on('valueState', e => onValue(gen, e.uuid, e.value, e.t ?? clock()));
        client.on('textState', e => onValue(gen, e.uuid, e.text, e.t ?? clock()));
        client.on('close', code => { if (gen !== generation) return; if (FATAL_CODES.has(code)) { fatal = true; fatalCode = code; } dropNow(); });
        client.on('error', () => { if (gen !== generation) return; dropNow(); });
        await client.connect();
        structure = await client.getStructure();
        resolveControls(structure);
        last.clear();
        baselineUntil = clock() + settleMs;
        await client.enableStatusUpdates();
        if (stopped) break;
        connected = true; const upSince = clock();
        log('Loxone : écoute connectée (' + tracked.size + ' contrôle' + (tracked.size > 1 ? 's' : '') + ')');
        failureLogged = false;
        await dropped;
        if (clock() - upSince >= stableMs) attempt = 0;   // backoff resets only after a stable connection
        if (fatal) log('Loxone : session refusée (code ' + fatalCode + '), écoute arrêtée. Vérifier le compte dans Loxone Config.');
        else if (!stopped) log('Loxone : écoute interrompue');
      } catch (e) {
        if (e?.code === 'key-mismatch') { fatal = true; fatalCode = e.code; log('Loxone : la clé publique du Miniserver a changé, écoute arrêtée. Si c’est voulu : node scripts/sessions.mjs reset-loxone-key.'); }
        else if (FATAL_CODES.has(e?.code)) { fatal = true; fatalCode = e.code; log('Loxone : authentification refusée (code ' + e.code + '), écoute arrêtée. Vérifier le compte dans Loxone Config.'); }
        else if (!failureLogged && !stopped) { failureLogged = true; log('Loxone : connexion impossible (' + (e?.code ?? e?.name ?? 'erreur') + '), nouvel essai en cours'); }
      }
      connected = false; releaseAll('down');
      if (client) await closeClient(client);   // killtoken when the session was authenticated
      if (current === client) current = null;
      if (stopped || fatal) break;
      await pause(Math.min(reconnectMaxMs, reconnectMinMs * 2 ** attempt++));
    }
  }

  return {
    start() { if (!runPromise && !stopped) runPromise = run().catch(() => { log('Loxone : écoute arrêtée (erreur interne)'); }); },
    async stop() {
      stopped = true; connected = false; clearTimeout(sleepTimer); wake(); dropNow(); releaseAll('cancelled');
      await Promise.race([runPromise, new Promise(r => setTimeout(r, stopTimeoutMs + 500).unref?.())]);
      if (current) await closeClient(current);
    },
    status: () => ({enabled: true, connected, controls: tracked.size}),
    /** The active device list changed (automatic synchronisation): follow the new `loxone` references without reconnecting. Synchronous. */
    setDevices(list) {
      wanted = (list ?? []).filter(d => d.loxone);
      if (structure) resolveControls(structure);
      for (const [id, set] of armed) if (!tracked.has(id)) for (const a of [...set]) finish(a, 'cancelled');
      for (const w of [...waiters]) if (!tracked.has(w.deviceId)) w.end(false, 'cancelled');
    },
    /**
     * Waits until the state `state` (name from the structure file, e.g. "armed") of a tracked control satisfies test(value).
     * Synchronous start, no I/O. Null when Loxone is not connected or the control is not followed. If the state already
     * satisfies the test, it resolves at once: that is the real state. `done` resolves {confirmed, reason}; cancel() ends it.
     */
    watch(deviceId, state, test, ms) {
      if (!connected || !tracked.has(deviceId)) return null;
      let over = false, resolve, timer;
      const done = new Promise(r => { resolve = r; });
      const w = {deviceId, state, test, end(confirmed, reason) { if (over) return; over = true; clearTimeout(timer); waiters.delete(w); resolve({confirmed, reason}); }};
      timer = setTimeout(() => w.end(false, 'timeout'), ms);
      timer.unref?.();
      waiters.add(w);
      for (const [uuid, owners] of byState) if (owners.some(o => o.id === deviceId && o.state === state) && last.has(uuid) && test(last.get(uuid))) { w.end(true, 'seen'); break; }
      return {done, cancel: () => w.end(false, 'cancelled')};
    },
    /**
     * Synchronous, no I/O. Returns null when nothing can be armed (Loxone down, device not observed).
     * The handle exposes `loxMs` (null until seen), `done` (resolves {loxMs, reason: seen|timeout|down|cancelled}) and cancel().
     */
    arm(deviceId, traceId) {
      if (!connected || !tracked.has(deviceId)) return null;
      const a = {deviceId, traceId, loxOverlap: armed.get(deviceId)?.size ?? 0, t0: clock(), loxMs: null, over: false, timer: null, resolve: null};
      const done = new Promise(r => { a.resolve = r; });
      a.timer = setTimeout(() => finish(a, 'timeout'), windowMs);
      (armed.get(deviceId) ?? armed.set(deviceId, new Set()).get(deviceId)).add(a);
      return {traceId, loxOverlap: a.loxOverlap, done, get loxMs() { return a.loxMs; }, cancel: () => finish(a, 'cancelled')};
    }
  };
}
