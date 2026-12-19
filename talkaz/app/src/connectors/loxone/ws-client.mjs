// Minimal Loxone Miniserver (Gen2, firmware 17) WebSocket client. No npm dependency.
// Read-only: only the commands in ALLOWED can be sent. Secrets (password, JWT, AES/RSA keys, user salt)
// are kept in the closure and are never logged, never put in an error message, never returned.
// Protocol: Loxone "Communicating with the Miniserver" V17 (see the notes in the Habitat Voice docs).
import {createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, publicEncrypt, randomBytes, randomUUID, constants} from 'node:crypto';
import {EventEmitter} from 'node:events';

// ---------- pure helpers (unit-tested, no network) ----------

// 16 bytes at offset -> "8-4-4-16" string used by LoxAPP3.json (Data1/2/3 little-endian, Data4 as received).
export function uuidFromBuffer(buf, o = 0) {
  const h = (n, w) => n.toString(16).padStart(w, '0');
  return `${h(buf.readUInt32LE(o), 8)}-${h(buf.readUInt16LE(o + 4), 4)}-${h(buf.readUInt16LE(o + 6), 4)}-${buf.subarray(o + 8, o + 16).toString('hex')}`;
}

export const MSG = {TEXT: 0, FILE: 1, VALUES: 2, TEXTS: 3, DAYTIMER: 4, OUT_OF_SERVICE: 5, KEEPALIVE: 6, WEATHER: 7};
const isTextLike = h => h?.type === MSG.TEXT || h?.type === MSG.FILE;

// 8-byte header: [0x03, type, flags, 0, uint32 LE length]. Bit 7 of flags = "estimated" length (an exact header follows).
export function parseHeader(buf) {
  if (!buf || buf.length !== 8 || buf[0] !== 3) return null;
  return {type: buf[1], estimated: (buf[2] & 0x80) !== 0, length: buf.readUInt32LE(4)};
}

export function parseValueStates(buf) {
  const out = [];
  for (let i = 0; i + 24 <= buf.length; i += 24) out.push({uuid: uuidFromBuffer(buf, i), value: buf.readDoubleLE(i + 16)});
  return out;
}

// Entry: uuid(16) + iconUuid(16) + uint32 LE length + UTF-8 text + padding to a multiple of 4.
export function parseTextStates(buf) {
  const out = [];
  let i = 0;
  while (i + 36 <= buf.length) {
    const uuid = uuidFromBuffer(buf, i), len = buf.readUInt32LE(i + 32);
    if (i + 36 + len > buf.length) break;
    out.push({uuid, text: buf.toString('utf8', i + 36, i + 36 + len)});
    i += 36 + len + ((4 - (len % 4)) % 4);
  }
  return out;
}

const ALGS = {SHA1: 'sha1', SHA256: 'sha256'};
const alg = a => ALGS[String(a || 'SHA1').toUpperCase()] || (() => { throw Error('hashAlg inconnu'); })();

// pwHash = UPPER(hex(H("password:userSalt"))) ; hash = hex(HMAC_H(bytes(key), "user:pwHash"))
export function passwordHash(password, userSalt, hashAlg) {
  return createHash(alg(hashAlg)).update(`${password}:${userSalt}`, 'utf8').digest('hex').toUpperCase();
}
export function authHash({user, password, userSalt, key, hashAlg}) {
  return createHmac(alg(hashAlg), Buffer.from(key, 'hex')).update(`${user}:${passwordHash(password, userSalt, hashAlg)}`, 'utf8').digest('hex');
}

// AES-256-CBC with zero-byte padding (to a multiple of 16), base64 output.
export function aesEncryptZero(text, key, iv) {
  const plain = Buffer.from(text, 'utf8');
  const padded = Buffer.concat([plain, Buffer.alloc((16 - (plain.length % 16)) % 16)]);
  const c = createCipheriv('aes-256-cbc', key, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(padded), c.final()]).toString('base64');
}
export function aesDecryptZero(b64, key, iv) {
  const d = createDecipheriv('aes-256-cbc', key, iv);
  d.setAutoPadding(false);
  const raw = Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]);
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end--;
  return raw.toString('utf8', 0, end);
}

// The Miniserver sends a public key under a "CERTIFICATE" banner: rewrite it as a PEM public key.
export function publicKeyFromLoxone(value) {
  const b64 = String(value).replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  return createPublicKey(`-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`);
}

// Read-only guard. Anything else (jdev/sps/io/..., etc.) is refused before it reaches the wire.
const ALLOWED = [
  /^jdev\/sys\/keyexchange\/[A-Za-z0-9+/=]+$/, /^jdev\/sys\/getkey2\/[^/]+$/,
  /^jdev\/sys\/getjwt\/[0-9a-f]+\/[^/]+\/\d+\/[^/]+\/[^/]+$/, /^jdev\/sys\/killtoken\/[^/]+\/[^/]+$/,
  /^jdev\/sps\/enablebinstatusupdate$/, /^jdev\/sps\/LoxAPPversion3$/, /^data\/LoxAPP3\.json$/, /^keepalive$/
];
export const isAllowedCommand = cmd => ALLOWED.some(r => r.test(cmd));

// Writing is a separate, narrower door (ADR 0008): the alarm control only, on or off, and the visualisation-password salt that goes with it.
// The monitor never uses it. `control()` below is the only caller, and it validates the uuid and the operation itself.
const UUID_RE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{16}';
const CONTROL_ALLOWED = [new RegExp(`^jdev/sps/io/${UUID_RE}/(?:on|off)$`), new RegExp(`^jdev/sps/ios/[0-9a-f]{40,64}/${UUID_RE}/(?:on|off)$`), /^jdev\/sys\/getvisusalt\/(?!\.{1,2}$)[A-Za-z0-9%._~-]+$/];   // the user name as encodeURIComponent writes it
export const isAllowedControl = cmd => CONTROL_ALLOWED.some(r => r.test(cmd));
const UUID_ONLY = new RegExp(`^${UUID_RE}$`);
// Visualisation password (controls with isSecured): hash = HMAC(key, H("password:salt") in upper case hex), sent as jdev/sps/ios/<hash>/<uuid>/<cmd>.
export function visuHash({password, salt, key, hashAlg}) {
  return createHmac(alg(hashAlg), Buffer.from(key, 'hex')).update(passwordHash(password, salt, hashAlg), 'utf8').digest('hex');
}

export class LoxoneError extends Error {
  constructor(message, code) { super(message); this.name = 'LoxoneError'; this.code = code; }
}
const llCode = m => { const c = m?.LL?.Code ?? m?.LL?.code; return c === undefined ? undefined : Number(c); };

// ---------- client ----------

// Emits: 'valueState' {uuid, value, t}, 'textState' {uuid, text, t}, 'close', 'error'.
// t = performance.timeOrigin + performance.now() (ms since epoch, decimals) at frame reception.
export function createLoxoneClient(options) {
  const {
    host, user, password, info = 'habitat-voice-probe', clientUuid = randomUUID().replace(/^(.{8}-.{4}-.{4}-)(.{4})-(.{12})$/, '$1$2$3'),
    connectTimeoutMs = 5000, commandTimeoutMs = 8000, structureTimeoutMs = 30000, keepaliveMs = 30000,
    fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, random = randomBytes, pin = null
  } = options;
  if (!host || !user || !password) throw Error('host, user et password requis');
  const emitter = new EventEmitter();
  const now = () => performance.timeOrigin + performance.now();

  let ws = null, closed = false, authenticated = false;
  let aesKey = null, aesIv = null, salt = null, token = null, expecting = null;
  let keepTimer = null;
  const pending = [];                 // FIFO of {resolve, reject, timer}

  const failAll = e => { while (pending.length) { const p = pending.shift(); clearTimeout(p.timer); p.reject(e); } };
  // After a timeout or an out-of-service message the stream is untrustworthy (a late reply would be given to the next
  // command): reject everything and close the socket.
  const abort = e => { failAll(e); expecting = null; try { if (ws && ws.readyState < 2) ws.close(); } catch { /* ignore */ } };
  const settle = msg => { const p = pending.shift(); if (p) { clearTimeout(p.timer); p.resolve(msg); } };

  function onFrame(data) {
    const t = now();
    if (typeof data === 'string') { if (isTextLike(expecting)) { expecting = null; handleText(data); } return; }
    const buf = Buffer.from(data);
    if (!expecting) {
      const h = parseHeader(buf);
      if (!h || h.estimated) return;            // an estimated header is always followed by an exact one
      if (h.type === MSG.OUT_OF_SERVICE) {
        const e = new LoxoneError('Miniserver hors service', 'out-of-service');
        if (emitter.listenerCount('error')) emitter.emit('error', e);
        return abort(e);
      }
      if (h.type === MSG.KEEPALIVE || h.length === 0) return;
      expecting = h;
      return;
    }
    const h = expecting; expecting = null;
    if (h.type === MSG.VALUES) for (const e of parseValueStates(buf)) emitter.emit('valueState', {...e, t});
    else if (h.type === MSG.TEXTS) for (const e of parseTextStates(buf)) emitter.emit('textState', {...e, t});
    else if (isTextLike(h)) handleText(buf.toString('utf8'));   // TEXT replies, and FILE (e.g. LoxAPP3.json)
  }
  function handleText(text) {
    let msg; try { msg = JSON.parse(text); } catch { msg = {raw: text}; }
    settle(msg);
  }

  // Sends one command and waits for its reply (one at a time: the Miniserver answers in order).
  function send(cmd, timeoutMs = commandTimeoutMs, {expectReply = true} = {}) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) return reject(new LoxoneError('Miniserver injoignable', 'closed'));
      if (!expectReply) { try { ws.send(cmd); resolve(null); } catch { reject(new LoxoneError('Envoi impossible', 'closed')); } return; }
      const p = {resolve, reject, timer: setTimeout(() => {
        const i = pending.indexOf(p); if (i >= 0) pending.splice(i, 1);
        reject(new LoxoneError('Miniserver : délai dépassé', 'timeout'));
        abort(new LoxoneError('Connexion abandonnée après un délai dépassé', 'closed'));
      }, timeoutMs)};
      pending.push(p);
      try { ws.send(cmd); } catch { clearTimeout(p.timer); pending.splice(pending.indexOf(p), 1); reject(new LoxoneError('Envoi impossible', 'closed')); }
    });
  }

  function encrypted(cmd) {
    const next = random(16).toString('hex');
    const clear = (salt ? `nextSalt/${salt}/${next}/` : `salt/${next}/`) + cmd + '\0';
    salt = next;
    return 'jdev/sys/enc/' + encodeURIComponent(aesEncryptZero(clear, aesKey, aesIv));
  }
  async function secure(cmd, timeoutMs, allowedBy = isAllowedCommand) {
    if (!allowedBy(cmd)) throw new LoxoneError('Commande refusée (lecture seule)', 'forbidden');
    const m = await send(encrypted(cmd), timeoutMs);
    const code = llCode(m);
    if (code !== 200) throw new LoxoneError(`${cmd.split('/').slice(0, 3).join('/')} refusé par le Miniserver (code ${code ?? '?'})`, code);
    return m.LL.value;
  }
  /**
   * Switches the alarm control `on` or `off` through the encrypted channel, with the token of this session.
   * Resolves the Miniserver value; rejects with LoxoneError (code 401/403 = the account lacks the right).
   * `visuPassword`: only for a control that asks for the visualisation password (isSecured).
   */
  async function control(uuid, operation, {visuPassword} = {}) {
    if (typeof uuid !== 'string' || !UUID_ONLY.test(uuid) || !['on', 'off'].includes(operation)) throw new LoxoneError('Commande refusée', 'forbidden');
    if (!authenticated) throw new LoxoneError('Non authentifié', 'closed');
    let cmd = `jdev/sps/io/${uuid}/${operation}`;
    if (visuPassword) {
      const v = await secure(`jdev/sys/getvisusalt/${encodeURIComponent(user)}`, commandTimeoutMs, isAllowedControl);
      if (typeof v?.salt !== 'string' || typeof v?.key !== 'string') throw new LoxoneError('getvisusalt : réponse invalide', 'bad-response');
      cmd = `jdev/sps/ios/${visuHash({password: visuPassword, salt: v.salt, key: v.key, hashAlg: v.hashAlg})}/${uuid}/${operation}`;
    }
    return secure(cmd, commandTimeoutMs, isAllowedControl);
  }
  async function plain(cmd, timeoutMs) {
    if (!isAllowedCommand(cmd)) throw new LoxoneError('Commande refusée (lecture seule)', 'forbidden');
    return send(cmd, timeoutMs);
  }

  async function connect() {
    // 1. public key (HTTP, unauthenticated)
    const r = await fetchImpl(`http://${host}/jdev/sys/getPublicKey`, {signal: AbortSignal.timeout(connectTimeoutMs)});
    if (!r.ok) throw new LoxoneError('getPublicKey : HTTP ' + r.status, r.status);
    const pub = publicKeyFromLoxone((await r.json()).LL.value);
    // Pinning (ADR 0008): the key came over plain HTTP. Once a key is known, no other one is accepted.
    const fingerprint = createHash('sha256').update(pub.export({type: 'spki', format: 'der'})).digest('hex'), pinned = pin?.expected();
    if (pinned && pinned !== fingerprint) throw new LoxoneError('Clé publique du Miniserver différente de celle mémorisée', 'key-mismatch');
    // 2. WebSocket
    ws = new WebSocketImpl(`ws://${host}/ws/rfc6455`, ['remotecontrol']);
    ws.binaryType = 'arraybuffer';
    await new Promise((ok, ko) => {
      const timer = setTimeout(() => ko(new LoxoneError('WebSocket Loxone : délai dépassé', 'timeout')), connectTimeoutMs);
      ws.onopen = () => { clearTimeout(timer); ok(); };
      ws.onerror = () => { clearTimeout(timer); ko(new LoxoneError('WebSocket Loxone inaccessible', 'unreachable')); };
    });
    ws.onmessage = ev => onFrame(ev.data);
    ws.onclose = ev => { closed = true; clearInterval(keepTimer); failAll(new LoxoneError('Connexion fermée (code ' + ev.code + ')', ev.code)); emitter.emit('close', ev.code); };
    ws.onerror = () => {};
    // 3. key exchange: RSA(PKCS#1 v1.5) of "aesKeyHex:ivHex"
    aesKey = random(32); aesIv = random(16);
    const sk = publicEncrypt({key: pub, padding: constants.RSA_PKCS1_PADDING}, Buffer.from(`${aesKey.toString('hex')}:${aesIv.toString('hex')}`, 'ascii')).toString('base64');
    const kx = await send('jdev/sys/keyexchange/' + sk);
    if (llCode(kx) !== 200) throw new LoxoneError(`keyexchange refusé (code ${llCode(kx) ?? '?'})`, llCode(kx));
    // 4. getkey2 -> getjwt (permission 2 = short-lived "web" token). One attempt only: no retry here.
    const k = await secure(`jdev/sys/getkey2/${encodeURIComponent(user)}`);
    if (typeof k?.salt !== 'string' || typeof k?.key !== 'string') throw new LoxoneError('getkey2 : réponse invalide', 'bad-response');
    const hash = authHash({user, password, userSalt: k.salt, key: k.key, hashAlg: k.hashAlg});
    const jwt = await secure(`jdev/sys/getjwt/${hash}/${encodeURIComponent(user)}/2/${clientUuid}/${encodeURIComponent(info)}`);
    if (typeof jwt?.token !== 'string' || !jwt.token) throw new LoxoneError('getjwt : réponse invalide', 'bad-response');
    token = jwt.token;
    authenticated = true;
    if (!pinned) { try { pin?.remember(fingerprint); } catch { /* the pin is a protection, not a condition of service */ } }   // first successful connection
    keepTimer = setInterval(() => { try { ws.send('keepalive'); } catch { /* closed */ } }, keepaliveMs);
    keepTimer.unref?.();
  }

  const getStructure = async () => {
    const m = await plain('data/LoxAPP3.json', structureTimeoutMs);
    if (!m?.controls) throw new LoxoneError('Structure file invalide', 'bad-structure');
    return m;
  };
  const enableStatusUpdates = async () => {
    const m = await plain('jdev/sps/enablebinstatusupdate', commandTimeoutMs);
    if (llCode(m) !== 200) throw new LoxoneError(`enablebinstatusupdate refusé (code ${llCode(m) ?? '?'})`, llCode(m));
  };

  // Always kills the token (raw token + user, encrypted), then closes. The Miniserver may close the socket first: that is success.
  async function close() {
    clearInterval(keepTimer);
    let killed = false;
    if (authenticated && token && ws && ws.readyState === 1) {
      const done = new Promise(ok => emitter.once('close', ok));
      try {
        ws.send(encrypted(`jdev/sys/killtoken/${token}/${encodeURIComponent(user)}`));
        killed = true;
        let t; await Promise.race([done, new Promise(ok => { t = setTimeout(ok, 2000); })]); clearTimeout(t);
      } catch { /* closed already */ }
      token = null; authenticated = false;
    }
    try { if (ws && ws.readyState < 2) ws.close(); } catch { /* ignore */ }
    return {killed};
  }

  return {connect, control, getStructure, enableStatusUpdates, close, on: (...a) => emitter.on(...a), off: (...a) => emitter.off(...a), isOpen: () => !closed && ws?.readyState === 1};
}
