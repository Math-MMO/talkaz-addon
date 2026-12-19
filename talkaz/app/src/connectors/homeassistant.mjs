// Home Assistant connector: persistent WebSocket + state cache, REST fallback.
// The token is never logged and never put in an error message.
import {StateCache} from './state-cache.mjs';
import {ConnectorError} from './errors.mjs';
import {SENSITIVE_COVER_CLASSES} from '../core/devices.mjs';
import {serviceFor} from '../core/families.mjs';

// Domains the connector may command, and the HA service for each action: the table of families (core/families.mjs). Locks, alarms, cameras,
// sirens, valves and water heaters are absent on purpose. A press or a scene is never replayed after a timeout (we cannot know whether it ran).
const NO_REPLAY = ['activate', 'press'];
// Some domains report richer states than on/off: fold them so one confirmation rule fits every device.
function foldState(ref, state) {
  const domain = ref.slice(0, ref.indexOf('.'));
  if (domain === 'media_player') return ['off', 'standby'].includes(state) ? 'off' : ['unavailable', 'unknown'].includes(state) ? state : 'on';
  if (domain === 'cover') return state === 'open' ? 'on' : state === 'closed' ? 'off' : state;
  if (domain === 'climate') return state === 'off' ? 'off' : ['unavailable', 'unknown'].includes(state) ? state : 'on';   // heat, cool, auto... all mean "on"
  if (domain === 'vacuum') return state === 'cleaning' ? 'on' : ['unavailable', 'unknown'].includes(state) ? state : 'off';   // docked, idle, paused, returning, error
  return state;
}

export function create(options) {
  const {
    url, token, wsUrl: wsUrlOption, timeoutMs = 3500, wsTimeoutMs = 1500, statesTimeoutMs = 10000, pingIntervalMs = 30000, pongTimeoutMs = 5000,
    sceneTimeoutMs = 8000, inventoryTimeoutMs = 30000, exposureTimeoutMs = 5000, reconnectMinMs = 500, reconnectMaxMs = 30000, pollIntervalMs = 150,
    fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, random = Math.random
  } = options;
  if (!url || !token) throw Error('HA_URL / HA_TOKEN requis');
  const base = url.replace(/\/$/, '');
  const wsUrl = wsUrlOption || base.replace(/^http/, 'ws') + '/api/websocket';   // the Supervisor proxy has its own: ws://supervisor/core/websocket
  const r1 = x => Math.round(x * 10) / 10;

  const cache = new StateCache();
  const regClasses = new Map();   // ref -> class from the entity registry (a restored cover has none in its state)
  const classes = new Map();      // cover ref -> device_class (door/gate/garage covers are never commanded)
  const allowed = new Set();      // allow-list of refs: the cache only holds these
  const pending = new Map();      // request id -> {resolve, reject, timer}
  let ws = null, generation = 0, nextId = 1, connected = false, stopped = false;
  let attempt = 0, reconnectTimer = null, pingTimer = null, connectTimer = null;
  let lastError = null, since = new Date().toISOString();
  let firstSettled = null, settleFirst = () => {};
  const listeners = new Set();    // synchronisation hooks: called with 'ready' (each (re)connection) or 'registry' (entity/device/area changed)
  let unitCache = null;           // {unit, at}: temperature unit of HA, read on demand
  let inventoryHold = null;       // {snapshot: Map, buffer: Map}: states seen around an inventory, for entities not allowed yet
  const REGISTRY_EVENTS = ['entity_registry_updated', 'device_registry_updated', 'area_registry_updated'];
  const notify = kind => { for (const f of [...listeners]) { try { f(kind); } catch { /* a listener never breaks the connector */ } } };

  const setError = e => { lastError = String(e?.message ?? e).slice(0, 200); };
  const markStatus = c => { if (connected !== c) { connected = c; since = new Date().toISOString(); } };

  // A WS request that expires means the socket is silently dead: drop it and reconnect.
  function request(msg, ms = wsTimeoutMs, apply = null, keepOnTimeout = false) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) return reject(new ConnectorError('Home Assistant injoignable', 'closed'));
      const id = nextId++, gen = generation;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new ConnectorError('Home Assistant : délai dépassé', 'timeout'));
        if (!keepOnTimeout) drop(gen, 'Délai de requête dépassé');   // a slow service call does not prove the socket is dead (the ping does)
      }, ms);
      pending.set(id, {resolve, reject, timer, apply});
      try { ws.send(JSON.stringify({...msg, id})); }
      catch { clearTimeout(timer); pending.delete(id); reject(new ConnectorError('Home Assistant injoignable', 'closed')); }
    });
  }
  function rejectAll(reason) {
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new ConnectorError(reason, 'closed')); }
    pending.clear();
  }

  function applyState(entityId, st) {
    if (!allowed.has(entityId)) return;
    // A restored or classless state never records "no class": the registry class (or an earlier one) stays, and an unknown class is refused.
    if (st?.attributes) {
      const cls = st.attributes.device_class ?? regClasses.get(entityId);
      if (cls !== undefined) classes.set(entityId, cls);
      else if (!st.attributes.restored && st.state !== 'unavailable') classes.set(entityId, null);
    }
    if (!st) cache.delete(entityId);
    else cache.set(entityId, foldState(entityId, st.state), st.attributes?.unit_of_measurement, 'cache');
  }

  function onMessage(gen, raw) {
    if (gen !== generation) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'auth_required') ws.send(JSON.stringify({type: 'auth', access_token: token}));
    else if (m.type === 'auth_invalid') drop(gen, 'Jeton Home Assistant refusé');
    else if (m.type === 'auth_ok') { clearTimeout(connectTimer); ready(gen); }
    else if ((m.type === 'result' || m.type === 'pong') && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.timer);
      if (m.type === 'result' && m.success === false) p.reject(new ConnectorError('Home Assistant a refusé la requête', 'refused'));
      else {
        // `apply` runs synchronously, in message order. A promise `.then` would run after the next frame when two frames
        // are parsed in one tick, and a stale snapshot could then overwrite a newer state_changed event.
        try { p.apply?.(m.result); } catch (e) { return p.reject(e); }   // malformed snapshot: ready() drops and reconnects
        p.resolve(m.result);
      }
    } else if (m.type === 'event' && m.event?.event_type === 'state_changed') {
      const d = m.event.data;
      if (d && allowed.has(d.entity_id)) applyState(d.entity_id, d.new_state);
      else if (d && inventoryHold) inventoryHold.buffer.set(d.entity_id, d.new_state ?? null);   // newer than the inventory snapshot
    } else if (m.type === 'event' && REGISTRY_EVENTS.includes(m.event?.event_type)) notify('registry');
  }

  async function ready(gen) {
    nextId = 1;
    try {
      // Pipelined: snapshot then subscription, no gap between them. Each step has its own timeout.
      // The snapshot is applied as soon as its answer arrives, so events that follow keep their order.
      const snapshot = request({type: 'get_states'}, statesTimeoutMs, states => {
        if (gen !== generation) return;
        for (const ref of allowed) cache.delete(ref);   // purge before applying the fresh snapshot
        for (const st of states ?? []) applyState(st.entity_id, st);
      });
      await Promise.all([snapshot, request({type: 'subscribe_events', event_type: 'state_changed'}, statesTimeoutMs)]);
      if (gen !== generation) return;
      attempt = 0; lastError = null; markStatus(true);
      pingTimer = setInterval(() => {
        request({type: 'ping'}, pongTimeoutMs).catch(() => drop(gen, 'Pas de réponse au ping'));
      }, pingIntervalMs);
      pingTimer.unref?.();
      settleFirst();
      // Registry events feed the automatic synchronisation. Optional: a refusal never costs the connection.
      for (const event_type of REGISTRY_EVENTS) request({type: 'subscribe_events', event_type}, statesTimeoutMs, null, true).catch(() => {});
      notify('ready');
    } catch (e) { drop(gen, e.message); }
  }

  // Close the current connection (if it is still `gen`) and schedule a reconnection.
  function drop(gen, reason) {
    if (gen !== generation) return;
    generation++;
    const old = ws; ws = null;
    try { old?.close(); } catch { /* already closed */ }
    clearInterval(pingTimer); clearTimeout(connectTimer);
    markStatus(false); setError(reason);
    rejectAll('Connexion Home Assistant interrompue');
    settleFirst();
    if (stopped) return;
    const cap = Math.min(reconnectMaxMs, reconnectMinMs * 2 ** attempt++);
    reconnectTimer = setTimeout(connect, cap / 2 + random() * cap / 2);
    reconnectTimer.unref?.();
  }

  function connect() {
    if (stopped) return;
    const gen = ++generation;
    try { ws = new WebSocketImpl(wsUrl); }
    catch { ws = null; drop(gen, 'Connexion impossible'); return; }
    ws.onmessage = ev => onMessage(gen, ev.data);
    ws.onclose = () => drop(gen, 'Connexion fermée');
    ws.onerror = () => drop(gen, 'Erreur de connexion');
    connectTimer = setTimeout(() => drop(gen, 'Délai de connexion dépassé'), timeoutMs);
    connectTimer.unref?.();
  }

  async function rest(path, data) {
    let r;
    try {
      r = await fetchImpl(base + path, {
        method: data ? 'POST' : 'GET',
        headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
        body: data ? JSON.stringify(data) : undefined,
        signal: AbortSignal.timeout(timeoutMs), redirect: 'error'
      });
    } catch { throw new ConnectorError('Home Assistant injoignable'); }
    if (!r.ok) throw new ConnectorError('Home Assistant indisponible (' + r.status + ')', r.status);
    try { return await r.json(); } catch { throw new ConnectorError('Réponse Home Assistant invalide'); }
  }

  const connector = {
    name: 'ha',
    async start(devices) {
      for (const d of devices) if (d.connector === 'ha') allowed.add(d.ref);
      firstSettled = new Promise(r => { settleFirst = r; });
      connect();
      await firstSettled;
    },
    async stop() {
      stopped = true; generation++;
      clearTimeout(reconnectTimer); clearTimeout(connectTimer); clearInterval(pingTimer);
      rejectAll('Arrêt');
      try { ws?.close(); } catch { /* ignore */ }
      ws = null; markStatus(false); cache.cancelAll(); settleFirst();
    },
    /** Hook for the synchronisation: cb('ready') after each connection, cb('registry') on a registry change. Returns an unsubscribe function. */
    subscribeChanges(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    /**
     * Read-only inventory over the persistent WebSocket: states and the three registries. Rejects when HA is down or refuses.
     * The states that arrive after the snapshot are held until setDevices() so a new entity starts with a current state.
     */
    async inventory({exposure = false, aliasRefs = []} = {}) {
      const types = ['get_states', 'config/entity_registry/list', 'config/device_registry/list', 'config/area_registry/list'];
      inventoryHold = null;
      // allSettled: every request is over before we decide, so a late snapshot cannot recreate the hold after a failure.
      const res = await Promise.allSettled(types.map((type, i) =>
        request({type}, inventoryTimeoutMs, i === 0 ? list => { inventoryHold = {snapshot: new Map((list ?? []).map(st => [st.entity_id, st])), buffer: new Map()}; } : null, true)));
      const bad = res.find(r => r.status === 'rejected');
      if (bad) { inventoryHold = null; throw bad.reason; }
      const [states, entities, devices, areas] = res.map(r => r.value);
      regClasses.clear();
      for (const e of entities ?? []) { const c = e.device_class ?? e.original_device_class; if (c && e.entity_id?.startsWith('cover.')) regClasses.set(e.entity_id, c); }
      const inv = {states, entities, devices, areas, exposure: null, aliases: {}};
      if (exposure) {
        // Entities exposed to Assist: {entity_id: {conversation: true, ...}}. A refusal (token without admin right) leaves `exposure` null: the caller decides.
        try {
          const r = await request({type: 'homeassistant/expose_entity/list'}, exposureTimeoutMs, null, true);
          inv.exposure = new Set(Object.entries(r?.exposed_entities ?? {}).filter(([, to]) => to && to.conversation === true).map(([id]) => id));
        } catch { inv.exposure = null; }
        // Aliases live in the extended registry entry, not in the list: ask for the exposed entities and the owner's entities, 100 at a time.
        const ids = [...new Set([...(inv.exposure ?? []), ...aliasRefs])].filter(id => /^[a-z_]+\.[a-z0-9_]+$/.test(id));
        const parts = []; for (let i = 0; i < ids.length; i += 100) parts.push(ids.slice(i, i + 100));
        const got = await Promise.allSettled(parts.map(entity_ids => request({type: 'config/entity_registry/get_entries', entity_ids}, exposureTimeoutMs, null, true)));
        for (const g of got) if (g.status === 'fulfilled') for (const [id, e] of Object.entries(g.value ?? {})) {
          const list = (e?.aliases ?? []).filter(a => typeof a === 'string' && a.trim());   // null = "computed name": nothing to add
          if (list.length) inv.aliases[id] = list.slice(0, 20);
        }
      }
      return inv;
    },
    /** One sentence to the local Assist agent of Home Assistant (WebSocket conversation/process). Resolves {type, speech, targets, failed}. */
    async converse(text, {language = 'fr', agentId = 'conversation.home_assistant', timeoutMs = 1500} = {}) {
      const r = await request({type: 'conversation/process', text: String(text).slice(0, 300), language, agent_id: agentId}, timeoutMs, null, true);
      const resp = r?.response ?? {}, ok = x => Array.isArray(x) ? x.filter(t => t && typeof t.id === 'string').map(t => ({id: t.id, name: String(t.name ?? '').slice(0, 60)})) : [];
      return {type: String(resp.response_type ?? 'error'), speech: String(resp.speech?.plain?.speech ?? '').slice(0, 300), targets: ok(resp.data?.success), failed: ok(resp.data?.failed), code: resp.data?.code ?? null};
    },
    /** Temperature unit of the Home Assistant system ('°C' or '°F'), from /api/config. Kept 10 minutes. '' when unknown (the caller refuses to guess). */
    async temperatureUnit() {
      if (unitCache && Date.now() - unitCache.at < 600000) return unitCache.unit;
      try { const c = await rest('/api/config'); const unit = String(c?.unit_system?.temperature ?? ''); unitCache = {unit, at: Date.now()}; return unit; }
      catch { return ''; }
    },
    /** Current attributes of an entity (REST), for a relative setting: "monte le chauffage" reads the target temperature first. */
    async readAttributes(ref) {
      if (!allowed.has(ref)) throw new ConnectorError('Appareil hors liste blanche');
      const s = await rest('/api/states/' + ref);
      return {state: s.state, attributes: s.attributes ?? {}};
    },
    /** Replace the allow-list. Entities that leave are forgotten; entities that enter start from the inventory state. Synchronous. */
    setDevices(devices) {
      const next = new Set(devices.filter(d => d.connector === 'ha').map(d => d.ref)), hold = inventoryHold;
      inventoryHold = null;
      for (const ref of [...allowed]) if (!next.has(ref)) { allowed.delete(ref); cache.delete(ref); classes.delete(ref); }
      for (const ref of next) {
        if (allowed.has(ref)) continue;
        allowed.add(ref);
        const st = hold?.buffer.has(ref) ? hold.buffer.get(ref) : hold?.snapshot.get(ref);
        if (st !== undefined) applyState(ref, st);
      }
    },
    status() { return {connected, transport: connected ? 'ws' : 'rest', lastError, since}; },
    // Cache snapshot; flagged 'stale' while the WebSocket is down (events are no longer received).
    getState(ref) { const c = cache.get(ref); return c && !connected ? {...c, source: 'stale'} : c; },
    async readState(ref) {
      if (!allowed.has(ref)) throw new ConnectorError('Appareil hors liste blanche');
      const cached = connected && cache.get(ref);
      if (cached) return {...cached, source: 'cache'};
      const s = await rest('/api/states/' + ref);
      return {value: foldState(ref, s.state), unit: s.attributes?.unit_of_measurement ?? null, at: Date.now(), source: 'rest'};
    },
    /** Optional message to the owner through a HA notify service ("notify.mobile_app_x"). Never part of a command. */
    async notify(service, message, data) {
      if (typeof service !== 'string' || !/^notify\.[a-z0-9_]{1,64}$/.test(service)) throw new ConnectorError('Service de notification invalide');
      await rest('/api/services/notify/' + service.slice(7), {title: 'Talkaz', message: String(message).slice(0, 200), ...(data && typeof data === 'object' ? {data} : {})});
    },
    /** Persistent notification of the HA interface (bell). id: [A-Za-z0-9_-]{1,80}. action: 'create' | 'dismiss'. */
    async persistent(action, id, {title = 'Talkaz', message = ''} = {}) {
      if (!['create', 'dismiss'].includes(action) || !/^[A-Za-z0-9_-]{1,80}$/.test(String(id))) throw new ConnectorError('Notification invalide');
      await rest('/api/services/persistent_notification/' + action, action === 'create' ? {notification_id: id, title, message: String(message).slice(0, 300)} : {notification_id: id});
    },
    async execute(ref, action, value) {
      const domain = ref.slice(0, ref.indexOf('.')), svc = serviceFor(domain, action, value);
      if (!allowed.has(ref) || !svc) throw new ConnectorError('Action refusée');
      const t0 = performance.now();
      if (domain === 'cover') {
        // Fail closed: the class must be known, and must not be an access class.
        if (!classes.has(ref)) { try { const s = await rest('/api/states/' + ref); const cls = s.attributes?.device_class ?? regClasses.get(ref); if (cls !== undefined) classes.set(ref, cls); else if (!s.attributes?.restored && s.state !== 'unavailable') classes.set(ref, null); } catch { /* stays unknown */ } }
        if (!classes.has(ref) || SENSITIVE_COVER_CLASSES.includes(classes.get(ref))) throw new ConnectorError('Action refusée');
      }
      const replay = !NO_REPLAY.includes(action), long = action === 'activate';
      const viaRest = () => rest('/api/services/' + domain + '/' + svc.service, {entity_id: ref, ...svc.data});
      if (connected && ws) {
        try { await request({type: 'call_service', domain, service: svc.service, ...(Object.keys(svc.data).length ? {service_data: svc.data} : {}), target: {entity_id: ref}}, long ? sceneTimeoutMs : wsTimeoutMs, null, !replay); }
        catch (e) {
          // A scene or a press is not retried: after a timeout we cannot know whether it already ran.
          if (e.code === 'refused' || !replay) throw e;
          await viaRest();   // dead or dropped socket: retry once over REST (the other actions are idempotent)
        }
      } else await viaRest();
      return {ackMs: r1(performance.now() - t0)};
    },
    // Confirmation by event while the WebSocket is up; REST polling only while it is down.
    // The returned promise has cancel() (used when the command fails).
    waitForState(ref, value, timeoutMs) {
      const t0 = performance.now();
      if (connected && cache.get(ref)?.value === value) return Object.assign(Promise.resolve({confirmed: true, ms: 0}), {cancel() {}});
      const cw = cache.waitFor(ref, value, timeoutMs, {immediate: false});
      let done = false, sleepTimer;
      const stop = () => { done = true; clearTimeout(sleepTimer); };
      (async () => {
        while (!done) {
          if (!connected) {
            try { if ((await connector.readState(ref)).value === value && !done) { stop(); cache.set(ref, value, null, 'rest'); return; } } catch { /* retry until timeout */ }
          }
          if (done) return;
          await new Promise(r => { sleepTimer = setTimeout(r, pollIntervalMs); });
        }
      })();
      const promise = cw.then(r => { stop(); return r; });
      return Object.assign(promise, {cancel() { stop(); cw.cancel(); }});
    }
  };
  return connector;
}
