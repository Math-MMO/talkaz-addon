// TLS identity of one house, without dependency (lot B1). node:crypto makes the key; this file writes the X.509 certificate (DER) itself.
// The phone does not trust a certificate authority: it pins the SHA-256 of the public key (SPKI) given by the QR. So the key is kept
// for good and only the certificate is renewed: a renewal never changes the fingerprint.
import {generateKeyPairSync, createPrivateKey, createPublicKey, createHash, randomBytes, sign, X509Certificate} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {isIPv4} from 'node:net';

const DAY = 86400000;
export const CERT_YEARS = 10, RENEW_BEFORE_MS = 90 * DAY;

// ---- DER writer (the few types an X.509 certificate needs) ----
const len = n => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
const tlv = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(body.length), body]); };
const seq = (...p) => tlv(0x30, ...p), set = (...p) => tlv(0x31, ...p);
const octet = b => tlv(0x04, Buffer.from(b)), bool = v => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const oid = s => { const a = s.split('.').map(Number), out = [40 * a[0] + a[1]]; for (const n of a.slice(2)) { const b = [n & 127]; for (let v = n >> 7; v; v >>= 7) b.unshift((v & 127) | 128); out.push(...b); } return tlv(0x06, Buffer.from(out)); };
const utf8 = s => tlv(0x0c, Buffer.from(s));
const bitString = (b, unused = 0) => tlv(0x03, Buffer.from([unused]), b);
const utc = d => tlv(0x17, Buffer.from(d.toISOString().replace(/^\d\d(\d\d)-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d).*$/, '$1$2$3$4$5$6Z')));
const name = cn => seq(set(seq(oid('2.5.4.3'), utf8(cn))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [bool(true)] : []), octet(value));
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const ipBytes = ip => Buffer.from(ip.split('.').map(Number));

/** SHA-256 of the SubjectPublicKeyInfo of a certificate (PEM or DER), 64 lowercase hex characters. This is the pin. */
export function spkiSha256(cert) {
  const x = new X509Certificate(cert);
  return createHash('sha256').update(x.publicKey.export({type: 'spki', format: 'der'})).digest('hex');
}

/**
 * Self-signed certificate for an EC P-256 private key (KeyObject).
 * @param {object} o  {cn, ips: string[] (IPv4), hosts: string[], now: Date, years}
 * @returns {string} PEM
 */
export function makeCertificate(privateKey, {cn = 'Talkaz', ips = [], hosts = [], now = new Date(), years = CERT_YEARS} = {}) {
  const publicKey = createPublicKey(privateKey);
  const san = [...hosts.map(h => tlv(0x82, Buffer.from(h))), ...ips.filter(isIPv4).map(ip => tlv(0x87, ipBytes(ip)))];
  const notBefore = new Date(now.getTime() - DAY), notAfter = new Date(now.getTime() + years * 365 * DAY);
  const serial = randomBytes(16); serial[0] &= 0x7f; serial[0] |= 0x01;   // positive, never 0
  const extensions = [
    ext('2.5.29.19', true, seq()),                                       // basicConstraints: not a CA
    ext('2.5.29.15', true, bitString(Buffer.from([0x80]), 7)),           // keyUsage: digitalSignature
    ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),             // extKeyUsage: serverAuth
    ...(san.length ? [ext('2.5.29.17', false, seq(...san))] : [])       // subjectAltName
  ];
  const tbs = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, serial), ECDSA_SHA256, name(cn), seq(utc(notBefore), utc(notAfter)), name(cn),
    publicKey.export({type: 'spki', format: 'der'}), tlv(0xa3, seq(...extensions)));
  const der = seq(tbs, ECDSA_SHA256, bitString(sign('sha256', tbs, privateKey)));
  return '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';
}

const write = (file, text, mode) => {
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, text, {mode}); chmodSync(tmp, mode); renameSync(tmp, file);
};

/**
 * First start: makes the key and the certificate in `dir` (files cert.pem and key.pem, mode 600). Next starts: keeps them.
 * A certificate that expires within 90 days, or that cannot be read, is renewed with the SAME key (same fingerprint).
 * Returns {certFile, keyFile, fingerprint, created, renewed}. The key is never printed.
 */
export function ensureTls({dir, homeId = '', ips = [], hosts = ['homeassistant.local', 'localhost'], now = Date.now} = {}) {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const certFile = join(dir, 'cert.pem'), keyFile = join(dir, 'key.pem');
  let key = null, created = false, renewed = false;
  if (existsSync(keyFile)) { try { key = createPrivateKey(readFileSync(keyFile)); } catch { key = null; } }
  if (!key || key.asymmetricKeyType !== 'ec') {   // missing or unusable: a new key, so a new fingerprint
    key = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey;
    write(keyFile, key.export({type: 'pkcs8', format: 'pem'}), 0o600);
    created = true;
  }
  let ok = false;
  if (!created && existsSync(certFile)) {
    try {
      const x = new X509Certificate(readFileSync(certFile));
      ok = Date.parse(x.validTo) - now() > RENEW_BEFORE_MS && x.publicKey.equals(createPublicKey(key));
    } catch { ok = false; }
  }
  if (!ok) {
    write(certFile, makeCertificate(key, {cn: 'Talkaz ' + String(homeId).slice(0, 8), ips, hosts, now: new Date(now())}), 0o600);
    renewed = !created;
  }
  return {certFile, keyFile, fingerprint: spkiSha256(readFileSync(certFile)), created, renewed};
}

/** Reads the certificate that is really served (whatever its source) and keeps the result until the file changes. */
export function createTlsInfo(certFile) {
  let sig = null, info = null;
  return () => {
    if (!certFile) return null;
    try {
      const st = statSync(certFile), s = st.ino + ':' + st.size + ':' + st.mtimeMs;
      if (s !== sig) {
        const x = new X509Certificate(readFileSync(certFile));
        info = {fingerprint: spkiSha256(x.raw), validTo: new Date(x.validTo).toISOString()}; sig = s;
      }
      return info;
    } catch { sig = null; return null; }
  };
}

/**
 * Which certificate the proxy serves. The options tls_cert / tls_key win when both are filled (the existing house keeps its own).
 * They are written by run.sh as option-cert.pem and option-key.pem in `dir`. Filled but unusable: it throws, the module does not
 * start with a certificate the phones cannot pin. Both empty: the certificate of the house (ensureTls).
 * @returns {{certFile, keyFile, fingerprint, source: 'option'|'auto', created?, renewed?}}
 */
export function resolveTls({dir, homeId = '', ips = [], hosts, now = Date.now} = {}) {
  const certFile = join(dir, 'option-cert.pem'), keyFile = join(dir, 'option-key.pem');
  const size = f => { try { return readFileSync(f, 'utf8').trim().length; } catch { return 0; } };   // jq writes a lone newline for an empty option
  const hasCert = size(certFile) > 0, hasKey = size(keyFile) > 0;
  if (hasCert || hasKey) {
    if (!(hasCert && hasKey)) throw Error('Options tls_cert et tls_key : les deux sont nécessaires.');
    try {
      const x = new X509Certificate(readFileSync(certFile)), k = createPrivateKey(readFileSync(keyFile));
      if (!x.publicKey.equals(createPublicKey(k))) throw Error('mismatch');
      return {certFile, keyFile, fingerprint: spkiSha256(x.raw), source: 'option'};
    } catch { throw Error('Options tls_cert / tls_key invalides (certificat PEM et clé qui ne vont pas ensemble). Vide-les pour utiliser le certificat automatique.'); }
  }
  return {...ensureTls({dir: join(dir, 'auto'), homeId, ips, ...(hosts ? {hosts} : {}), now}), source: 'auto'};
}
