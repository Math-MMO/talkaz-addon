// Accounts per device (lot A1): the role of each phone, and the one-shot tokens that let a new phone in.
// A session (sessions.mjs) says "this phone is logged in". An account entry says what that phone may do. A session without an entry
// is a phone paired with the shared key (legacy): it is a `member`, with no administration right.
//
// Tokens: 128 random bits, shown once, stored only as SHA-256, one use, short life (30 min commissioning, 10 min invitation).
// The comparison runs over every stored hash with timingSafeEqual, without early exit. A token never reaches a log.
//
// File accounts.json (mode 600). Every change is a synchronous read-modify-write: atomic inside this process, and the file is read again
// before each change so the stdin channel (same process) and the CLI (another process, rare) never overwrite each other for long.
import {randomBytes, createHash, timingSafeEqual} from 'node:crypto';
import {readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, statSync} from 'node:fs';
import {dirname} from 'node:path';

// A Home Assistant user id: 32 hexadecimal characters in practice. Anything else is refused.
export const HA_USER_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_HA_DEVICES_PER_USER = 3;
export const COMMISSION_TTL_MS = 30 * 60000, INVITE_TTL_MS = 10 * 60000, MAX_LIVE_INVITES = 10, ORPHAN_MS = 30 * 86400000;
export const ROLES = ['admin', 'member'];
export const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;   // 16 bytes in base64url
const sha = t => createHash('sha256').update(t).digest();
const cleanName = s => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

export class AccountStore {
  constructor({file, now = Date.now, log = () => {}}) {
    if (!file) throw Error('fichier des comptes requis');
    this.file = file; this.now = now; this.log = log; this.sig = null; this.data = {devices: [], tokens: []};
    this.unreadable = null;   // 'io' | 'parse' while the file on disk cannot be read: no change is written then (it would erase the file)
    this.#read();
    if (this.unreadable === 'io') throw Object.assign(Error('Fichier des comptes illisible : démarrage refusé pour ne pas l’écraser'), {code: 'state-unreadable'});
    if (this.unreadable === 'parse') {   // damaged content: moved aside (kept), then start empty (the owner commissions again)
      const copy = this.file + '.corrupt-' + new Date(this.now()).toISOString().replace(/[:.]/g, '-');
      try { renameSync(this.file, copy); this.log('Fichier des comptes endommagé : copie gardée dans ' + copy); }
      catch { throw Object.assign(Error('Fichier des comptes endommagé et copie impossible : démarrage refusé'), {code: 'state-unreadable'}); }
      this.unreadable = null; this.sig = null;
    }
  }
  #read() {
    let st;
    try { st = statSync(this.file); } catch (e) { if (e.code === 'ENOENT') { this.sig = 'none'; this.unreadable = null; this.data = {devices: [], tokens: []}; return; } this.unreadable = 'io'; this.log('Fichier des comptes illisible'); return; }
    const sig = st.ino + ':' + st.size + ':' + st.mtimeMs;
    if (sig === this.sig) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      const devices = (raw.devices ?? []).filter(d => typeof d?.sessionId === 'string' && ROLES.includes(d.role)).map(d => ({sessionId: d.sessionId, role: d.role, installer: d.installer === true, name: cleanName(d.name), via: String(d.via ?? '').slice(0, 20), createdAt: Number(d.createdAt) || 0, ...(d.autoApprove === true ? {autoApprove: true} : {}), ...(HA_USER_RE.test(d.haUser) ? {haUser: d.haUser, haName: cleanName(d.haName)} : {})}));
      const tokens = (raw.tokens ?? []).filter(t => /^[0-9a-f]{64}$/.test(t?.hash) && ['commission', 'invite'].includes(t.kind) && ROLES.includes(t.role) && Number.isFinite(t.expiresAt))
        .map(t => ({id: String(t.id).slice(0, 12), hash: t.hash, kind: t.kind, role: t.role, installer: t.installer === true, name: cleanName(t.name), by: String(t.by ?? '').slice(0, 40), createdAt: Number(t.createdAt) || 0, expiresAt: t.expiresAt, ...(HA_USER_RE.test(t.haUser) ? {haUser: t.haUser, haName: cleanName(t.haName)} : {})}));
      this.data = {devices, tokens}; this.sig = sig; this.unreadable = null;
    } catch (e) { this.unreadable = e instanceof SyntaxError || e instanceof TypeError ? 'parse' : 'io'; this.log('Fichier des comptes illisible'); }
  }
  #write() {
    mkdirSync(dirname(this.file), {recursive: true, mode: 0o700});
    const tmp = this.file + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify({version: 1, ...this.data}, null, 1), {mode: 0o600}); chmodSync(tmp, 0o600); renameSync(tmp, this.file);
    const st = statSync(this.file); this.sig = st.ino + ':' + st.size + ':' + st.mtimeMs;
  }
  #mutate(fn) {
    this.#read();
    if (this.unreadable) throw Object.assign(Error('Fichier des comptes illisible : aucune écriture'), {code: 'state-unreadable'});
    const t = this.now();
    this.data.tokens = this.data.tokens.filter(x => x.expiresAt > t);   // an expired token is gone
    const r = fn(this.data);
    this.#write();
    return r;
  }

  // ---- devices ----
  /** {role, installer, name, via, createdAt}, or null for a phone without account (legacy member). */
  device(sessionId) { this.#read(); const d = this.data.devices.find(x => x.sessionId === sessionId); return d ? {...d} : null; }
  devices() { this.#read(); return this.data.devices.map(d => ({...d})); }
  setDevice(sessionId, {role, installer = false, name = '', via = '', autoApprove = false, haUser = '', haName = ''}) {
    if (!ROLES.includes(role)) throw Error('rôle inconnu');
    return this.#mutate(d => {
      d.devices = d.devices.filter(x => x.sessionId !== sessionId);
      d.devices.push({sessionId, role, installer: installer === true, name: cleanName(name), via: String(via).slice(0, 20), createdAt: this.now(), ...(autoApprove ? {autoApprove: true} : {}), ...(HA_USER_RE.test(haUser) ? {haUser, haName: cleanName(haName)} : {})});
    });
  }
  /** Owner command: a paired phone (with or without account) becomes admin. The installer flag is kept as it was. */
  promote(sessionId) {
    return this.#mutate(d => {
      const e = d.devices.find(x => x.sessionId === sessionId);
      if (e) e.role = 'admin'; else d.devices.push({sessionId, role: 'admin', installer: false, name: '', via: 'promote', createdAt: this.now()});
    });
  }
  removeDevice(sessionId) { return this.#mutate(d => { const n = d.devices.length; d.devices = d.devices.filter(x => x.sessionId !== sessionId); return d.devices.length < n; }); }
  /** The key of a commissioned phone is approved once, without a second admin. Called after that approval, or when the pairing window closed. */
  clearAutoApprove(sessionId) { this.#mutate(d => { const e = d.devices.find(x => x.sessionId === sessionId); if (e) delete e.autoApprove; }); }
  /** Number of admins that still have a live session (`live` = Set of session ids). */
  adminCount(live) { this.#read(); return this.data.devices.filter(d => d.role === 'admin' && live.has(d.sessionId)).length; }

  // ---- tokens ----
  /**
   * @param {object} o {kind: 'commission'|'invite', role, installer, name, by}
   * @returns {{token: string, id: string, expiresAt: number}} the raw token, to show once. Throws code 'token-limit' beyond 10 live invitations.
   */
  createToken({kind, role, installer = false, name = '', by = '', haUser = '', haName = ''}) {
    if (!['commission', 'invite'].includes(kind) || !ROLES.includes(role)) throw Error('jeton invalide');
    return this.#mutate(d => {
      if (kind === 'commission') d.tokens = d.tokens.filter(x => x.kind !== 'commission');   // one commissioning code at a time
      else if (HA_USER_RE.test(haUser)) d.tokens = d.tokens.filter(x => x.haUser !== haUser);   // a new request of the same Home Assistant user cancels the invitation not used yet
      else if (d.tokens.filter(x => x.kind === 'invite' && !x.haUser).length >= MAX_LIVE_INVITES) throw Object.assign(Error('trop d’invitations en attente'), {code: 'token-limit'});
      const token = randomBytes(16).toString('base64url'), id = randomBytes(6).toString('base64url'), createdAt = this.now();
      const expiresAt = createdAt + (kind === 'commission' ? COMMISSION_TTL_MS : INVITE_TTL_MS);
      d.tokens.push({id, hash: sha(token).toString('hex'), kind, role, installer: installer === true, name: cleanName(name), by: String(by).slice(0, 40), createdAt, expiresAt, ...(HA_USER_RE.test(haUser) ? {haUser, haName: cleanName(haName)} : {})});
      return {token, id, expiresAt};
    });
  }
  /**
   * Uses a token. One use: the entry is removed when it matches, expired or not. Every stored hash is compared (no early exit).
   * @returns {{ok: true, entry} | {ok: false}}  never says why (unknown, used, expired).
   */
  consumeToken(raw) {
    if (typeof raw !== 'string' || !TOKEN_RE.test(raw)) return {ok: false};
    return this.#mutate(d => {
      const h = sha(raw);
      let hit = -1;
      d.tokens.forEach((t, i) => { if (timingSafeEqual(Buffer.from(t.hash, 'hex'), h)) hit = i; });
      if (hit < 0) return {ok: false};
      const [entry] = d.tokens.splice(hit, 1);
      return {ok: true, entry: {kind: entry.kind, role: entry.role, installer: entry.installer, name: entry.name, by: entry.by, ...(entry.haUser ? {haUser: entry.haUser, haName: entry.haName} : {})}};
    });
  }
  /** Live tokens without any secret: for the status of the ingress page. */
  tokens() { this.#read(); const t = this.now(); return this.data.tokens.filter(x => x.expiresAt > t).map(({hash, ...x}) => ({...x})); }
  /** Removes one live token by its id (used when the link of an invitation could not be built). */
  revokeToken(id) { return this.#mutate(d => { const n = d.tokens.length; d.tokens = d.tokens.filter(x => x.id !== id); return n - d.tokens.length; }); }
  revokeTokens(kind) { return this.#mutate(d => { const n = d.tokens.length; d.tokens = d.tokens.filter(x => x.kind !== kind); return n - d.tokens.length; }); }

  /** Drops entries of sessions gone for more than 30 days (a gone session is already inert: `live` decides). */
  prune(live) {
    this.#read();
    const t = this.now();
    if (!this.data.devices.some(d => !live.has(d.sessionId) && t - d.createdAt > ORPHAN_MS)) return;
    this.#mutate(d => { d.devices = d.devices.filter(x => live.has(x.sessionId) || t - x.createdAt <= ORPHAN_MS); });
  }
}
