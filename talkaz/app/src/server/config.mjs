// Environment parsing and startup safety checks.
import {homedir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MODEL_NAME} from './model.mjs';
import {cleanHomeName} from './home.mjs';
import {parseAddressList} from './addresses.mjs';

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];

function intIn(env, name, def, min, max) {
  if (env[name] === undefined || env[name] === '') return def;
  const n = Number(env[name]);
  if (!Number.isInteger(n) || n < min || n > max) throw Error(name + ' invalide');
  return n;
}

// Read-only Loxone observation: active only in HA mode with all three LOXONE_* values and a valid host.
function loxoneConfig(env, mode) {
  const {LOXONE_URL: url, LOXONE_USER: user, LOXONE_PASSWORD: password} = env;
  if (mode !== 'ha' || !url || !user || !password) return null;
  const host = url.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
  // LOXONE_VISU_PASSWORD: only if the owner turns on the visualisation password of the alarm control (isSecured).
  const pinned = (env.LOXONE_PUBLIC_KEY_SHA256 ?? '').replace(/[:\s]/g, '').toLowerCase();   // SHA-256 of the Miniserver RSA key, set by hand (else pinned at the first connection)
  if (pinned && !/^[0-9a-f]{64}$/.test(pinned)) throw Error('LOXONE_PUBLIC_KEY_SHA256 invalide (64 caractères hexadécimaux)');
  return /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) ? {host, user, password, ...(env.LOXONE_VISU_PASSWORD ? {visuPassword: env.LOXONE_VISU_PASSWORD} : {}), ...(pinned ? {publicKeySha256: pinned} : {})} : null;
}

/**
 * Access to Home Assistant. With `homeassistant_api: true` the Supervisor gives each module a token (SUPERVISOR_TOKEN) and a proxy:
 * REST at http://supervisor/core/api, WebSocket at ws://supervisor/core/websocket. A long-lived token (HA_TOKEN) stays possible and wins:
 * the house that already has one does not change. Without any token the module cannot start in ha mode.
 */
function haAccess(env) {
  if (env.HA_TOKEN) return {haUrl: env.HA_URL?.replace(/\/$/, ''), haToken: env.HA_TOKEN, haWsUrl: null, haVia: 'token'};
  if (env.SUPERVISOR_TOKEN) {
    const base = (env.SUPERVISOR_URL || 'http://supervisor').replace(/\/$/, '');
    return {haUrl: base + '/core', haToken: env.SUPERVISOR_TOKEN, haWsUrl: base.replace(/^http/, 'ws') + '/core/websocket', haVia: 'supervisor'};
  }
  return {haUrl: env.HA_URL?.replace(/\/$/, ''), haToken: '', haWsUrl: null, haVia: 'token'};
}

// Installer page: a second listener, only for the ingress gateway of the Supervisor (172.30.32.2). Off unless INGRESS_PORT is set.
function ingressConfig(env) {
  if (env.INGRESS_PORT === undefined || env.INGRESS_PORT === '') return null;
  return {port: intIn(env, 'INGRESS_PORT', 8099, 0, 65535), host: env.INGRESS_HOST || '0.0.0.0',
    allowed: (env.INGRESS_ALLOWED || '172.30.32.2').split(/[\s,]+/).filter(Boolean),
    requireUser: env.INGRESS_REQUIRE_USER !== '0'};   // X-Remote-User-Id of the Supervisor is required (see ingress.mjs)
}

export function loadConfig(env = process.env) {
  const home = join(homedir(), '.habitat-voice');
  const mode = env.MODE || 'demo', host = env.HOST || '127.0.0.1', key = env.APP_KEY || '';
  if (!['demo', 'ha'].includes(mode)) throw Error('MODE invalide');
  // The shared key is legacy (1.0): optional. Set, it must still be strong. Without it nobody pairs with a key, only with a token.
  if (key && key.length < 32) throw Error('APP_KEY doit avoir au moins 32 caractères');
  if (mode === 'demo' && !LOOPBACK.includes(host) && !key) throw Error('APP_KEY doit avoir au moins 32 caractères');   // the demo has no token enrolment: outside the loopback it needs the key
  const ha = haAccess(env);
  if (mode === 'ha' && (!ha.haUrl || !ha.haToken)) throw Error('HA_URL / HA_TOKEN requis (ou SUPERVISOR_TOKEN, fourni par l’option homeassistant_api du module)');
  const apk = (env.APK_CERT_SHA256 ?? '').replace(/:/g, '').toLowerCase();
  if (apk && !/^[0-9a-f]{64}$/.test(apk)) throw Error('APK_CERT_SHA256 invalide (64 caractères hexadécimaux)');
  const notifyServices = String(env.NOTIFY_SERVICES ?? '').split(/[,\s]+/).filter(Boolean);
  for (const n of notifyServices) if (!/^notify\.[a-z0-9_]{1,64}$/.test(n)) throw Error('NOTIFY_SERVICES invalide (notify.nom attendu, séparés par des virgules)');
  if (env.NOTIFY_SERVICE && !/^notify\.[a-z0-9_]{1,64}$/.test(env.NOTIFY_SERVICE)) throw Error('NOTIFY_SERVICE invalide (notify.nom attendu)');
  const sessionFile = env.SESSION_FILE || join(home, 'sessions.json');
  return {
    mode, host, key, ...ha,
    port: intIn(env, 'PORT', 8787, 0, 65535),
    deviceFile: env.DEVICE_FILE || 'devices.json',
    sessionFile,
    deviceKeyFile: env.DEVICE_KEY_FILE || join(dirname(sessionFile), 'device-keys.json'),   // public keys of the phones, next to the sessions (ADR 0008)
    alarmAuditFile: env.ALARM_AUDIT_FILE || join(dirname(sessionFile), 'alarm-audit.jsonl'),   // refusals
    alarmEventsFile: env.ALARM_EVENTS_FILE || join(dirname(sessionFile), 'alarm-events.jsonl'),   // what happened: never pushed out by refusals
    loxonePinFile: env.LOXONE_PIN_FILE || join(dirname(sessionFile), 'loxone-key-pin.json'),
    attestStatusFile: env.ATTEST_STATUS_FILE || join(dirname(sessionFile), 'attestation-status.json'),
    apkFile: env.APK_FILE || fileURLToPath(new URL('../../apk/talkaz.apk', import.meta.url)),   // application embarquée (image du module)
    apkMeta: env.APK_META || fileURLToPath(new URL('../../apk/talkaz-apk.json', import.meta.url)),
    modelZip: env.MODEL_ZIP || fileURLToPath(new URL('../../model/' + MODEL_NAME + '.zip', import.meta.url)),   // modèle vocal embarqué (image du module)
    maxSessions: intIn(env, 'MAX_SESSIONS', 20, 1, 1000),
    loginsPerHour: intIn(env, 'LOGINS_PER_HOUR', 10, 1, 10000),
    benchDir: env.BENCH_DIR || join(home, 'benchmarks'),
    haWsTimeoutMs: intIn(env, 'HA_WS_TIMEOUT_MS', 1500, 200, 10000),
    confirmSoftMs: intIn(env, 'CONFIRM_SOFT_MS', 400, 100, 2000),
    confirmTimeoutMs: intIn(env, 'CONFIRM_TIMEOUT_MS', 5000, 100, 10000),
    demoConfirmDelayMs: intIn(env, 'DEMO_CONFIRM_DELAY_MS', 0, 0, 10000),
    // Where the names come from (lot C1). 'exposed': the entities exposed to Assist in Home Assistant, plus devices.json as an override.
    // 'devices_json': the 0.6.0 rules (devices.json and every importable HA entity). Unset: devices_json, so an existing install does not change by itself;
    // the add-on option device_source defaults to 'exposed' for a new house.
    deviceSource: env.DEVICE_SOURCE === 'exposed' ? 'exposed' : 'devices_json',
    // Safety net: the local Assist agent of Home Assistant (lot C3). On unless HA_ASSIST_FALLBACK=false. It switches itself off while a sensitive entity is exposed.
    haAssistFallback: mode === 'ha' && env.HA_ASSIST_FALLBACK !== 'false',
    assistTimeoutMs: intIn(env, 'ASSIST_TIMEOUT_MS', 1500, 100, 5000),
    deviceSync: mode === 'ha' && env.DEVICE_SYNC !== 'off',   // automatic synchronisation with HA (ADR 0007); DEVICE_SYNC=off disables it
    deviceSyncDebounceMs: intIn(env, 'DEVICE_SYNC_DEBOUNCE_MS', 2000, 0, 60000),
    deviceSyncRetryMs: intIn(env, 'DEVICE_SYNC_RETRY_MS', 600000, 1000, 86400000),
    loxone: loxoneConfig(env, mode),
    notifyServices: [...new Set(notifyServices)].slice(0, 10),   // phones of the administrators (Companion app): told when a key waits for approval
    notifyService: /^notify\.[a-z0-9_]{1,64}$/.test(env.NOTIFY_SERVICE ?? '') ? env.NOTIFY_SERVICE : null,   // optional: HA notify service told about each phone key
    homeName: cleanHomeName(env.HOME_NAME),
    homeFile: env.HOME_FILE || join(dirname(sessionFile), 'home.json'),
    accountsFile: env.ACCOUNTS_FILE || join(dirname(sessionFile), 'accounts.json'),
    adminAuditFile: env.ADMIN_AUDIT_FILE || join(dirname(sessionFile), 'admin-audit.jsonl'),   // refusals of the administration
    adminEventsFile: env.ADMIN_EVENTS_FILE || join(dirname(sessionFile), 'admin-events.jsonl'),   // invitations, approvals, removals: never pushed out by refusals
    tlsCertFile: env.TLS_CERT_FILE || null,   // the certificate really served by the proxy; its SPKI fingerprint goes in the QR
    tlsSource: env.TLS_SOURCE === 'option' ? 'option' : 'auto',
    publicPort: intIn(env, 'PUBLIC_PORT', 8443, 1, 65535),   // port of the proxy as the phones see it
    hostAddresses: parseAddressList(env.HOST_ADDRESSES).join(','),
    supervisor: env.SUPERVISOR_TOKEN ? {url: (env.SUPERVISOR_URL || 'http://supervisor').replace(/\/$/, ''), token: env.SUPERVISOR_TOKEN} : null,
    panelMarkFile: env.INGRESS_PANEL_MARK || null,   // written by run.sh: "pending" only at the first start of a new installation (ingress-panel.mjs)
    ingress: ingressConfig(env),
    apkUrl: /^https:\/\/[^\s]{1,300}$/.test(env.APK_URL ?? '') ? env.APK_URL : '',
    apkCertSha256: apk,   // SHA-256 of the APK signing certificate; checked when set
    ai: env.AI_API_KEY && env.AI_MODEL && env.AI_BASE_URL ? {key: env.AI_API_KEY, model: env.AI_MODEL, baseUrl: env.AI_BASE_URL.replace(/\/$/, ''),
      reasoningEffort: ['low', 'medium', 'high'].includes(env.AI_REASONING_EFFORT) ? env.AI_REASONING_EFFORT : null} : null
  };
}
