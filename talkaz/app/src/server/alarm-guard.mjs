// Challenges, rate limits and journal of the alarm (ADR 0008). No secret and no raw signature is ever written.
import {randomBytes, randomUUID, verify} from 'node:crypto';
import {mkdirSync, appendFileSync, renameSync, statSync, chmodSync} from 'node:fs';
import {dirname} from 'node:path';

export const CHALLENGE_TTL_MS = 30000, NONCE_TTL_MS = 60000, MAX_CHALLENGES_PER_SESSION = 5, MAX_CHALLENGES_TOTAL = 100, MAX_NONCES_PER_SESSION = 3;

/** One-shot random values bound to a session. Taking a value always removes it: a second try, right or wrong, finds nothing. */
export function createOneShot({now, ttlMs, perSession, total}) {
  const map = new Map();   // id -> {sessionId, bytes, expiresAt, ...extra}
  const sweep = () => { const t = now(); for (const [id, c] of map) if (c.expiresAt <= t) map.delete(id); };
  return {
    add(sessionId, extra = {}) {
      sweep();
      const mine = [...map].filter(([, c]) => c.sessionId === sessionId);
      while (mine.length >= perSession) map.delete(mine.shift()[0]);   // the oldest one goes
      while (map.size >= total) map.delete(map.keys().next().value);
      const id = randomUUID(), bytes = randomBytes(32);
      map.set(id, {sessionId, bytes, expiresAt: now() + ttlMs, ...extra});
      return {id, bytes};
    },
    /** -> {ok: true, entry} or {ok: false, reason}. */
    take(id, sessionId) {
      const c = typeof id === 'string' ? map.get(id) : null;
      if (!c) return {ok: false, reason: 'unknown-challenge'};
      map.delete(id);
      if (c.expiresAt <= now()) return {ok: false, reason: 'expired'};
      if (c.sessionId !== sessionId) return {ok: false, reason: 'wrong-session'};
      return {ok: true, entry: c};
    },
    /** Finds and removes this session's value equal to `bytes`. */
    takeBytes(bytes, sessionId) {
      sweep();
      for (const [id, c] of map) if (c.sessionId === sessionId && c.bytes.equals(bytes)) { map.delete(id); return true; }
      return false;
    },
    get size() { return map.size; }
  };
}

export function createChallenges({now = Date.now, ttlMs = CHALLENGE_TTL_MS} = {}) {
  const s = createOneShot({now, ttlMs, perSession: MAX_CHALLENGES_PER_SESSION, total: MAX_CHALLENGES_TOTAL});
  return {
    issue(sessionId, deviceId, traceId) { const {id, bytes} = s.add(sessionId, {deviceId, traceId}); return {challengeId: id, challenge: bytes.toString('base64'), expiresInMs: ttlMs}; },
    take(challengeId, sessionId) { const r = s.take(challengeId, sessionId); return r.ok ? {ok: true, challenge: r.entry} : r; },
    get size() { return s.size; }
  };
}
/** Nonces for the key attestation: 32 random bytes, 60 s, one use, bound to the session. */
export function createNonces({now = Date.now, ttlMs = NONCE_TTL_MS} = {}) {
  const s = createOneShot({now, ttlMs, perSession: MAX_NONCES_PER_SESSION, total: MAX_CHALLENGES_TOTAL});
  return {issue(sessionId) { return {nonce: s.add(sessionId).bytes.toString('base64'), expiresInMs: ttlMs}; }, consume: (bytes, sessionId) => s.takeBytes(bytes, sessionId)};
}

/** ECDSA P-256 / SHA-256 signature (DER) over the challenge bytes. Never throws. */
export function verifySignature(publicKey, bytes, signatureB64) {
  if (typeof signatureB64 !== 'string' || !/^[A-Za-z0-9+/_-]{1,200}={0,2}$/.test(signatureB64)) return false;
  try { return verify('sha256', bytes, {key: publicKey, dsaEncoding: 'der'}, Buffer.from(signatureB64, 'base64')); } catch { return false; }
}

/** Sliding window per key: true while under the limit (and counts the hit). */
export function createRateLimit({max, windowMs, now = Date.now}) {
  const hits = new Map();
  const check = key => {
    const t = now(), list = (hits.get(key) ?? []).filter(x => t - x < windowMs);
    if (list.length >= max) { hits.set(key, list); return false; }
    list.push(t); hits.set(key, list);
    if (hits.size > 500) hits.delete(hits.keys().next().value);
    return true;
  };
  check.reset = () => hits.clear();
  return check;
}

const FIELDS = ['event', 'stage', 'result', 'reason', 'session', 'keyId', 'label', 'ip', 'traceId', 'via', 'count', 'target', 'role'];
export const AUDIT_MAX_BYTES = 1024 * 1024, EVENT_FILES_KEPT = 10, REFUSALS_PER_MINUTE = 60;

function appendRotating(file, line, maxBytes, keep) {
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  let size = 0; try { size = statSync(file).size; } catch { /* new file */ }   // the size is read on disk: the CLI and the server share the file
  if (size + line.length > maxBytes) {
    for (let i = keep - 1; i >= 1; i--) { try { renameSync(i === 1 ? file : file + '.' + (i - 1), file + '.' + i); } catch { /* missing */ } }
    if (keep === 1) { try { renameSync(file, file + '.1'); } catch { /* nothing */ } }
  }
  appendFileSync(file, line, {mode: 0o600}); chmodSync(file, 0o600);
}

/**
 * Two journals, mode 600 (ADR 0008). Synchronous: the line is on disk when append returns.
 *  - `eventsFile` (alarm-events.jsonl): what happened (disarm accepted, command sent, key registered, approved or revoked).
 *    Refusals never write here, so a flood cannot push these lines out. Rotation at 1 MB, 10 files kept.
 *  - `file` (alarm-audit.jsonl): refusals, at most 60 lines per minute for the whole server, then one line "N refus ignorés".
 *    Rotation at 1 MB, one older file kept.
 * append() returns false when a line that must be kept could not be written; the caller then refuses a disarm.
 */
export function createAlarmAudit({file, eventsFile = file.replace(/[^/\\]*$/, 'alarm-events.jsonl'), now = Date.now, log = () => {}, maxBytes = AUDIT_MAX_BYTES, refusalsPerMinute = REFUSALS_PER_MINUTE}) {
  let windowStart = 0, count = 0, ignored = 0;
  const line = row => JSON.stringify({ts: new Date(now()).toISOString(), ...Object.fromEntries(FIELDS.filter(f => row[f] !== undefined && row[f] !== null).map(f => [f, String(row[f]).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80)]))}) + '\n';
  return {
    append(row) {
      try {
        if (row.result !== 'refused') { appendRotating(eventsFile, line(row), maxBytes, EVENT_FILES_KEPT); return true; }
        const t = now();
        if (t - windowStart >= 60000) {
          if (ignored) { appendRotating(file, line({event: 'audit', stage: 'summary', result: 'refused', reason: 'ignored', count: ignored}), maxBytes, 1); }
          windowStart = t; count = 0; ignored = 0;
        }
        if (count >= refusalsPerMinute) { ignored++; return true; }   // counted, not written: the aggregated line says how many
        count++;
        appendRotating(file, line(row), maxBytes, 1);
        return true;
      } catch { log('Journal de l’alarme : écriture impossible'); return false; }
    },
    flush: () => Promise.resolve()
  };
}
