// Revocation list of the Android attestation keys (ADR 0008).
// Source: https://android.googleapis.com/attestation/status, JSON {"entries": {"<serial, lower-case hex, no leading zero>": {"status": "REVOKED", ...}}}.
// The server fetches it at most once a day (outgoing request only) and keeps a copy next to the sessions. A certificate of a chain
// whose serial is listed is refused. A copy older than 7 days, or none, blocks the REGISTRATION of a key; it never blocks a command.
import {readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync} from 'node:fs';
import {dirname} from 'node:path';

export const STATUS_URL = 'https://android.googleapis.com/attestation/status';
const DAY = 86400000, MAX_BYTES = 8 * 1024 * 1024;
export const serialKey = hex => String(hex).toLowerCase().replace(/^0+(?=.)/, '');

export function createStatusList({file, fetchImpl = fetch, url = STATUS_URL, now = Date.now, log = () => {}, refreshMs = DAY, maxAgeMs = 7 * DAY, timeoutMs = 10000}) {
  let cache = null, running = null, timer = null;
  try { const j = JSON.parse(readFileSync(file, 'utf8')); if (Number.isFinite(j.fetchedAt) && Array.isArray(j.serials)) cache = {fetchedAt: j.fetchedAt, serials: new Set(j.serials)}; } catch { /* no copy yet */ }
  async function fetchNow() {
    try {
      const r = await fetchImpl(url, {signal: AbortSignal.timeout(timeoutMs), redirect: 'error', headers: {Accept: 'application/json'}});
      if (!r.ok) throw Error('HTTP ' + r.status);
      const text = await r.text();
      if (text.length > MAX_BYTES) throw Error('trop gros');
      const entries = JSON.parse(text)?.entries;
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw Error('format');
      const serials = Object.keys(entries).map(serialKey);
      cache = {fetchedAt: now(), serials: new Set(serials)};
      mkdirSync(dirname(file), {recursive: true, mode: 0o700});
      const tmp = file + '.' + process.pid + '.tmp';
      writeFileSync(tmp, JSON.stringify({fetchedAt: cache.fetchedAt, serials}), {mode: 0o600}); chmodSync(tmp, 0o600); renameSync(tmp, file);
      return true;
    } catch (e) { log('Liste de statut des clés Android : récupération impossible (' + (e?.name === 'TimeoutError' ? 'délai dépassé' : e?.message ?? 'erreur') + ')'); return false; }
  }
  const age = () => cache ? now() - cache.fetchedAt : Infinity;
  const fresh = () => { if (!running) running = fetchNow().finally(() => { running = null; }); return running; };
  return {
    /** Background refresh: now if the copy is older than a day, then every hour (the fetch itself happens at most once a day). */
    start() {
      if (age() >= refreshMs) fresh();
      timer = setInterval(() => { if (age() >= refreshMs) fresh(); }, 3600000); timer.unref?.();
    },
    stop() { clearInterval(timer); return running ?? Promise.resolve(); },
    /** For a registration: tries one refresh when the copy is stale (older than 7 days) or missing. */
    async ensureUsable() { if (age() > maxAgeMs) await fresh(); return age() <= maxAgeMs; },
    /** -> {ok: true} | {ok: false, reason: 'status-unavailable' | 'revoked'} */
    check(serialNumbers) {
      if (age() > maxAgeMs) return {ok: false, reason: 'status-unavailable'};
      return serialNumbers.some(s => cache.serials.has(serialKey(s))) ? {ok: false, reason: 'revoked'} : {ok: true};
    },
    ageMs: age
  };
}
