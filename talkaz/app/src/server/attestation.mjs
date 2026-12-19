// Android hardware key attestation (ADR 0008). A phone key is accepted only if its certificate chain
//  - leads to a pinned Google root (attestation-roots.mjs),
//  - proves the key lives in secure hardware, signs only after a biometric check, and belongs to our app,
//  - answers the nonce this server gave to this session.
// No dependency: a small DER reader and node:crypto X509Certificate.
import {X509Certificate} from 'node:crypto';
import {GOOGLE_ATTESTATION_ROOTS} from './attestation-roots.mjs';

export const APP_PACKAGE = 'immo.toltek.habitatvoice';
const OID_KEY_DESCRIPTION = Buffer.from('2B06010401D679020111', 'hex');   // 1.3.6.1.4.1.11129.2.1.17
const MAX_CHAIN = 8, MAX_CERT_B64 = 8000;

// ---- DER reader ----
/** One TLV at `pos`: {cls, constructed, tag, start (value), end, header}. Throws on malformed input. */
export function readTlv(buf, pos = 0, limit = buf.length) {
  if (pos + 2 > limit) throw Error('der');
  const b0 = buf[pos]; let p = pos + 1, tag = b0 & 0x1f;
  if (tag === 0x1f) {   // high tag number: base-128, as used by [503], [504], [704], [709]
    tag = 0; let n = 0;
    for (;;) { if (p >= limit || ++n > 3) throw Error('der'); const b = buf[p++]; tag = (tag << 7) | (b & 0x7f); if (!(b & 0x80)) break; }
  }
  if (p >= limit) throw Error('der');
  let len = buf[p++];
  if (len & 0x80) { const n = len & 0x7f; if (n < 1 || n > 4 || p + n > limit) throw Error('der'); len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[p++]; }
  if (p + len > limit) throw Error('der');
  return {cls: b0 >> 6, constructed: Boolean(b0 & 0x20), tag, start: p, end: p + len, header: pos};
}
export const kids = (buf, t) => { const out = []; for (let p = t.start; p < t.end;) { const c = readTlv(buf, p, t.end); out.push(c); p = c.end; } return out; };
const UNIVERSAL = {bool: 1, int: 2, octet: 4, enum: 10, seq: 16, set: 17};
const is = (t, tag) => t && t.cls === 0 && t.tag === tag;
const intOf = (buf, t) => { if (!t || t.cls !== 0 || ![2, 10].includes(t.tag) || t.end - t.start > 6) throw Error('der'); let v = 0; for (let i = t.start; i < t.end; i++) v = v * 256 + buf[i]; return v; };

// ---- KeyDescription ----
/** The authorization list as a map: tag number -> inner TLV (the fields are explicitly tagged). */
function authList(buf, t) {
  const m = new Map();
  if (!is(t, UNIVERSAL.seq)) throw Error('der');
  for (const f of kids(buf, t)) { if (f.cls !== 2 || !f.constructed) continue; m.set(f.tag, readTlv(buf, f.start, f.end)); }
  return m;
}
export function parseKeyDescription(buf) {
  const root = readTlv(buf, 0);
  const k = kids(buf, root);
  if (!is(root, UNIVERSAL.seq) || k.length < 8) throw Error('der');
  return {attestationSecurityLevel: intOf(buf, k[1]), keyMintSecurityLevel: intOf(buf, k[3]),
    challenge: buf.subarray(k[4].start, k[4].end), software: authList(buf, k[6]), hardware: authList(buf, k[7]), buf};
}
const setOfInts = (buf, t) => kids(buf, t).map(c => intOf(buf, c));
function rootOfTrust(buf, t) {
  const k = kids(buf, t);
  return {deviceLocked: k[1] && k[1].cls === 0 && k[1].tag === 1 && buf[k[1].start] !== 0, verifiedBootState: intOf(buf, k[2])};
}
function appId(buf, t) {
  if (!is(t, UNIVERSAL.octet)) throw Error('der');
  const inner = buf.subarray(t.start, t.end), root = readTlv(inner, 0), k = kids(inner, root);
  const packages = kids(inner, k[0]).map(p => inner.toString('utf8', kids(inner, p)[0].start, kids(inner, p)[0].end));
  const digests = k[1] ? kids(inner, k[1]).map(d => inner.subarray(d.start, d.end).toString('hex')) : [];
  return {packages, digests};
}

// Tags (Android KeyMint): purpose 1, algorithm 2, ecCurve 10, noAuthRequired 503, userAuthType 504, authTimeout 505, rootOfTrust 704, attestationApplicationId 709.
const T = {purpose: 1, algorithm: 2, ecCurve: 10, noAuthRequired: 503, userAuthType: 504, authTimeout: 505, rootOfTrust: 704, appId: 709};
const SIGN = 2, EC = 3, P256 = 1, BIOMETRIC = 2, VERIFIED = 0;   // userAuthType 2 = fingerprint/biometric only: 3 (password too) would allow the PIN

/** Pure check of the extension. Returns a reason code, or null when everything is right. */
export function checkKeyDescription(d, {nonce, packageName, apkCertSha256}) {
  if (!(typeof nonce === 'function' ? nonce(d.challenge) : d.challenge.equals(nonce))) return 'challenge';   // a function checks and consumes the nonce of the session
  if (![1, 2].includes(d.attestationSecurityLevel) || ![1, 2].includes(d.keyMintSecurityLevel)) return 'security-level';
  const hw = d.hardware, buf = d.buf;
  try {
    if (!hw.has(T.purpose) || !setOfInts(buf, hw.get(T.purpose)).includes(SIGN)) return 'purpose';
    if (!hw.has(T.algorithm) || intOf(buf, hw.get(T.algorithm)) !== EC) return 'algorithm';
    if (!hw.has(T.ecCurve) || intOf(buf, hw.get(T.ecCurve)) !== P256) return 'curve';
    if (hw.has(T.noAuthRequired)) return 'no-auth-required';
    if (!hw.has(T.userAuthType) || intOf(buf, hw.get(T.userAuthType)) !== BIOMETRIC) return 'auth-type';
    if (hw.has(T.authTimeout) && intOf(buf, hw.get(T.authTimeout)) !== 0) return 'auth-timeout';
    const rot = hw.get(T.rootOfTrust);   // hardware list only: the software list is not proof of anything
    if (!rot) return 'root-of-trust';
    const r = rootOfTrust(buf, rot);
    if (!r.deviceLocked) return 'device-unlocked';
    if (r.verifiedBootState !== VERIFIED) return 'boot-state';
    const app = appId(buf, hw.get(T.appId) ?? d.software.get(T.appId));   // hardware or software list, depending on the version
    if (app.packages.length !== 1 || app.packages[0] !== packageName) return 'package';
    if (apkCertSha256 && !app.digests.includes(apkCertSha256)) return 'apk-signature';
  } catch { return 'malformed'; }
  return null;
}

const OID_BASIC_CONSTRAINTS = Buffer.from('551D13', 'hex');   // 2.5.29.19
/** All extensions of a certificate: [{oid: Buffer, value: Buffer}]. */
function extensionsOf(cert) {
  const buf = cert.raw, tbs = kids(buf, readTlv(buf, 0))[0];
  const ext = kids(buf, tbs).find(c => c.cls === 2 && c.tag === 3);
  if (!ext) return [];
  return kids(buf, readTlv(buf, ext.start, ext.end)).map(e => { const f = kids(buf, e), v = f.at(-1); return {oid: buf.subarray(f[0].start, f[0].end), value: buf.subarray(v.start, v.end)}; });
}
/** The key description extension values of a certificate (OCTET STRING content): normally none, or exactly one on the leaf. */
export function keyDescriptionsOf(cert) { return extensionsOf(cert).filter(e => e.oid.equals(OID_KEY_DESCRIPTION)).map(e => e.value); }
/** basicConstraints cA: true, false, or null when the extension is absent. */
function isCa(cert) {
  const e = extensionsOf(cert).find(x => x.oid.equals(OID_BASIC_CONSTRAINTS));
  if (!e) return null;
  const seq = readTlv(e.value, 0), first = kids(e.value, seq)[0];
  return Boolean(first && first.cls === 0 && first.tag === 1 && e.value[first.start] !== 0);
}

const norm = h => String(h ?? '').replace(/[:\s]/g, '').toLowerCase();

/**
 * @param {object} o
 * @param {string[]} [o.roots]       PEM of the trust anchors. Production: the Google roots. Tests inject their own root here, nowhere else.
 * @param {string}  [o.packageName]
 * @param {string}  [o.apkCertSha256] hex SHA-256 of the APK signing certificate; checked only when set
 */
export function createAttestationVerifier({roots = GOOGLE_ATTESTATION_ROOTS, packageName = APP_PACKAGE, apkCertSha256 = '', now = Date.now} = {}) {
  const rootKeys = roots.map(pem => new X509Certificate(pem).publicKey);
  const digest = norm(apkCertSha256) || null;
  const sameKey = (a, b) => a.export({type: 'spki', format: 'der'}).equals(b.export({type: 'spki', format: 'der'}));
  /** -> {ok: true, publicKey: <base64 SPKI of the leaf>} or {ok: false, reason} */
  return function verify(chain, nonce) {
    const fail = reason => ({ok: false, reason});
    if (!Array.isArray(chain) || chain.length < 2 || chain.length > MAX_CHAIN || chain.some(c => typeof c !== 'string' || c.length > MAX_CERT_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(c))) return fail('chain-format');
    let certs;
    try { certs = chain.map(c => new X509Certificate(Buffer.from(c, 'base64'))); } catch { return fail('chain-format'); }
    const t = now();
    for (const c of certs) if (t < Date.parse(c.validFrom) || t > Date.parse(c.validTo)) return fail('chain-validity');
    // Each certificate is issued and signed by the next one; the last one by a pinned root (or is that root).
    for (let i = 0; i < certs.length - 1; i++) if (!certs[i].checkIssued(certs[i + 1]) || !certs[i].verify(certs[i + 1].publicKey)) return fail('chain-signature');
    const last = certs.at(-1);
    if (!rootKeys.some(k => last.verify(k) && (last.checkIssued(last) ? sameKey(last.publicKey, k) : true))) return fail('root');
    // Only a CA may sign a certificate: an attested leaf key must never be able to vouch for another key.
    try {
      if (isCa(certs[0]) === true) return fail('chain-ca');
      for (let i = 1; i < certs.length; i++) if (isCa(certs[i]) !== true) return fail('chain-ca');
      if (certs.slice(1).some(c => keyDescriptionsOf(c).length)) return fail('extension-misplaced');
    } catch { return fail('malformed'); }
    const leaf = certs[0];
    if (leaf.publicKey.asymmetricKeyType !== 'ec' || leaf.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return fail('key-type');
    let d;
    try {
      const exts = keyDescriptionsOf(leaf);
      if (!exts.length) return fail('no-attestation');
      if (exts.length > 1) return fail('extension-duplicate');
      d = parseKeyDescription(exts[0]);
    } catch { return fail('malformed'); }
    const bad = checkKeyDescription(d, {nonce, packageName, apkCertSha256: digest});
    if (bad) return fail(bad);
    return {ok: true, level: Math.min(d.attestationSecurityLevel, d.keyMintSecurityLevel) === 2 ? 'StrongBox' : 'TEE', serials: certs.map(c => c.serialNumber),
      publicKey: leaf.publicKey.export({type: 'spki', format: 'der'}).toString('base64')};
  };
}
