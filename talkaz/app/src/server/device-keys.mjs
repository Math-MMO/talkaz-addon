// Public keys of the phones (ADR 0008). A key is attested by the phone hardware (attestation.mjs), then approved by the owner
// from the command line, who must type the verification code the phone shows. Until then it is `pending` and signs nothing.
// One key per session. Only the public key is stored.
// The file is shared with the CLI (scripts/sessions.mjs). Every read-modify-write runs under an exclusive lock file, in both
// processes, and starts by re-reading the file: a change made by the other process is never overwritten.
import {createPublicKey, createHash, randomBytes} from 'node:crypto';
import {readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync, statSync, openSync, closeSync, unlinkSync} from 'node:fs';
import {dirname} from 'node:path';

const B64 = /^[A-Za-z0-9+/_-]{1,256}={0,2}$/;
// A pending key lives 24 hours (an administrator may be away) and signs nothing. A session holds ONE pending key: a new request replaces it.
export const PENDING_TTL_MS = 24 * 3600000, MAX_PENDING = 1;
const LOCK_STALE_MS = 5000, LOCK_TRIES = 600, LOCK_WAIT_MS = 10;

/** base64 SPKI DER -> {key, spki} for an EC P-256 public key, or null for anything else. */
export function parsePublicKey(b64) {
  if (typeof b64 !== 'string' || !B64.test(b64)) return null;
  try {
    const key = createPublicKey({key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki'});
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return {key, spki: key.export({format: 'der', type: 'spki'}).toString('base64')};
  } catch { return null; }
}

/**
 * Verification code of a key: SHA-256 of its SPKI DER bytes, first 4 bytes as a big-endian unsigned integer, modulo 1 000 000,
 * written with 6 digits. The phone computes the same number from getCertificate(alias).publicKey.encoded and shows it;
 * the owner types it to approve. The server computes it on the SPKI of the leaf of the attestation chain.
 */
export const codeOfBytes = bytes => String(createHash('sha256').update(bytes).digest().readUInt32BE(0) % 1000000).padStart(6, '0');
export const verificationCode = spkiB64 => codeOfBytes(Buffer.from(spkiB64, 'base64'));

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const signature = st => st.ino + ':' + st.size + ':' + st.mtimeMs;

export class DeviceKeyStore {
  /** onApprove(record): called when a key becomes active through the file (CLI), not when this process approves it. */
  constructor({file, now = Date.now, log = () => {}, onApprove = () => {}}) {
    this.file = file; this.lockFile = file + '.lock'; this.now = now; this.log = log; this.onApprove = onApprove;
    this.keys = new Map();   // keyId -> {keyId, sessionId, publicKey, label, status: 'pending'|'active', ip, level, createdAt, approvedAt?, key}
    this.sig = null;
    this.#sync(true);
  }
  // ---- file access ----
  #load() {
    const next = new Map();
    for (const k of JSON.parse(readFileSync(this.file, 'utf8')).keys ?? []) {
      const p = parsePublicKey(k?.publicKey);
      if (p && typeof k.keyId === 'string' && typeof k.sessionId === 'string' && ['pending', 'active'].includes(k.status))   // an old entry without status is dropped: it was never attested
        next.set(k.keyId, {keyId: k.keyId, sessionId: k.sessionId, publicKey: p.spki, label: String(k.label ?? '').slice(0, 60), status: k.status, ip: k.ip, level: k.level, createdAt: Number(k.createdAt) || 0, approvedAt: k.approvedAt, ...(k.replaced === true ? {replaced: true} : {}), key: p.key});
    }
    return next;
  }
  /** Re-reads the file when its inode, size or mtime changed (or when forced). */
  #sync(first = false, force = false) {
    let st;
    try { st = statSync(this.file); } catch (e) { if (e.code === 'ENOENT') { this.keys.clear(); this.sig = 'none'; return; } this.log('Fichier des clés d’appareil illisible'); return; }
    if (!force && signature(st) === this.sig) return;
    const before = new Map([...this.keys].map(([id, k]) => [id, k.status]));
    try { this.keys = this.#load(); this.sig = signature(st); } catch { this.log('Fichier des clés d’appareil illisible'); return; }
    if (!first) for (const k of this.keys.values()) if (k.status === 'active' && before.get(k.keyId) === 'pending') { try { this.onApprove(this.#view(k)); } catch { /* optional */ } }
  }
  #lock() {
    mkdirSync(dirname(this.file), {recursive: true, mode: 0o700});
    for (let i = 0; i < LOCK_TRIES; i++) {
      try { const fd = openSync(this.lockFile, 'wx', 0o600); closeSync(fd); return; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try { if (Date.now() - statSync(this.lockFile).mtimeMs > LOCK_STALE_MS) unlinkSync(this.lockFile); } catch { /* gone already */ }   // a lock left by a dead process
        sleep(LOCK_WAIT_MS);
      }
    }
    throw Error('Verrou des clés d’appareil indisponible');
  }
  #unlock() { try { unlinkSync(this.lockFile); } catch { /* already gone */ } }
  #write() {
    const data = JSON.stringify({version: 3, keys: [...this.keys.values()].map(({key, ...k}) => k)}, null, 1);
    const tmp = this.file + '.' + process.pid + '.tmp';
    writeFileSync(tmp, data, {mode: 0o600}); chmodSync(tmp, 0o600); renameSync(tmp, this.file);
    this.sig = signature(statSync(this.file));
  }
  #expired = k => k.status === 'pending' && this.now() - k.createdAt >= PENDING_TTL_MS;
  /** Read-modify-write under the lock: fresh read, change, write. */
  #mutate(fn) {
    this.#lock();
    try {
      let had = true; try { statSync(this.file); } catch { had = false; }
      if (had) this.#sync(false, true);
      for (const [id, k] of this.keys) if (this.#expired(k)) this.keys.delete(id);   // a pending key lives 24 hours
      const r = fn();
      this.#write();
      return r;
    } finally { this.#unlock(); }
  }
  #view = ({key, publicKey, ...k}) => ({...k, code: verificationCode(publicKey)});
  #live() { this.#sync(); return [...this.keys.values()].filter(k => !this.#expired(k)); }

  /** Keys with their verification code, without the expired pending ones. */
  list() { return this.#live().map(this.#view); }
  /** Status of a key of this session: 'pending', 'active', or null. */
  statusOf(keyId, sessionId) { const k = this.#live().find(x => x.keyId === keyId); return k && k.sessionId === sessionId ? k.status : null; }
  /** Strongest status held by the session: 'active', 'pending' or null. */
  sessionStatus(sessionId) {
    let s = null;
    for (const k of this.#live()) if (k.sessionId === sessionId) { if (k.status === 'active') return 'active'; s = 'pending'; }
    return s;
  }
  /** The key as a KeyObject, only when it is active and belongs to this session. */
  get(keyId, sessionId) {
    const k = typeof keyId === 'string' ? this.#live().find(x => x.keyId === keyId) : null;
    return k && k.sessionId === sessionId && k.status === 'active' ? k.key : null;
  }
  /** Pending keys (not expired), with their age: for the administrators. Without the verification code. */
  pending() { return this.#live().filter(k => k.status === 'pending').map(({key, publicKey, ...k}) => k); }
  labelOf(keyId) { return this.keys.get(keyId)?.label; }
  infoOf(keyId) { const k = this.keys.get(keyId); return k && this.#view(k); }

  /** Adds an attested key as `pending` and revokes every other key of the session (a new request replaces the pending key, with a new code). The limit of pending keys is per session (MAX_PENDING): a member never blocks the others. */
  addPending(sessionId, {spki, label, ip, level}) {
    const p = parsePublicKey(spki);
    if (!p) throw Error('invalid key');
    return this.#mutate(() => {
      const revoked = []; let replaced = false;
      for (const [id, k] of this.keys) if (k.sessionId === sessionId) { this.keys.delete(id); revoked.push(id); if (k.status === 'pending') replaced = true; }   // `replaced`: the request renews a pending one (the admin checks with the person)
      const keyId = randomBytes(9).toString('base64url');
      const clean = typeof label === 'string' ? label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60) : '';
      this.keys.set(keyId, {keyId, sessionId, publicKey: p.spki, label: clean || 'Téléphone', status: 'pending', ip: typeof ip === 'string' ? ip.slice(0, 45) : undefined, level, createdAt: this.now(), ...(replaced ? {replaced: true} : {}), key: p.key});
      return {keyId, revoked, code: verificationCode(p.spki)};
    });
  }
  /**
   * Owner approval. Needs the exact verification code. Without `allowSeveral` (CLI: no code is compared there) exactly one pending key must wait: with several, revoke the others first. The signed approval of the app names one key, its code and its session: `allowSeveral: true`, `sessionId`.
   * Returns {key} or {error: 'unknown' | 'not-pending' | 'code' | 'several-pending'}.
   */
  approve(keyId, code, {allowSeveral = false, sessionId} = {}) {
    let result;
    this.#mutate(() => {
      const k = this.keys.get(keyId);
      if (!k || (sessionId !== undefined && k.sessionId !== sessionId)) { result = {error: 'unknown'}; return; }   // sessionId: the signed approval names its target phone
      if (k.status !== 'pending') { result = {error: 'not-pending'}; return; }
      if (!allowSeveral && [...this.keys.values()].filter(x => x.status === 'pending').length > 1) { result = {error: 'several-pending'}; return; }   // alarm rule kept: with several keys waiting, the owner removes the unknown ones first
      if (typeof code !== 'string' || code !== verificationCode(k.publicKey)) { result = {error: 'code'}; return; }
      k.status = 'active'; k.approvedAt = this.now();
      result = {key: this.#view(k)};
    });
    return result;
  }
  /** Returns true when the key existed. */
  revoke(keyId) { return this.#mutate(() => this.keys.delete(keyId)); }
  removeSession(sessionId) { this.#mutate(() => { for (const [id, k] of this.keys) if (k.sessionId === sessionId) this.keys.delete(id); }); }
  /** Drops the keys whose session is gone (revoked by the CLI, expired) and the pending keys older than 24 hours. `live` = Set of session ids. */
  /** Pending keys of a gone session go at once. Approved keys stay (an owner decision, removed by revoke-key or all:true) unless they are 30 days old and orphaned. */
  prune(live, {all = false} = {}) {
    this.#mutate(() => {
      for (const [id, k] of this.keys) {
        if (live.has(k.sessionId)) continue;
        if (all || k.status !== 'active' || this.now() - k.createdAt > 30 * 86400000) this.keys.delete(id);
      }
    });
  }
  close() {}
}
