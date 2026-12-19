// Local addresses of the house, for the QR (lot B1). The module runs in a bridge network: its own addresses (172.30.x) mean nothing
// to a phone. The real address of the box comes from (1) the option host_addresses, (2) the Supervisor API (GET /network/info,
// needs hassio_api, default role). Nothing here runs on the path of a command.
import {isIPv4} from 'node:net';

const HOST = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/** An address a phone can use on the Wi-Fi: public-looking IPv4 of a LAN, never loopback, link-local, unspecified or the Supervisor network. */
export const usableIp = ip => isIPv4(ip) && !/^(127\.|169\.254\.|0\.|172\.30\.|2(2[4-9]|[3-5]\d)\.)/.test(ip);
const usableName = h => HOST.test(h) && !/^[0-9.]+$/.test(h) && h.length <= 80;   // a dotted number is an address, not a name
/** Splits a free list ("a, b;c") and keeps usable IPv4 addresses and host names, without duplicates. */
export function parseAddressList(text) {
  const out = [];
  for (const raw of String(text ?? '').split(/[\s,;]+/)) {
    const a = raw.trim();
    if (a && (usableIp(a) || usableName(a)) && !out.includes(a)) out.push(a);
  }
  return out;
}

/** IPv4 addresses (no prefix) of the interfaces of GET /network/info, primary and connected first. */
export function ipsFromNetworkInfo(info) {
  const list = Array.isArray(info?.data?.interfaces) ? info.data.interfaces : [];
  const rank = i => (i.connected ? 0 : 2) + (i.primary ? 0 : 1);
  const ips = [];
  for (const i of [...list].filter(i => i && i.enabled !== false).sort((a, b) => rank(a) - rank(b))) {
    const addrs = Array.isArray(i.ipv4?.address) ? i.ipv4.address : [];
    for (const a of addrs) { const ip = String(a).split('/')[0]; if (usableIp(ip) && !ips.includes(ip)) ips.push(ip); }
  }
  return ips;
}

/**
 * @param {object} o {manual: string (option host_addresses), supervisor: {url, token}|null, fetchImpl, timeoutMs, ttlMs, now}
 * @returns {() => Promise<{ips: string[], source: string}>} cached for ttlMs (a box can change address)
 */
export function createAddressProvider({manual = '', supervisor = null, fetchImpl = fetch, timeoutMs = 3000, ttlMs = 60000, now = Date.now} = {}) {
  let cache = null;
  const fixed = parseAddressList(manual);
  return async function addresses() {
    if (cache && now() - cache.at < ttlMs) return cache.value;
    let found = [], source = fixed.length ? 'option' : 'none';
    if (supervisor?.token) {
      try {
        const r = await fetchImpl(supervisor.url.replace(/\/$/, '') + '/network/info', {headers: {Authorization: 'Bearer ' + supervisor.token}, signal: AbortSignal.timeout(timeoutMs)});
        if (r.ok) { found = ipsFromNetworkInfo(await r.json()); if (found.length) source = fixed.length ? 'option+supervisor' : 'supervisor'; }
      } catch { /* the option or the fallback below */ }
    }
    const ips = [...fixed, ...found.filter(a => !fixed.includes(a))];
    const value = {ips, source};
    cache = {at: now(), value};
    return value;
  };
}
