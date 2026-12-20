// Persistent, revocable sessions. Only sha256(token) is stored, never the token.
import {randomBytes, createHash} from 'node:crypto';
import {readFileSync, statSync} from 'node:fs';
import {mkdir, writeFile, rename, chmod, stat, readFile} from 'node:fs/promises';
import {dirname} from 'node:path';

const DAY = 86400000;
export const SLIDING_MS = 90 * DAY, ABSOLUTE_MS = 365 * DAY, TOUCH_EVERY_MS = 3600000;
export const COOKIE_NAME = 'hv_session';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const sha = t => createHash('sha256').update(t).digest('hex');

export class SessionStore {
  constructor({file, now = Date.now, log = () => {}, io = {}} = {}) {   // io: file reads and stats, replaceable by the tests
    if (!file) throw Error('SESSION_FILE requis');
    this.file = file; this.now = now; this.log = log;
    this.byHash = new Map(); this.persistedAt = new Map(); this.mtime = 0; this.known = new Set(); // known: hashes seen in the file at the last read/write
    this.writeChain = Promise.resolve(); this.watchTimer = null; this.writing = 0; this.gen = 0; this.io = {stat, readFile, ...io};   // writing: persists queued or running
    this.#load(this.#readSync());
  }
  #readSync() {
    try { const st = statSync(this.file); this.mtime = st.mtimeMs; return JSON.parse(readFileSync(this.file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') this.log('Fichier de sessions illisible'); return null; }
  }
  #load(data) {
    const before = new Map(this.byHash);   // the file may be older than the memory on lastSeenAt: keep the later time
    this.byHash.clear(); this.persistedAt.clear(); this.known = new Set();
    for (const s of data?.sessions ?? []) {
      if (typeof s?.id === 'string' && /^[0-9a-f]{64}$/.test(s.hash) && [s.createdAt, s.lastSeenAt, s.expiresAt].every(Number.isFinite) && !this.#expired(s)) { this.persistedAt.set(s.hash, s.lastSeenAt); const m = before.get(s.hash); if (m && m.id === s.id) s.lastSeenAt = Math.max(s.lastSeenAt, m.lastSeenAt); this.byHash.set(s.hash, s); this.known.add(s.hash); }
    }
  }
  #expired(s) { const t = this.now(); return t >= s.expiresAt || t >= s.createdAt + ABSOLUTE_MS; }

  /** Reload the file when another process (the CLI) changed it. */
  async refresh() {
    if (this.writing) return false;   // our own write is in flight: the file is older than the memory, reloading would drop sessions not yet written
    const gen = this.gen, stale = () => this.writing > 0 || gen !== this.gen;   // a write started (or even finished) since: what we read is old
    try {
      const st = await this.io.stat(this.file);
      if (st.mtimeMs === this.mtime || stale()) return false;
      const data = JSON.parse(await this.io.readFile(this.file, 'utf8'));
      if (stale()) return false;   // try again at the next tick
      this.mtime = st.mtimeMs;
      this.#load(data);
      return true;
    } catch (e) { if (e.code === 'ENOENT' && this.mtime && !stale()) { this.mtime = 0; this.byHash.clear(); return true; } return false; }
  }
  startWatching(ms = 2000) {
    this.watchTimer = setInterval(() => { this.refresh(); }, ms); this.watchTimer.unref();
  }
  close() { clearInterval(this.watchTimer); return this.writeChain; }

  /**
   * Merge rule before writing: a session in memory AND seen at the last read, but absent from the
   * file now, was revoked elsewhere (CLI): drop it. Sessions created here since then are kept.
   */
  async #mergeFromDisk() {
    let disk;
    try { disk = JSON.parse(await readFile(this.file, 'utf8')); } catch { return; }
    const onDisk = new Map((disk?.sessions ?? []).filter(s => typeof s?.hash === 'string').map(s => [s.hash, s]));
    for (const h of [...this.byHash.keys()]) if (this.known.has(h) && !onDisk.has(h)) this.byHash.delete(h);
    for (const [h, s] of onDisk) {
      if (!this.byHash.has(h) && !this.known.has(h) && /^[0-9a-f]{64}$/.test(h) && [s.createdAt, s.lastSeenAt, s.expiresAt].every(Number.isFinite) && !this.#expired(s)) this.byHash.set(h, s);
    }
  }

  #persist() {
    const run = async () => {
      await this.#mergeFromDisk();
      const written = [...this.byHash.values()];   // `known` must be what this write contains: a session added during the write is not on disk yet
      const data = JSON.stringify({version: 1, sessions: written}, null, 1);
      await mkdir(dirname(this.file), {recursive: true, mode: 0o700});
      const tmp = this.file + '.' + process.pid + '.tmp';
      await writeFile(tmp, data, {mode: 0o600});
      await chmod(tmp, 0o600);
      await rename(tmp, this.file);
      this.known = new Set(written.map(x => x.hash));   // right after the rename: from here the file holds exactly these sessions
      try { this.mtime = (await this.io.stat(this.file)).mtimeMs; } catch { /* the next refresh sees a changed file and reloads it: harmless */ }
    };
    this.writing++; this.gen++;
    this.writeChain = this.writeChain.then(run).catch(() => { try { this.log('Écriture des sessions impossible'); } catch { /* a failing logger must not break the chain */ } }).finally(() => { this.writing--; });
    return this.writeChain;
  }

  /** Create a session; returns the raw token once (never stored). */
  async create(label = 'Appareil') {
    const token = randomBytes(32).toString('base64url'), t = this.now();
    const s = {id: randomBytes(9).toString('base64url'), hash: sha(token), label: String(label).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60) || 'Appareil', createdAt: t, lastSeenAt: t, expiresAt: Math.min(t + SLIDING_MS, t + ABSOLUTE_MS)};
    this.byHash.set(s.hash, s); this.persistedAt.set(s.hash, t);
    await this.#persist();
    return {token, session: s};
  }

  /** Synchronous, memory only. Touching the disk happens at most hourly, not awaited. */
  verify(token, onRenew) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const h = sha(token), s = this.byHash.get(h);
    if (!s) return null;
    if (this.#expired(s)) { this.byHash.delete(h); this.persistedAt.delete(h); this.#persist(); return null; }
    const t = this.now();
    // lastSeenAt moves at every request, in memory only. The renewal and the disk write stay hourly (persistedAt: the last time the file got this session).
    const last = this.persistedAt.get(h) ?? s.lastSeenAt;
    s.lastSeenAt = Math.max(s.lastSeenAt, t);
    if (t - last >= TOUCH_EVERY_MS) {
      s.expiresAt = Math.min(t + SLIDING_MS, s.createdAt + ABSOLUTE_MS);
      this.persistedAt.set(h, t);
      this.#persist();
      onRenew?.(s);
    }
    return s;
  }
  list() { return [...this.byHash.values()].filter(s => !this.#expired(s)).map(({hash, ...rest}) => rest); }
  async revoke(id) {
    for (const [h, s] of this.byHash) if (s.id === id) { this.byHash.delete(h); this.persistedAt.delete(h); await this.#persist(); return true; }
    return false;
  }
  async revokeAll() { const n = this.byHash.size; this.byHash.clear(); this.persistedAt.clear(); await this.#persist(); return n; }
}

export function parseCookie(header, name = COOKIE_NAME) {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
export const sessionCookie = (token, maxAgeSec = SLIDING_MS / 1000) => `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
export const clearCookie = () => sessionCookie('', 0);
