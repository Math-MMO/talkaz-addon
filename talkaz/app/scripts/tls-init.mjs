// Run by ha-addon/run.sh before the proxy starts: decides which certificate Caddy serves and prints three lines for the shell
// (TLS_CERT_FILE=…, TLS_KEY_FILE=…, TLS_SOURCE=…). Only paths are printed, never a key. Exit 1 with a message on stderr if the options are unusable.
//   env: TLS_DIR (default /data/tls), HOME_FILE (home.json, for the name of the certificate), HOST_ADDRESSES, SUPERVISOR_TOKEN
import {resolveTls} from '../src/server/tls.mjs';
import {loadHomeId} from '../src/server/home.mjs';
import {createAddressProvider, parseAddressList} from '../src/server/addresses.mjs';

const dir = process.env.TLS_DIR || '/data/tls';
const homeId = process.env.HOME_FILE ? loadHomeId(process.env.HOME_FILE) : '';
const sup = process.env.SUPERVISOR_TOKEN ? {url: process.env.SUPERVISOR_URL || 'http://supervisor', token: process.env.SUPERVISOR_TOKEN} : null;
// The address is cosmetic (the phones pin the key, not the name): a failure here never stops the start.
const ips = (await createAddressProvider({manual: process.env.HOST_ADDRESSES, supervisor: sup})().catch(() => ({ips: []}))).ips.filter(a => /^\d+\.\d+\.\d+\.\d+$/.test(a));
try {
  const t = resolveTls({dir, homeId, ips});
  console.log('TLS_CERT_FILE=' + t.certFile); console.log('TLS_KEY_FILE=' + t.keyFile); console.log('TLS_SOURCE=' + t.source);
  if (t.created) console.error('Certificat de la maison créé (empreinte ' + t.fingerprint.slice(0, 16) + '…).');
  else if (t.renewed) console.error('Certificat de la maison renouvelé (même clé, même empreinte).');
} catch (e) { console.error(e.message); process.exit(1); }
