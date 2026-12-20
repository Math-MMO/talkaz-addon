// HTTP application: routes, authentication, command execution, tracing.
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {timingSafeEqual, createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {resolve, extname, sep, dirname, join} from 'node:path';
import {blocksFallback, resolveIntent, validateIntent, askWhich, prepareIndex, pronounOperation, pronounIntent, GROUP_MAX} from '../core/intent.mjs';
import {canControl, canAlarm, isSensitiveText} from '../core/devices.mjs';
import {ACTIVATE_TYPES, FAMILIES} from '../core/families.mjs';
import {normalize} from '../core/text.mjs';
import {createAssistFallback} from './assist-fallback.mjs';
import {aggregate, toCsv, sanitizeClientTrace, createTraceStore} from '../core/metrics.mjs';
import {createConnector} from '../connectors/index.mjs';
import {SessionStore, parseCookie, sessionCookie, clearCookie, COOKIE_NAME, SLIDING_MS} from './sessions.mjs';
import {createSuggester} from './ai.mjs';
import {createLoxoneMonitor} from './loxone-monitor.mjs';
import {createDeviceSync} from './device-sync.mjs';
import {createLoxoneControl} from '../connectors/loxone-control.mjs';
import {DeviceKeyStore} from './device-keys.mjs';
import {createAttestationVerifier} from './attestation.mjs';
import {createStatusList} from './attestation-status.mjs';
import {createKeyPin} from '../connectors/loxone/key-pin.mjs';
import {createChallenges, createNonces, createRateLimit, createAlarmAudit, verifySignature} from './alarm-guard.mjs';
import {createModelStore, serveFile} from './model.mjs';
import {createApkStore} from './apk.mjs';
import {createVoiceAllow} from './voice-allow.mjs';
import {createPhraseHistory} from './phrase-history.mjs';
import {AccountStore} from './accounts.mjs';
import {createHomeAdmin} from './home-admin.mjs';
import {loadHomeId} from './home.mjs';
import {createAddressProvider} from './addresses.mjs';
import {createTlsInfo} from './tls.mjs';
import {createIngressServer} from './ingress.mjs';
import {buildGrammarJson} from './grammar.mjs';
import {notUnderstoodText, unknownWordText, tryLine} from '../core/examples.mjs';
import {createReadStream} from 'node:fs';
import {pipeline} from 'node:stream';
import {VERSION} from '../version.js';

// The answer names the family when the device name does not ("Salon" the thermostat: « Chauffage Salon allumé »), and says nothing twice ("Lampe salon").
const FAMILY_WORDS_RE = {
  light: /lumi|lampe|eclairage|plafonnier|applique|spot|lustre|\bled\b|ruban|suspension|lampadaire|reglette|\btube\b|veilleuse|guirlande/, switch: /prise|interrupteur|switch/, input_boolean: /interrupteur|virtuel|bascule/,
  climate: /chauffage|thermostat|radiateur|clim|convecteur|plancher|poele|pac\b/, cover: /volet|store|rideau|portail|garage|porte|baie|fenetre|brise/,
  fan: /ventilateur|vmc|hotte|extracteur|brasseur/, humidifier: /humidificateur|deshumidificateur/, media_player: /lecteur|enceinte|\btele\b|\btv\b|musique|radio|barre|ampli|sonos|chromecast/,
  vacuum: /aspirateur|robot|roomba/
};
export function spokenName(d) {
  const label = FAMILIES[d.type]?.label;
  if (!label) return d.name;
  const n = normalize(d.name);
  return n.includes(normalize(label)) || FAMILY_WORDS_RE[d.type]?.test(n) ? d.name : label[0].toUpperCase() + label.slice(1) + ' ' + d.name;
}

const publicDir = fileURLToPath(new URL('../../public/', import.meta.url));
const mime = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json'};
const CSP = "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; object-src 'none'; frame-ancestors 'none'";
const NEUTRAL = 'Impossible de traiter la demande. Vérifiez la configuration ou la connexion.';
const LOGIN_WINDOW_MS = 60000, LOGIN_MAX_FAILURES = 5;
const r1 = x => Math.round(x * 10) / 10;
const digest = s => createHash('sha256').update(s).digest();
const sameSecret = (a, b) => timingSafeEqual(digest(a), digest(b));

/** Client address; X-Forwarded-For is trusted only when the peer is the local reverse proxy. */
export function clientIp(req) {
  const peer = req.socket.remoteAddress ?? '';
  const xff = req.headers['x-forwarded-for'];
  if (xff && /^(127\.|::1$|::ffff:127\.)/.test(peer)) return String(xff).split(',').pop().trim();
  return peer;
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const LOOPBACK_PEER = /^(127\.|::1$|::ffff:127\.)/;
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'via', 'cf-connecting-ip'];
/** Keyless demo access: only a direct loopback client, never a request relayed by a reverse proxy. */
export function isDirectLoopback(req) {
  return LOOPBACK_PEER.test(req.socket.remoteAddress ?? '') && !PROXY_HEADERS.some(h => req.headers[h] !== undefined);
}

/**
 * `devices` is the owner's list (devices.json). With the synchronisation on (MODE=ha) it is the starting point and the base of every
 * recomputed list; `excluded` lists the entities the owner set aside. `devices` is never modified.
 */
export function createApp({config, devices: ownerDevices, excluded = [], connector, fetchImpl = fetch, now = Date.now, log = () => {}, loxoneClientFactory, loxoneOptions = {}, resultOptions = {}, attestationRoots, attestationStatus = {}, modelOptions = {}}) {
  const RESULT_TTL_MS = resultOptions.ttlMs ?? 60000, RESULT_MAX = resultOptions.max ?? 200;
  const softMs = config.confirmSoftMs ?? 400;
  connector ??= createConnector(config.mode === 'ha' ? 'ha' : 'demo', config.mode === 'ha'
    ? {url: config.haUrl, token: config.haToken, wsUrl: config.haWsUrl ?? undefined, wsTimeoutMs: config.haWsTimeoutMs} : {confirmDelayMs: config.demoConfirmDelayMs});
  const sessions = new SessionStore({file: config.sessionFile, now, log});
  const traces = createTraceStore({dir: config.benchDir, log});
  const phrases = createPhraseHistory();   // the last 20 phrases, in memory only (the administrator's page)
  // The active list. Replaced as a whole (applyDevices), never edited: a command in progress keeps the device it started with.
  let devices = ownerDevices;
  let byId = new Map(devices.map(d => [d.id, d]));
  const suggest = createSuggester(config.ai, () => devices, fetchImpl);
  // Read-only Loxone observer: inactive unless MODE=ha and LOXONE_* are set and a device has a `loxone` reference.
  const pin = createKeyPin({file: config.loxonePinFile ?? join(dirname(config.sessionFile), 'loxone-key-pin.json'), fixed: config.loxone?.publicKeySha256});   // Miniserver key, pinned at first use
  const loxone = createLoxoneMonitor({credentials: config.loxone ?? null, devices, clientFactory: loxoneClientFactory, pin, log, ...loxoneOptions});
  const failures = new Map(); // ip -> failed login timestamps

  // ---- alarm (ADR 0008): write access to one Loxone control, public keys of the phones, one-shot challenges, journal ----
  const dataDir = dirname(config.sessionFile);
  const auditFile = config.alarmAuditFile ?? join(dataDir, 'alarm-audit.jsonl');
  const audit = createAlarmAudit({file: auditFile, eventsFile: config.alarmEventsFile ?? join(dirname(auditFile), 'alarm-events.jsonl'), now, log});
  const statusList = createStatusList({file: config.attestStatusFile ?? join(dataDir, 'attestation-status.json'), now, log, ...attestationStatus});   // Google's revocation list, a copy on disk
  const hasAlarm = () => devices.some(d => d.type === 'alarm');
  // In ha mode an alarm device makes APK_CERT_SHA256 mandatory: without it no phone key is registered (the server still starts).
  const apkMissing = () => config.mode === 'ha' && hasAlarm() && !config.apkCertSha256;
  // Optional message to the owner (HA notify). Never awaited, never blocks, never fails a request.
  const notifyOwner = text => { if (config.notifyService && typeof connector.notify === 'function') Promise.resolve().then(() => connector.notify(config.notifyService, text)).catch(() => {}); };
  const keys = new DeviceKeyStore({file: config.deviceKeyFile ?? join(dataDir, 'device-keys.json'), now, log, onApprove: k => {   // approved from the CLI: the server sees it here
    audit.append({event: 'key', stage: 'approve', result: 'ok', session: k.sessionId, keyId: k.keyId, label: k.label});
    notifyOwner('Clé du téléphone « ' + k.label + ' » approuvée.');
    setImmediate(() => sweepNotifications());
  }});
  // ---- a key waits for approval: the administrators are told (HA bell + Companion phones). Never blocks a command, never holds the code. ----
  // One notification per key. The sweep also dismisses them: approved, refused, replaced or expired keys leave `keys.pending()`.
  const APP_CLICK = 'app://immo.toltek.habitatvoice';
  const notified = new Map();   // keyId -> {tries, bell, phones: Set, done, busy}
  const MAX_NOTIFY_TRIES = 3;
  const clean1 = s => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  let accountsRef = null;   // set below, once the accounts exist
  const pendingNotifId = keyId => 'talkaz_pending_' + keyId;
  const failNote = (what, e) => log('Notification de clé : ' + what + ' impossible (' + (e?.code || e?.name || 'erreur') + ')');
  /** One try. A channel that worked is not used again; a failed one is tried again at the next sweep, 3 tries in all. */
  async function announceKey(k, st) {
    st.busy = true; st.tries++;
    try {
      const acc = accountsRef?.device(k.sessionId), sess = sessions.list().find(s => s.id === k.sessionId);
      const who = clean1(acc?.name || sess?.label || 'Un téléphone'), model = clean1(k.label), name = who === model ? who : who + ' (' + model + ')';
      // no code here: it is shown on the requesting phone and in the Devices list only
      const text = k.replaced ? name + ' a renouvelé sa demande d’empreinte. Vérifiez avec la personne avant d’approuver.' : name + ' demande à activer son empreinte. Ouvrez Talkaz, Appareils, et comparez le code.';
      const id = pendingNotifId(k.keyId);
      let ok = true;
      if (typeof connector.persistent === 'function' && !st.bell) { try { await connector.persistent('create', id, {title: 'Talkaz : empreinte à approuver', message: text}); st.bell = true; } catch (e) { ok = false; failNote('cloche', e); } }
      for (const svc of config.notifyServices ?? []) if (!st.phones.has(svc)) { try { await connector.notify(svc, text, {clickAction: APP_CLICK, tag: id}); st.phones.add(svc); } catch (e) { ok = false; failNote(svc, e); } }
      st.done = ok;
    } finally { st.busy = false; }
  }
  async function retractKey(keyId) {
    const id = pendingNotifId(keyId);
    if (typeof connector.persistent === 'function') { try { await connector.persistent('dismiss', id); } catch (e) { failNote('retrait de la cloche', e); } }
    for (const svc of config.notifyServices ?? []) { try { await connector.notify(svc, 'clear_notification', {tag: id}); } catch (e) { failNote('retrait ' + svc, e); } }
  }
  function sweepNotifications() {
    let pend; try { pend = keys.pending(); } catch { return; }
    const ids = new Set(pend.map(k => k.keyId));
    for (const k of pend) {
      let st = notified.get(k.keyId);
      if (!st) notified.set(k.keyId, st = {tries: 0, bell: false, phones: new Set(), done: false, busy: false});
      if (!st.done && !st.busy && st.tries < MAX_NOTIFY_TRIES) void announceKey(k, st).catch(() => {});
    }
    for (const id of [...notified.keys()]) if (!ids.has(id)) { notified.delete(id); void retractKey(id).catch(() => {}); }
  }
  try { for (const k of keys.pending()) notified.set(k.keyId, {tries: 0, bell: true, phones: new Set(), done: true, busy: false}); } catch { /* none */ }   // keys already waiting at start: not announced again
  // ---- accounts per device, invitations, installer page (1.0.0) ----
  const adminAudit = createAlarmAudit({file: config.adminAuditFile ?? join(dataDir, 'admin-audit.jsonl'), eventsFile: config.adminEventsFile ?? join(dataDir, 'admin-events.jsonl'), now, log});   // never holds a token or a code
  const homeId = loadHomeId(config.homeFile ?? join(dataDir, 'home.json')), homeName = config.homeName ?? 'Ma maison';
  const accounts = new AccountStore({file: config.accountsFile ?? join(dataDir, 'accounts.json'), now, log}); accountsRef = accounts;
  const tlsInfo = createTlsInfo(config.tlsCertFile);
  const addresses = createAddressProvider({manual: config.hostAddresses ?? '', supervisor: config.supervisor ?? null, fetchImpl, now});
  const homeAdmin = createHomeAdmin({config: {...config, publicPort: config.publicPort ?? 8443}, homeId, homeName, sessions, keys, accounts, audit, adminAudit, now, tlsInfo, addresses, onRevoked: id => lastDevice.delete(id), onKeysChanged: () => sweepNotifications()});
  const nonces = createNonces({now});
  const challenges = createChallenges({now});
  const verifyAttestation = createAttestationVerifier({roots: attestationRoots, packageName: config.attestPackage, apkCertSha256: config.apkCertSha256, now});   // roots: Google's, unless a test injects its own
  const loxoneControl = createLoxoneControl({credentials: config.loxone ?? null, allowed: () => devices.filter(d => d.type === 'alarm').map(d => d.ref), clientFactory: loxoneOptions.controlClientFactory, pin, now});
  const rl = max => createRateLimit({max, windowMs: 60000, now});
  const disarmRate = rl(10), confirmRate = rl(10), armRate = rl(5), pairRate = rl(5), joinRate = rl(10), adminRate = rl(config.adminPerMinute ?? 30);
  const loginRate = createRateLimit({max: config.loginsPerHour ?? 10, windowMs: 3600000, now});   // successful logins, for the whole server
  // ---- model download (0.6.0): the zip is verified once in the background; the grammar follows the active device list ----
  const model = createModelStore({file: config.modelZip, expectedSha: modelOptions.expectedSha, log});
  const zipRate = createRateLimit({max: modelOptions.zipPerHour ?? 6, windowMs: 3600000, now});   // zip downloads per session and hour
  const apk = createApkStore({file: config.apkFile, metaFile: config.apkMeta, expectedCert: config.apkCertSha256, log});
  const apkRate = createRateLimit({max: modelOptions.apkPerHour ?? 6, windowMs: 3600000, now});   // full APK downloads per session and hour
  const apkAllRate = createRateLimit({max: modelOptions.apkAllPerHour ?? 60, windowMs: 3600000, now});   // every APK request, resumes included
  const zipAllRate = createRateLimit({max: modelOptions.zipAllPerHour ?? 60, windowMs: 3600000, now});   // every zip request, resumes included
  let grammar = null;   // {body, sha}, rebuilt on demand after each device-list swap
  let notUnderstood = null, unknownWord = null, hint = null;   // text of the "not understood" answer, rebuilt on demand after each device-list swap (never on the fast path)
  const notUnderstoodOf = () => notUnderstood ??= notUnderstoodText(devices);
  const unknownWordOf = () => unknownWord ??= unknownWordText(devices);
  const hintOf = () => hint ??= tryLine(devices);
  const grammarOf = () => grammar ??= (body => ({body, sha: createHash('sha256').update(body).digest('hex')}))(buildGrammarJson(devices));
  const maxSessions = config.maxSessions ?? 20;
  const PAIRING_MS = 5 * 60000;   // a session that already has an ACTIVE key can register another only in its first minutes (no silent replacement)
  // A session without an active key may ask for a (new) key at any time: the pending one is replaced. 3 requests per hour and session.
  const pairingOpen = session => keys.sessionStatus(session.id) !== 'active' || now() - session.createdAt <= PAIRING_MS;
  const keyAddRate = createRateLimit({max: 3, windowMs: 3600000, now});
  const whoOf = (req, auth) => ({session: auth.session?.id, via: auth.via, ip: clientIp(req)});
  const ALARM_CONFIRM_MS = 30000;   // the alarm may take its delay before the state changes
  let pruneTimer = null;

  // Swap the active list. Synchronous end to end, so no request ever sees a half-built state. Called by the synchronisation only.
  function applyDevices(list) {
    prepareIndex(list);   // the intent index is built here, not by the first command
    const map = new Map(list.map(d => [d.id, d]));
    devices = list; byId = map; grammar = null; notUnderstood = unknownWord = hint = null;   // first: the list itself must always be the new one, whatever a later step does
    for (const [what, step] of [['connecteur', () => connector.setDevices?.(list)], ['Loxone', () => loxone.setDevices(list)]]) {
      try { step(); } catch (e) { log('Équipements : mise à jour ' + what + ' impossible (' + (e?.name ?? 'erreur') + ')'); }
    }
  }
  const voiceAllow = createVoiceAllow({file: config.voiceAllowFile ?? join(dataDir, 'voice-allow.json'), log});
  const sync = config.mode === 'ha' && config.deviceSync !== false && typeof connector.inventory === 'function'
    ? createDeviceSync({connector, overrides: ownerDevices, excluded, apply: applyDevices, log, now, source: config.deviceSource ?? 'devices_json', watchExposure: config.haAssistFallback === true, voiceAllowed: voiceAllow.list, refreshMs: config.deviceSyncRefreshMs, maxAgeMs: config.exposureMaxAgeMs, debounceMs: config.deviceSyncDebounceMs, retryMs: config.deviceSyncRetryMs}) : null;

  // Safety net (lot C3): the local Assist agent of Home Assistant. Built after the synchronisation, which tells it what is exposed.
  const assist = createAssistFallback({enabled: config.haAssistFallback === true, connector, info: () => sync?.assist() ?? null, timeoutMs: config.assistTimeoutMs ?? 1500, log,
    journal: row => adminAudit.append(row)});

  // ---- late results (two-step answer): traceId -> {owner, result, expiresAt, done} ----
  // The traceId is a random UUID; the owner check (session id, or 'bearer'/'open') keeps one session from reading another's result.
  const late = new Map();
  function registerLate(traceId, owner) {
    for (const [id, e] of late) if (e.result && e.expiresAt <= now()) late.delete(id);
    while (late.size >= RESULT_MAX) late.delete(late.keys().next().value);
    let resolve;
    const entry = {owner, result: null, expiresAt: Infinity, done: new Promise(r => { resolve = r; })};
    entry.finish = result => {
      entry.result = result; entry.expiresAt = now() + RESULT_TTL_MS; resolve(result);
      setTimeout(() => { if (late.get(traceId) === entry) late.delete(traceId); }, RESULT_TTL_MS).unref();
    };
    late.set(traceId, entry);
    return entry;
  }
  const ownerOf = auth => auth.session?.id ?? auth.via;
  // Pronoun target ("éteins-la"): the last device this session commanded with success, in memory only, 2 minutes. Never written to disk.
  const LAST_MS = 120000, lastDevice = new Map();
  const forgetLast = owner => lastDevice.delete(owner);
  // Only a real session has a memory (a shared Bearer key or the open demo mode would share it between users). A pronoun keeps the window it
  // came from (keepAt): only a command that names the device renews the 2 minutes.
  const rememberLast = (auth, r, intent, keepAt) => {
    const owner = auth.session?.id;
    if (!owner || !['on', 'off'].includes(intent.operation) || !(r.confirmed === true || r.pending)) return;
    lastDevice.delete(owner);   // delete then set: the oldest entry is the least recently used
    lastDevice.set(owner, {id: intent.id, at: keepAt ?? now()});
    if (lastDevice.size > 200) lastDevice.delete(lastDevice.keys().next().value);
  };

  // ---- helpers ----
  const send = (res, status, value, headers = {}, raw) => {   // raw: a JSON text already built (its hash is published)
    res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers});
    res.end(raw ?? JSON.stringify(value));
  };
  async function readBody(req) {
    if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(400, 'JSON requis');
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 8192) throw new HttpError(413, 'Requête trop grande'); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'JSON invalide'); }
  }
  function recentFailures(ip) {
    const t = now(), list = (failures.get(ip) ?? []).filter(x => t - x < LOGIN_WINDOW_MS);
    if (list.length) failures.set(ip, list); else failures.delete(ip);
    return list;
  }
  function authenticate(req) {
    const token = parseCookie(req.headers.cookie, COOKIE_NAME);
    if (token) {
      let renewed = false;
      const s = sessions.verify(token, () => { renewed = true; });
      if (s) return {via: 'cookie', session: s, token, renewed};
    }
    const auth = req.headers.authorization;
    if (config.key && auth && sameSecret(auth, 'Bearer ' + config.key)) return {via: 'bearer'};
    if (!config.key && config.mode === 'demo' && isDirectLoopback(req)) return {via: 'open'};
    return null;
  }
  function originOk(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    return origin.toLowerCase() === (proto + '://' + req.headers.host).toLowerCase();
  }
  const label = (s, type) => type === 'cover'
    ? ({on: 'ouvert', off: 'fermé', opening: 'en ouverture', closing: 'en fermeture'}[s] ?? (s === 'unavailable' ? 'indisponible' : s === 'unknown' ? 'inconnu' : null))
    : type === 'vacuum' && (s === 'on' || s === 'off') ? (s === 'on' ? 'en marche' : 'à l’arrêt')
    : s === 'on' ? 'allumé' : s === 'off' ? 'éteint' : s === 'unavailable' ? 'indisponible' : s === 'unknown' ? 'inconnu' : null;
  const agree = (word, d) => d.gender === 'f' && ['allumé', 'éteint', 'ouvert', 'fermé', 'démarré', 'arrêté', 'réglé'].includes(word) ? word + 'e' : word;   // feminine name: "allumée"
  const COVER_CONFIRM_MS = 30000;   // a shutter takes time to move: wait longer, and answer "sent" in the meantime

  // ---- command execution ----
  // Operations with no state to wait for (lot C2): HA's acknowledgement is the answer, like a scene. Relative settings read the current value first.
  const ACK_OPS = ['stop', 'press', 'set_temperature', 'adjust_temperature', 'play', 'pause', 'volume', 'adjust_volume', 'dock'];
  async function performAck(intent, d) {
    let op = intent.operation, value = intent.value;
    const refuse = text => ({text: d.name + ' : ' + text, state: null, confirmed: false, timings: {}});
    if (op === 'set_temperature' || op === 'adjust_temperature') {
      // The unit and the limits come from Home Assistant. In degrees Fahrenheit nothing is sent: "mets à 22" would mean 22 F. Safer to refuse and say so.
      const [{attributes = {}}, unit] = await Promise.all([connector.readAttributes(d.ref), connector.temperatureUnit?.() ?? '°C']);
      if (unit !== '°C') return refuse(unit ? 'Home Assistant compte en degrés Fahrenheit. Réglez la température dans Home Assistant.' : 'je ne connais pas l’unité de température de Home Assistant. Réglez-la dans Home Assistant.');
      const num = x => typeof x === 'number' && Number.isFinite(x) ? x : null;
      const lo = num(attributes.min_temp) ?? 5, hi = num(attributes.max_temp) ?? 35;
      if (op === 'set_temperature') {
        if (value < lo || value > hi) return refuse('ce réglage accepte de ' + lo + ' à ' + hi + ' degrés.');
      } else {
        const cur = num(attributes.temperature);
        if (cur === null) return refuse('je ne connais pas le réglage actuel. Dites la valeur.');
        const next = Math.min(hi, Math.max(lo, Math.round(cur + value)));
        // A current setting outside the limits must never turn "lower" into "raise" (or the reverse): nothing is sent.
        if ((value < 0 && next > cur) || (value > 0 && next < cur)) return refuse('le réglage actuel (' + cur + ' degrés) est hors des limites ' + lo + ' à ' + hi + '. Dites la valeur.');
        value = next; op = 'set_temperature';
      }
    } else if (op === 'adjust_volume') {
      const cur = (await connector.readAttributes(d.ref)).attributes?.volume_level;
      if (typeof cur !== 'number' || !Number.isFinite(cur)) return refuse('je ne connais pas le réglage actuel. Dites la valeur.');
      value = Math.min(100, Math.max(0, Math.round(cur * 100 + value)));
      op = 'volume';
    }
    let ackMs;
    try { ({ackMs} = await connector.execute(d.ref, op, value)); }
    catch (e) {
      if (e.code === 'timeout') return {text: d.name + ' : commande envoyée, résultat inconnu, vérifie.', state: null, confirmed: false, timings: {ackMs: null, confirmMs: null}};
      throw e;
    }
    const text = {
      stop: d.name + ' ' + agree('arrêté', d) + '.', press: d.name + ' : appui envoyé.', set_temperature: d.name + ' ' + agree('réglé', d) + ' à ' + value + ' degrés.',
      play: d.name + ' : lecture.', pause: d.name + ' : pause.', volume: d.name + ' : volume à ' + value + ' %.', dock: d.name + ' : retour à la base.'
    }[op];
    return {text, state: null, confirmed: true, source: 'ack', timings: {ackMs: r1(ackMs), confirmMs: null}};
  }
  async function perform(intent, owner) {
    const d = byId.get(intent.id), timings = {};
    if (!d) throw new HttpError(409, 'Équipement indisponible');   // the list changed between validation and execution
    if (intent.operation === 'state') {
      const s = await connector.readState(d.ref);
      const text = d.name + ' : ' + (agree(label(s.value, d.type), d) ?? (s.value + (s.unit ? ' ' + s.unit : ''))) + '.';
      return {text, state: s.value, confirmed: null, source: s.source, timings};
    }
    if (intent.operation === 'activate') {
      // A scene or a script has no state to confirm: the honest answer is given only once HA has acknowledged the call (execute resolves).
      const script = d.type === 'script', sceneName = d.name.replace(/^(?:sc[eè]ne|script)\s+/i, ''), noun = script ? 'Script ' : 'Scène ', done = script ? ' lancé.' : ' lancée.';
      let ackMs;
      try { ({ackMs} = await connector.execute(d.ref, 'activate')); }
      catch (e) {
        // Timeout: HA may have run it. Never say "launched" and never replay it.
        if (e.code === 'timeout') return {text: noun + sceneName + ' envoyé' + (script ? '' : 'e') + ', résultat inconnu, vérifie.', state: null, confirmed: false, timings: {ackMs: null, confirmMs: null}};
        throw e;
      }
      return {text: noun + sceneName + done, state: null, confirmed: true, source: 'ack', timings: {ackMs: r1(ackMs), confirmMs: null}};
    }
    if (ACK_OPS.includes(intent.operation)) return performAck(intent, d);
    const op = intent.operation, tArm = performance.now(), traceId = randomUUID();
    const confirmMs = d.type === 'cover' ? Math.max(config.confirmTimeoutMs, COVER_CONFIRM_MS) : config.confirmTimeoutMs;
    const wait = connector.waitForState(d.ref, op, confirmMs); // armed before sending, long delay
    // Observation only: synchronous, no I/O, null when Loxone is not connected. Must stay right before execute().
    const lox = d.loxone ? loxone.arm(d.id, traceId) : null;
    let ackMs, softTimer;
    // Settles with the real confirmation (possibly after the short threshold). Never rejects.
    const final = Promise.resolve(wait).catch(() => ({confirmed: false})).then(c => ({confirmed: Boolean(c.confirmed), confirmMs: c.confirmed ? r1(performance.now() - tArm) : null}));
    // No short threshold when the long delay is not longer: a single answer then, as before.
    const soft = softMs < confirmMs ? new Promise(ok => { softTimer = setTimeout(ok, softMs, null); }) : new Promise(() => {});
    let f;
    try { ({ackMs} = await connector.execute(d.ref, op)); f = await Promise.race([final, soft]); }
    catch (e) { wait.cancel?.(); lox?.cancel(); throw e; }
    finally { clearTimeout(softTimer); }
    timings.ackMs = r1(ackMs);
    const pendingResult = f === null;
    timings.confirmMs = pendingResult ? null : f.confirmMs;
    let loxStatus;
    if (d.loxone) {
      timings.loxMs = lox ? lox.loxMs : null;
      loxStatus = lox ? 'armed' : loxone.status().enabled ? 'down' : 'off';
    }
    // The Loxone trace is written when the change is seen (possibly after the response) or when the window ends.
    // haConfirmMs is the real HA confirmation, even a late one: wait for the final outcome first (bounded by the long delay).
    if (lox) Promise.all([lox.done, final]).then(([{loxMs, reason, loxState, loxOverlap}, fin]) => {
      if (reason === 'cancelled') return;
      traces.append({source: 'loxone', traceId, device: d.id, loxMs, loxState, loxOverlap, haConfirmMs: fin.confirmMs, loxStatus: reason === 'seen' || reason === 'timeout' ? reason : 'down'});
    });
    const okText = spokenName(d) + (d.type === 'cover' ? (op === 'on' ? ' ouvert' : ' fermé') : d.type === 'vacuum' ? (op === 'on' ? ' démarré' : ' arrêté') : op === 'on' ? ' allumé' : ' éteint') + (d.gender === 'f' ? 'e.' : '.');
    if (pendingResult) {
      const entry = registerLate(traceId, owner);
      final.then(fin => {
        entry.finish(fin.confirmed
          ? {confirmed: true, text: okText, state: op, timings: {confirmMs: fin.confirmMs}}
          : {confirmed: false, text: d.name + ' : pas de confirmation. Vérifie l’appareil.', state: null, timings: {confirmMs: null}});
        traces.append({source: 'late', traceId, confirmed: fin.confirmed, confirmMs: fin.confirmMs});
      });
      return {text: d.name + ' : commande envoyée, j’attends la confirmation.', state: null, confirmed: null, pending: true, timings, traceId, loxStatus};
    }
    return f.confirmed
      ? {text: okText, state: op, confirmed: true, timings, traceId, loxStatus}
      : {text: d.name + ' : commande envoyée, état non confirmé.', state: null, confirmed: false, timings, traceId, loxStatus};
  }

  // ---- group phrases (1.3.0): "éteins toutes les lumières", "ferme les volets de la chambre" ----
  // The group is resolved by the engine in one pass over the device list (no network). Here every call starts at once (Promise.allSettled), each with the
  // same confirmation delay and the same state check as a single device. A success is said only for the states that are confirmed.
  const GROUP_WORDS = {light: {noun: ['lumière', 'lumières'], fem: true, on: 'allumé', off: 'éteint'}, cover: {noun: ['volet', 'volets'], fem: false, on: 'ouvert', off: 'fermé'}};
  async function commandOne(d, op) {
    const ms = d.type === 'cover' ? Math.max(config.confirmTimeoutMs, COVER_CONFIRM_MS) : config.confirmTimeoutMs;
    const wait = connector.waitForState(d.ref, op, ms);   // armed before sending, like a single device
    const final = Promise.resolve(wait).catch(() => ({confirmed: false})).then(c => Boolean(c.confirmed));
    try { await connector.execute(d.ref, op); } catch { wait.cancel?.(); return {d, confirmed: false}; }
    return {d, confirmed: await final};
  }
  /** The answer of a group: only confirmed states count as done. `done` = confirmed devices (already in the state, or confirmed after the command). */
  function groupSummary(g, total, done, failed) {
    const w = GROUP_WORDS[g.family], word = w[g.operation] + (w.fem ? 'e' : ''), agreed = n => word + (n > 1 ? 's' : ''), noun = n => w.noun[n > 1 ? 1 : 0];
    if (!failed.length) return done + ' ' + noun(done) + ' ' + agreed(done) + '.';
    const [a, b] = failed.slice(0, 2).map(spokenName), rest = failed.length - 2;
    const who = failed.length === 1 ? a + ' ne répond pas.' : failed.length === 2 ? a + ' et ' + b + ' ne répondent pas.' : a + ', ' + b + ' et ' + rest + ' autre' + (rest > 1 ? 's' : '') + ' ne répondent pas.';
    return (done === 0 ? (w.fem ? 'Aucune ' : 'Aucun ') + noun(1) + ' ' + agreed(1) + ' sur ' + total + '.' : done + ' ' + noun(done) + ' sur ' + total + ' ' + agreed(done) + '.') + ' ' + who;
  }
  async function groupCommand(res, t, parseMs, g, data, owner) {
    const w = GROUP_WORDS[g.family], targets = g.ids.map(id => byId.get(id)).filter(Boolean), op = g.operation, refs = targets.map(d => d.ref);
    const extra = {intent: null, group: {family: g.family, operation: op, scope: g.house ? 'house' : 'room', refs, label: (g.house ? 'Toute la maison' : g.label.bare ?? g.label.of) + ' : ' + w.noun[1]}};
    const answer = (route, r) => respond(res, route, t, parseMs, {confirmed: null, state: null, ...r}, extra);
    const where = g.house ? '' : ' ' + g.label.of;
    if (!targets.length) return answer('local', {text: 'Je ne trouve pas de ' + w.noun[0] + ' ' + (g.house ? 'dans la maison' : g.label.in) + '.', confirmed: false});
    if (targets.length > GROUP_MAX) return answer('local', {text: 'Phrase trop large : ' + targets.length + ' ' + w.noun[1] + '. Précise la pièce.', confirmed: false});
    // Already in the asked state (a live, non-stale state): nothing is sent for it.
    const inState = d => { const st = connector.getState?.(d.ref); return Boolean(st) && st.source !== 'stale' && st.value === op; };
    const todo = targets.filter(d => !inState(d)), already = targets.length - todo.length;
    const word = w[op] + (w.fem ? 'e' : '');
    if (!todo.length) return answer('local', {text: targets.length > 1 ? (w.fem ? 'Toutes les lumières' : 'Tous les volets') + where + ' sont ' + word + 's.' : (w.fem ? 'La lumière' : 'Le volet') + where + ' est ' + word + '.', state: op, confirmed: true});
    const traceId = randomUUID(), tArm = performance.now(), confirmMs = Math.max(...todo.map(d => d.type === 'cover' ? Math.max(config.confirmTimeoutMs, COVER_CONFIRM_MS) : config.confirmTimeoutMs));
    // Every call starts now, none waits for another. Never rejects: a call that fails counts as a device that does not answer.
    const all = Promise.allSettled(todo.map(d => commandOne(d, op))).then(rs => rs.map((x, i) => x.status === 'fulfilled' ? x.value : {d: todo[i], confirmed: false}));
    const finish = rs => { const failed = rs.filter(x => !x.confirmed).map(x => x.d), done = already + rs.length - failed.length; return {text: groupSummary(g, targets.length, done, failed), confirmed: !failed.length, state: failed.length ? null : op}; };
    let softTimer;
    const soft = softMs < confirmMs ? new Promise(ok => { softTimer = setTimeout(ok, softMs, null); }) : new Promise(() => {});
    const f = await Promise.race([all, soft]);
    clearTimeout(softTimer);
    if (f === null) {
      const entry = registerLate(traceId, owner);
      all.then(rs => { const r = finish(rs); entry.finish({...r, timings: {confirmMs: r1(performance.now() - tArm)}}); traces.append({source: 'late', traceId, confirmed: r.confirmed, confirmMs: r1(performance.now() - tArm)}); });
      return answer('local', {text: todo.length + ' commande' + (todo.length > 1 ? 's' : '') + ' envoyée' + (todo.length > 1 ? 's' : '') + ', j’attends la confirmation.', pending: true, traceId, timings: {}});
    }
    return answer('local', {...finish(f), traceId, timings: {confirmMs: r1(performance.now() - tArm)}});
  }

  // ---- alarm execution. Reached by "active l'alarme" (arm) and by a valid signed confirmation (disarm), never by anything else. ----
  const ALARM_TEXT = {arm: 'Alarme activée.', disarm: 'Alarme désactivée.'};
  async function performAlarm(d, op, owner, who) {
    const traceId = randomUUID(), tArm = performance.now();
    const journal = (result, reason) => audit.append({event: op, stage: 'execute', result, reason, traceId, ...who});
    const refuse = (text, reason, result = 'refused') => { journal(result, reason); return {text, status: 'refused', confirmed: false, state: null, timings: {}, traceId}; };
    if (!loxoneControl.enabled) return refuse('L’alarme n’est pas reliée à Loxone.', 'loxone-not-configured');
    const confirmMs = Math.max(config.confirmTimeoutMs, ALARM_CONFIRM_MS);
    // Armed before sending, like every confirmation (ADR 0005). The `armed` state of the control is 1 when armed, 0 when not.
    const watch = loxone.watch(d.id, 'armed', v => Number(v) === (op === 'arm' ? 1 : 0), confirmMs);
    let ackMs, softTimer;
    try { ({ackMs} = await loxoneControl.send(d.ref, op)); }
    catch (e) {
      watch?.cancel();
      if (e.code === 'forbidden') return refuse('Le compte Loxone n\'a pas le droit de commander l\'alarme.', 'loxone-forbidden', 'failed');
      if (e.code === 'not-allowed') return refuse('Commande refusée.', 'not-allowed');
      if (e.code === 'key-mismatch') return refuse('Alarme : la clé du Miniserver a changé, commande refusée. Réinitialise-la au CLI si c’est voulu.', 'loxone-key-mismatch', 'failed');
      journal('failed', e.code ?? 'error');
      // Timeout or unreadable answer: Loxone may have run it. Never say "done" and never replay it.
      if (e.code === 'timeout' || e.code === 'unknown') return {text: 'Alarme : résultat inconnu, vérifie l’alarme.', status: 'failed', confirmed: false, state: null, timings: {}, traceId};
      return {text: 'Alarme : pas de réponse de Loxone, vérifie l’alarme.', status: 'failed', confirmed: false, state: null, timings: {}, traceId};
    }
    journal('sent');   // Loxone accepted the command; the state decides what comes next
    const timings = {ackMs: r1(ackMs), confirmMs: null};
    if (!watch) { journal('unconfirmed', 'no-monitor'); return {text: 'Alarme : commande envoyée, état non confirmé.', status: 'sent', confirmed: false, state: null, timings, traceId}; }
    const final = watch.done.then(r => ({confirmed: r.confirmed, confirmMs: r.confirmed ? r1(performance.now() - tArm) : null}));
    const soft = softMs < confirmMs ? new Promise(ok => { softTimer = setTimeout(ok, softMs, null); }) : new Promise(() => {});
    const f = await Promise.race([final, soft]);
    clearTimeout(softTimer);
    const okText = ALARM_TEXT[op], state = op === 'arm' ? 'armed' : 'disarmed';
    if (f === null) {
      const entry = registerLate(traceId, owner);
      final.then(fin => {
        journal(fin.confirmed ? 'confirmed' : 'unconfirmed', fin.confirmed ? 'late' : 'timeout');
        entry.finish(fin.confirmed ? {confirmed: true, status: 'ok', text: okText, state, timings: {confirmMs: fin.confirmMs}}
          : {confirmed: false, status: 'sent', text: 'Alarme : pas de confirmation. Vérifie l’alarme.', state: null, timings: {confirmMs: null}});
      });
      return {text: 'Alarme : commande envoyée, j’attends la confirmation.', status: 'pending', confirmed: null, pending: true, state: null, timings, traceId};
    }
    timings.confirmMs = f.confirmMs;
    journal(f.confirmed ? 'confirmed' : 'unconfirmed', f.confirmed ? undefined : 'timeout');
    return f.confirmed ? {text: okText, status: 'ok', confirmed: true, state, timings, traceId}
      : {text: 'Alarme : commande envoyée, état non confirmé.', status: 'sent', confirmed: false, state: null, timings, traceId};
  }

  // "active l'alarme" runs. "désactive l'alarme" never runs here: it opens a challenge that only a signature of a registered phone can close.
  async function alarmCommand(req, res, t, parseMs, intent, auth) {
    const d = byId.get(intent.id);
    if (!d || !canAlarm(d)) throw new HttpError(409, 'Équipement indisponible');
    const who = whoOf(req, auth), traceId = randomUUID();
    // The rate limit comes before any write to the journal: a flood cannot fill it.
    const limited = () => respond(res, 'local', t, parseMs, {text: 'Trop de demandes. Réessaie dans une minute.', status: 'refused', confirmed: false, state: null, traceId}, {intent});
    if (intent.operation === 'arm') return (armRate(ownerOf(auth)) ? respond(res, 'local', t, parseMs, await performAlarm(d, 'arm', ownerOf(auth), who), {intent}) : limited());
    if (!disarmRate(ownerOf(auth))) return limited();
    const deny = (reason, text) => { audit.append({event: 'disarm', stage: 'request', result: 'refused', reason, traceId, ...who}); return respond(res, 'local', t, parseMs, {text, status: 'refused', confirmed: false, state: null, traceId}, {intent}); };
    const held = auth.session ? keys.sessionStatus(auth.session.id) : null;
    if (held !== 'active') return deny(auth.session ? (held ? 'key-pending' : 'no-key') : 'no-session',
      held ? 'Ce téléphone attend l’approbation du propriétaire.' : 'Désactivation possible seulement depuis l’application du téléphone.');
    // No journal, no disarm: the line is written before the challenge exists.
    if (!audit.append({event: 'disarm', stage: 'request', result: 'challenge', traceId, ...who})) return respond(res, 'local', t, parseMs, {text: 'Désactivation impossible : le journal de l’alarme est indisponible.', status: 'refused', confirmed: false, state: null, traceId}, {intent});
    const c = challenges.issue(auth.session.id, d.id, traceId);
    return respond(res, 'local', t, parseMs, {text: 'Confirme avec ton empreinte.', status: 'needs-confirmation', confirm: 'biometric', ...c, confirmed: null, state: null, traceId}, {intent});
  }

  function respond(res, route, started, parseMs, r, extra = {}) {
    const serverMs = r1(performance.now() - started), traceId = r.traceId ?? randomUUID();
    const timings = {parseMs: r1(parseMs), ackMs: r.timings?.ackMs ?? null, confirmMs: r.timings?.confirmMs ?? null, serverMs,
      ...(r.timings && 'loxMs' in r.timings ? {loxMs: r.timings.loxMs} : {})};
    const {timings: _t, loxStatus, ...rest} = r;
    // Who answered: Talkaz (the local engine), Home Assistant (Assist fallback), or the AI (a proposal to confirm). Shown quietly on the phone.
    const answeredBy = extra.answeredBy ?? (route === 'ai-proposal' ? 'ai' : route === 'ha' ? 'ha' : 'talkaz');
    send(res, 200, {...rest, ...extra, answeredBy, ...(loxStatus ? {loxStatus} : {}), route, timings, serverMs, traceId});
    // The phrase of the administrator's page: one push in memory, never on the disk. A live partial transcription is not a phrase.
    const ph = res.talkazPhrase;
    if (ph) {
      const dev = extra.intent?.id ? byId.get(extra.intent.id) : null, grp = extra.group;
      phrases.push({at: new Date().toISOString(), text: ph.text, device: dev ? {name: dev.name, ref: dev.ref ?? dev.id} : grp ? {name: grp.label, ref: 'groupe'} : null, refs: grp?.refs, operation: extra.intent?.operation ?? grp?.operation, value: extra.intent?.value,
        by: r.status === 'refused' ? 'refused' : route === 'ambiguous' ? 'ambiguous' : answeredBy === 'ha' ? 'assist' : answeredBy === 'ai' ? 'ai' : route === 'local' ? 'talkaz' : 'none', phone: ph.phone});
    }
    // Fire-and-forget trace; never awaited, never on the critical path.
    // A group phrase is traced with the list of its refs. The phrase itself stays in memory (phrase history), never on disk.
    traces.append({source: 'server', traceId, route, confirmed: r.confirmed ?? null, ...(r.pending ? {pending: true} : {}), ...(extra.group ? {device: extra.group.refs.join(' '), refs: extra.group.refs} : {}),   // the phrase itself stays in memory (phrase history), never on disk
      transport: connector.status().transport, ...(loxStatus ? {loxStatus} : {}), ...timings});
  }

  // Model routes: authenticated like commands (checked by the caller). The zip is streamed, never held in memory.
  function handleModel(req, res, path, auth) {
    const info = model.info();
    if (path === '/api/model/grammar') { const g = grammarOf(); return send(res, 200, null, {}, g.body); }
    if (path !== '/api/model/manifest' && path !== '/api/model/zip') return send(res, 404, {error: 'Route inconnue'});
    if (!info) return send(res, 404, {error: 'model_unavailable'});
    if (path === '/api/model/manifest') return send(res, 200, {name: info.name, zipSha256: info.zipSha256, zipSize: info.zipSize, grammarSha256: grammarOf().sha});
    // Two caps per session and hour: full downloads (start at byte 0) and all zip requests, resumed ones included.
    const who = ownerOf(auth);
    serveFile(req, res, {file: info.file, size: info.zipSize, sha: info.zipSha256, type: 'application/zip', allow: start => zipAllRate(who) && (start !== 0 || zipRate(who))});
  }

  // App routes (lot D1): same checks as the model. `latest` is what the phone compares with its own versionCode.
  function handleApp(req, res, path, auth) {
    const info = apk.info();
    if (path !== '/api/app/latest' && path !== '/api/app/apk') return send(res, 404, {error: 'Route inconnue'});
    if (!info) return send(res, 404, {error: 'app_unavailable'});
    if (path === '/api/app/latest') return send(res, 200, {versionCode: info.versionCode, versionName: info.versionName, sha256: info.sha256, size: info.size});
    const who = ownerOf(auth);
    serveFile(req, res, {file: info.file, size: info.size, sha: info.sha256, type: 'application/vnd.android.package-archive', allow: start => apkAllRate(who) && (start !== 0 || apkRate(who)),
      headers: {'Content-Disposition': 'attachment; filename="talkaz.apk"'}});
  }

  async function handleApi(req, res, path) {
    const method = req.method;
    if (method === 'GET' && path === '/api/health') return send(res, 200, {ok: true, version: VERSION});
    // Public identity of the house (also in the QR): lets a phone check it reached the right house after pinning.
    if (method === 'GET' && path === '/api/home') return send(res, 200, {homeId, name: homeName, version: VERSION});

    // Joining with a one-shot token (commissioning or invitation). The token replaces the shared key: each phone gets its own session.
    if (method === 'POST' && path === '/api/join') {
      if (!originOk(req)) throw new HttpError(403, 'Origine refusée');
      const ip = clientIp(req);
      if (!joinRate(ip)) return send(res, 429, {error: 'Trop de tentatives. Réessaie dans une minute.', reason: 'rate-limited'}, {'Retry-After': '60'});
      const data = await readBody(req);
      const r = await homeAdmin.join({token: data?.token, label: data?.label, ip, maxSessions});
      return send(res, r.status, r.body, r.sessionToken ? {'Set-Cookie': sessionCookie(r.sessionToken)} : {});
    }

    if (method === 'POST' && path === '/api/session') {
      if (!config.key) throw new HttpError(400, 'Aucune clé d’accès configurée');
      if (!originOk(req)) throw new HttpError(403, 'Origine refusée');
      const ip = clientIp(req);
      // Reserve the attempt synchronously (before awaiting the body) so parallel requests cannot bypass the limit.
      const list = recentFailures(ip);
      if (list.length >= LOGIN_MAX_FAILURES) return send(res, 429, {error: 'Trop de tentatives. Réessayez dans une minute.'}, {'Retry-After': '60'});
      const slot = now() + Math.random() * 1e-3;
      list.push(slot); failures.set(ip, list);
      if (failures.size > 1000) failures.delete(failures.keys().next().value);
      const data = await readBody(req);
      if (typeof data?.key !== 'string' || !sameSecret(data.key, config.key)) return send(res, 401, {error: 'Clé d’accès invalide'});
      const cur = failures.get(ip), at = cur ? cur.indexOf(slot) : -1;   // success: release the reserved attempt
      if (at >= 0) cur.splice(at, 1);
      // Caps (ADR 0008): sessions are the way in to pairing, so their number and their creation rate are bounded. The owner purges them at the CLI.
      if (sessions.list().length >= maxSessions) return send(res, 429, {error: 'Trop de sessions actives. Le propriétaire peut en révoquer une : revoke <id> (voir list)'});
      if (!loginRate('all')) return send(res, 429, {error: 'Trop de connexions. Réessayez plus tard.'}, {'Retry-After': '3600'});
      const {token, session} = await sessions.create(typeof data.label === 'string' ? data.label.trim() : undefined);
      return send(res, 200, {id: session.id, label: session.label, expiresAt: new Date(session.expiresAt).toISOString()}, {'Set-Cookie': sessionCookie(token)});
    }

    const auth = authenticate(req);
    if (!auth) return send(res, 401, {error: 'Clé d’accès requise'});
    // Hourly sliding renewal: refresh the browser cookie too (Max-Age follows the new expiry).
    if (auth.renewed) res.setHeader('Set-Cookie', sessionCookie(auth.token, Math.min(SLIDING_MS, Math.max(0, auth.session.expiresAt - now())) / 1000 | 0));
    if (auth.via === 'cookie' && !['GET', 'HEAD', 'OPTIONS'].includes(method) && !originOk(req)) return send(res, 403, {error: 'Origine refusée'});

    if (method === 'GET' && path === '/api/config') {
      return send(res, 200, {version: VERSION, mode: config.mode, aiEnabled: Boolean(config.ai), connector: connector.status(), loxone: loxone.status(), sync: sync ? sync.status() : null, deviceSource: config.deviceSource ?? 'devices_json', assist: (a => ({enabled: a.enabled, active: a.active, reason: a.reason}))(assist.state()),
        hint: hintOf(),
        devices: devices.map(d => ({id: d.id, name: d.name, aliases: d.aliases, room: d.room ?? null, type: d.type, canControl: canControl(d)}))});
    }
    if (method === 'GET' && path.startsWith('/api/model/')) return handleModel(req, res, path, auth);
    if (method === 'GET' && path.startsWith('/api/app/')) return handleApp(req, res, path, auth);
    if (method === 'POST' && path === '/api/command') {
      const data = await readBody(req), t = performance.now();
      if (typeof data?.text !== 'string' || data.text.length > 300) throw new HttpError(400, 'Commande invalide');
      if (data.partial !== true) res.talkazPhrase = {text: data.text, phone: auth.session?.label};
      const resolved = resolveIntent(data.text, devices), intent = resolved?.intent, parseMs = performance.now() - t;
      // Master rule: a live transcription (`partial: true`) never runs an action, for one device, a group, the alarm or a pronoun. Nothing is sent to a connector.
      if (data.partial === true && !resolved?.ambiguous && (resolved?.group || intent || pronounOperation(data.text))) return respond(res, 'unrecognized', t, parseMs, {text: 'Transcription provisoire : rien n’est exécuté.', confirmed: null, state: null}, {intent: null});
      if (resolved?.group) return groupCommand(res, t, parseMs, resolved.group, data, ownerOf(auth));
      // Several devices match: nothing runs, the user is asked which one.
      if (resolved?.ambiguous) return respond(res, 'ambiguous', t, parseMs, {text: askWhich(resolved.ambiguous), confirmed: null, state: null},
        {intent: null, ambiguous: resolved.choices.slice(0, 8)});
      if (intent?.operation === 'arm' || intent?.operation === 'disarm') return alarmCommand(req, res, t, parseMs, intent, auth);
      if (intent) { const r = await perform(intent, ownerOf(auth)); rememberLast(auth, r, intent); return respond(res, 'local', t, parseMs, r, {intent}); }
      const pronoun = pronounOperation(data.text);
      if (pronoun) {
        const owner = auth.session?.id, last = owner ? lastDevice.get(owner) : null, fresh = last && now() - last.at <= LAST_MS ? last : null;
        const target = fresh ? pronounIntent(pronoun, fresh.id, devices) : null;
        if (!target) { if (last && !fresh) forgetLast(owner); return respond(res, 'no-target', t, parseMs, {text: 'Je ne sais pas de quel appareil tu parles. Dis son nom.', confirmed: null, state: null}, {intent: null}); }
        const r = await perform(target, owner); rememberLast(auth, r, target, fresh.at);
        return respond(res, 'local', t, parseMs, r, {intent: target});
      }
      // Safety net: the local Assist agent of Home Assistant. Final phrases only (`partial: true` is a live transcription), never with a sensitive word.
      // Not asked either: a phrase that Talkaz rejected on purpose (negation, condition), or that names a device the owner keeps away from the voice.
      // A word outside the phone's closed vocabulary ("[unk]"): what the engine understood above runs as before. Past that point nothing guesses (no Assist, no AI).
      const unk = /\[unk\]/i.test(data.text);
      if (!unk && data.partial !== true && !isSensitiveText(data.text) && !blocksFallback(data.text, devices, sync?.assist().blocked)) {
        const h = await assist.ask(data.text, whoOf(req, auth));
        if (h) return respond(res, 'ha', t, parseMs, {text: h.text, confirmed: h.confirmed, state: null}, {intent: null, answeredBy: 'ha', haTargets: h.targets.slice(0, 8)});
      }
      if (unk) return respond(res, 'unrecognized', t, parseMs, {text: unknownWordOf(), confirmed: null, state: null}, {intent: null, proposal: null});
      const proposal = await suggest(data.text).catch(() => null);
      return respond(res, proposal ? 'ai-proposal' : 'unrecognized', t, parseMs, {
        text: proposal ? 'Confirmez cette intention avant exécution.' : notUnderstoodOf(),
        confirmed: null, state: null}, {intent: proposal, proposal});
    }
    if (method === 'GET' && path === '/api/me') { const r = homeAdmin.me(auth); return send(res, r.status, r.body); }
    // ---- administration by the admins' phones: every action is signed by an approved, attested key ----
    if (path.startsWith('/api/admin/')) {
      const who = clientIp(req);
      if (!auth.session) return send(res, 403, {error: 'Session requise', reason: 'no-session'});
      if (method === 'GET' && path === '/api/admin/devices') { const r = homeAdmin.devices(auth); return send(res, r.status, r.body); }
      if (method === 'POST' && (path === '/api/admin/request' || path === '/api/admin/confirm')) {
        if (!adminRate(auth.session.id)) return send(res, 429, {error: 'Trop de demandes. Réessaie dans une minute.', reason: 'rate-limited'}, {'Retry-After': '60'});
        const data = await readBody(req);
        const r = path === '/api/admin/request' ? homeAdmin.request(auth, data) : await homeAdmin.confirm(auth, data, who);
        return send(res, r.status, r.body, r.clearCookie ? {'Set-Cookie': clearCookie()} : {});
      }
      return send(res, 404, {error: 'Route inconnue'});
    }
    // ---- phone key: attested by the hardware, then approved by the owner (CLI) or by an admin. Pending keys sign nothing. ----
    if (method === 'POST' && path === '/api/device-key/challenge') {
      if (!auth.session) return send(res, 403, {error: 'Session requise'});
      if (!pairingOpen(auth.session)) return send(res, 403, {error: 'Appairage trop tardif : reconnecte l’application.'});
      if (!pairRate(auth.session.id)) return send(res, 429, {error: 'Trop de demandes.'}, {'Retry-After': '60'});
      return send(res, 200, nonces.issue(auth.session.id));
    }
    if (method === 'POST' && path === '/api/device-key') {
      if (!auth.session) return send(res, 403, {error: 'Session requise'});
      const who = whoOf(req, auth);
      if (!pairRate(auth.session.id)) return send(res, 429, {error: 'Trop de demandes.'}, {'Retry-After': '60'});
      const data = await readBody(req);
      const TEXTS = {'key-rate': 'Trop de demandes d’empreinte pour ce téléphone. Réessaie dans une heure.', 'apk-cert-missing': 'Appairage impossible : l’empreinte du certificat de l’APK (APK_CERT_SHA256) n’est pas configurée sur le serveur.', 'status-unavailable': 'Appairage impossible : la liste de statut des clés Android de Google est indisponible. Réessaie plus tard.', 'pending-limit': 'Trop de clés en attente d’approbation. Réessaie dans 10 minutes.'};
      const refuse = (reason, status = 403) => { audit.append({event: 'key', stage: 'register', result: 'refused', reason, ...who}); return send(res, status, {error: TEXTS[reason] ?? 'Attestation refusée.', reason}); };
      if (!pairingOpen(auth.session)) return refuse('too-late');
      const label = typeof data?.label === 'string' ? data.label : undefined;
      if (apkMissing()) return refuse('apk-cert-missing');   // the signing certificate of the APK must be set to pair a phone
      if (!await statusList.ensureUsable()) return refuse('status-unavailable');
      const r = verifyAttestation(data?.chain, bytes => nonces.consume(bytes, auth.session.id));
      if (!r.ok) return refuse(r.reason);
      const st = statusList.check(r.serials);
      if (!st.ok) return refuse(st.reason);
      if (!keyAddRate(auth.session.id)) return refuse('key-rate', 429);
      const added = keys.addPending(auth.session.id, {spki: r.publicKey, label, ip: who.ip, level: r.level});
      for (const old of added.revoked) audit.append({event: 'key', stage: 'revoke', result: 'ok', reason: 'replaced', keyId: old, ...who});
      audit.append({event: 'key', stage: 'register', result: 'pending', keyId: added.keyId, label: keys.labelOf(added.keyId), ...who});
      // The first phone of a house (commissioned with the one-shot code shown by the installer page) gets its key approved at once: no admin exists
      // yet to approve it. The attestation above was checked all the same. Once, and only if no other key waits (approve refuses several).
      if (accounts.device(auth.session.id)?.autoApprove) {
        accounts.clearAutoApprove(auth.session.id);
        const ok = keys.approve(added.keyId, added.code);
        if (ok.key) {
          audit.append({event: 'key', stage: 'approve', result: 'ok', reason: 'commissioning', keyId: added.keyId, label: ok.key.label, ...who});
          adminAudit.append({event: 'approve-key', stage: 'execute', result: 'ok', reason: 'commissioning', keyId: added.keyId, label: ok.key.label, ...who});
          return send(res, 200, {keyId: added.keyId, status: 'active'});
        }
      }
      notifyOwner('Nouvelle clé de téléphone (clé ' + added.keyId + '), IP ' + who.ip + '. Comparez le code dans Talkaz, Appareils.');
      sweepNotifications();
      return send(res, 200, {keyId: added.keyId, status: 'pending'});
    }
    const ks = method === 'GET' && path.match(/^\/api\/device-key\/([A-Za-z0-9_-]{1,40})$/);
    if (ks) {
      const status = auth.session ? keys.statusOf(ks[1], auth.session.id) : null;
      return status ? send(res, 200, {status}) : send(res, 404, {error: 'Clé inconnue'});
    }
    if (method === 'POST' && path === '/api/alarm/confirm') {
      const data = await readBody(req), t = performance.now(), who = whoOf(req, auth);
      // Rate limit first (by session, else by address): a flood never reaches the journal.
      if (!confirmRate(auth.session?.id ?? who.ip)) return send(res, 429, {error: 'Trop de tentatives. Réessaie dans une minute.'}, {'Retry-After': '60'});
      const keyId = typeof data?.keyId === 'string' ? data.keyId : undefined;
      const deny = (reason, extra = {}) => { audit.append({event: 'disarm', stage: 'confirm', result: 'refused', reason, ...who, ...extra}); return send(res, 403, {error: 'Confirmation refusée.'}); };
      if (!auth.session) return deny('no-session');
      const taken = challenges.take(data?.challengeId, auth.session.id);   // removed now, whatever follows
      if (!taken.ok) return deny(taken.reason, {keyId});
      const key = keys.get(keyId, auth.session.id);   // active keys of this session only
      if (!key) return deny(keys.statusOf(keyId, auth.session.id) === 'pending' ? 'key-pending' : 'unknown-key', {keyId});
      if (!verifySignature(key, taken.challenge.bytes, data.signature)) return deny('bad-signature', {keyId});
      const d = byId.get(taken.challenge.deviceId);
      if (!d || !canAlarm(d)) return deny('device-gone', {keyId});
      const info = {keyId, label: keys.labelOf(keyId)};
      if (!audit.append({event: 'disarm', stage: 'confirm', result: 'accepted', traceId: taken.challenge.traceId, ...who, ...info})) return send(res, 403, {error: 'Confirmation refusée.'});   // no journal, no disarm
      return respond(res, 'confirmed', t, 0, await performAlarm(d, 'disarm', ownerOf(auth), {...who, ...info}), {intent: {operation: 'disarm', id: d.id}});
    }
    const lp = method === 'GET' && path.match(/^\/api\/command\/([0-9a-f-]{36})\/result$/);
    if (lp) {
      const entry = late.get(lp[1]);
      if (!entry || entry.owner !== ownerOf(auth) || (entry.result && entry.expiresAt <= now())) return send(res, 404, {error: 'Résultat inconnu ou expiré'});
      return send(res, 200, entry.result ?? await entry.done);
    }
    if (method === 'POST' && path === '/api/execute') {
      const data = await readBody(req), t = performance.now();
      const intent = validateIntent(data, devices);
      if (!intent) throw new HttpError(400, 'Intention interdite');
      return respond(res, 'confirmed', t, 0, await perform(intent, ownerOf(auth)), {intent});
    }
    if (method === 'POST' && path === '/api/metrics') {
      const row = sanitizeClientTrace(await readBody(req));
      traces.append(row);
      return send(res, 200, {ok: true});
    }
    if (method === 'GET' && path === '/api/benchmarks') {
      const q = new URL(req.url, 'http://x').searchParams, since = q.get('since') || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10), format = q.get('format') || 'json';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new HttpError(400, 'Date invalide');
      if (!['json', 'csv'].includes(format)) throw new HttpError(400, 'Format invalide');
      const rows = await traces.readRows(since);
      if (format === 'csv') {
        res.writeHead(200, {'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="habitat-voice-benchmarks.csv"'});
        return res.end(toCsv(rows));
      }
      return send(res, 200, {segments: aggregate(rows), count: rows.length, rows: rows.slice(-5000)});
    }
    if (method === 'GET' && path === '/api/sessions') {
      const cur = auth.session?.id;
      return send(res, 200, {sessions: sessions.list().map(s => ({id: s.id, label: s.label, createdAt: new Date(s.createdAt).toISOString(), lastSeenAt: new Date(s.lastSeenAt).toISOString(), expiresAt: new Date(s.expiresAt).toISOString(), current: s.id === cur}))});
    }
    const del = method === 'DELETE' && path.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,40})$/);
    if (del) {
      // Only the session itself (or the owner at the CLI) can end a session: the shared key alone cannot cut a phone off.
      if (auth.session?.id !== del[1]) return send(res, 403, {error: 'Révocation réservée à la session elle-même ou au propriétaire (CLI)'});
      const lastDel = homeAdmin.lastAdmin(del[1]); if (lastDel) return send(res, lastDel.status, lastDel.body);   // the only admin cannot leave
      if (!await sessions.revoke(del[1])) return send(res, 404, {error: 'Session inconnue'});
      keys.removeSession(del[1]); accounts.removeDevice(del[1]); forgetLast(del[1]);
      return send(res, 200, {ok: true}, auth.session?.id === del[1] ? {'Set-Cookie': clearCookie()} : {});
    }
    if (method === 'POST' && path === '/api/logout') {
      const lastOut = auth.session ? homeAdmin.lastAdmin(auth.session.id) : null;
      if (lastOut) return send(res, lastOut.status, lastOut.body);
      if (auth.session) { await sessions.revoke(auth.session.id); keys.removeSession(auth.session.id); accounts.removeDevice(auth.session.id); forgetLast(auth.session.id); }
      return send(res, 200, {ok: true}, {'Set-Cookie': clearCookie()});
    }
    return send(res, 404, {error: 'Route inconnue'});
  }

  async function handleStatic(req, res, path) {
    let rel;
    try { rel = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1)); } catch { res.writeHead(404); return res.end(); }
    const full = resolve(publicDir, rel);
    if (req.method !== 'GET' || !full.startsWith(publicDir) || rel.split(/[\\/]/).some(p => p.startsWith('.')) || !mime[extname(full)]) { res.writeHead(404); return res.end(); }
    let bytes;
    try { bytes = await readFile(full); } catch { res.writeHead(404); return res.end(); }
    res.writeHead(200, {'Content-Type': mime[extname(full)], 'Cache-Control': 'no-cache'});
    res.end(bytes);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Content-Security-Policy', CSP);
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (path.startsWith('/api/')) await handleApi(req, res, path); else await handleStatic(req, res, path);
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError || e.status === 400) return send(res, e.status, {error: e.message});
      const status = e.name === 'ConnectorError' ? 502 : 500;
      send(res, status, {error: NEUTRAL});
      log('Erreur requête: ' + (e.code || e.name));
    }
  });

  // The installer page: its own listener, only for the ingress gateway. Not behind Caddy, never on the phones' port.
  const ingressServer = config.ingress ? createIngressServer({allowed: config.ingress.allowed, admin: homeAdmin, accounts, sessions, connector, loxone, config, homeId, homeName, version: VERSION, tlsInfo, addresses, requireUser: config.ingress.requireUser !== false, log, assist, sync, apk, voiceAllow, phrases, journal: row => adminAudit.append(row),
    alarmFiles: [config.alarmEventsFile ?? join(dirname(auditFile), 'alarm-events.jsonl'), auditFile]}) : null;

  return {
    server, ingressServer, phrases, assist, sessions, connector, traces, loxone, sync, model, apk, accounts, homeAdmin, homeId, adminAudit,
    /** Context of the owner commands run inside the server (add-on stdin). */
    adminContext: () => ({sessions, keys, pin, audit, accounts, adminAudit, resetLoginLimit: () => loginRate.reset(), now, onKeysChanged: () => sweepNotifications()}),
    get devices() { return devices; },
    async listen() {
      sync?.start();   // before the connector: the first snapshot triggers the first synchronisation
      await connector.start(devices);
      sessions.startWatching();
      // A session revoked by the CLI or expired takes its keys with it.
      const prune = () => { try { const live = new Set(sessions.list().map(s => s.id)); for (const [o, v] of lastDevice) if (now() - v.at > LAST_MS || (o.length > 8 && !live.has(o))) lastDevice.delete(o); } catch { /* next minute */ } try { const ids = new Set(sessions.list().map(s => s.id)); keys.prune(ids); accounts.prune(ids); } catch { /* retried next minute */ } };
      prune(); pruneTimer = setInterval(() => { prune(); sweepNotifications(); }, 60000); pruneTimer.unref();
      loxone.start();   // background: never delays startup or commands
      if (config.mode === 'ha' && hasAlarm()) statusList.start();   // outgoing request, once a day, never on a command
      if (apkMissing()) log('Alarme : APK_CERT_SHA256 absente. Aucun téléphone ne peut être appairé tant qu\'elle n\'est pas renseignée (option apk_cert_sha256 du module).');
      if (ingressServer) await new Promise((ok, fail) => { ingressServer.once('error', fail); ingressServer.listen(config.ingress.port, config.ingress.host, ok); });
      await new Promise((ok, fail) => { server.once('error', fail); server.listen(config.port, config.host, ok); });
      return server.address().port;
    },
    async close() {
      await new Promise(ok => { server.close(ok); server.closeAllConnections?.(); });
      if (ingressServer?.listening) await new Promise(ok => { ingressServer.close(ok); ingressServer.closeAllConnections?.(); });
      const syncDone = sync?.stop();   // stops at once; a run in flight ends when the connector closes
      clearInterval(pruneTimer); await statusList.stop();
      await Promise.all([loxone.stop(), connector.stop()]); await syncDone; await sessions.close(); await traces.flush(); await keys.close(); await audit.flush();
    }
  };
}
