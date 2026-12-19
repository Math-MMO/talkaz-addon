// Loxone write access, limited to the alarm control (ADR 0008). The monitor and its read-only commands stay untouched.
//
// Authentication: the token of the existing account (LOXONE_USER / LOXONE_PASSWORD), on a WebSocket of its own with the same
// encrypted channel as the monitor (RSA key exchange, AES, getkey2 + getjwt: the password never travels). One connection per
// command, closed with killtoken right after. No HTTP basic. HTTPS is not used: a Miniserver certificate names a loxonecloud.com
// host, not a local address, and nothing in this project shows a Gen 2 Miniserver answering HTTPS on the LAN.
//
// Safety:
//  - the uuid must be in the allow-list given by the caller (the devices of type `alarm`) AND have the 8-4-4-16 shape;
//  - the operation is `arm` (on) or `disarm` (off), nothing else; the client refuses anything but on/off of a uuid;
//  - after a refused authentication nothing is tried for a minute (a blocked account helps nobody);
//  - secrets and the uuid never appear in an error message.
import {createLoxoneClient} from './loxone/ws-client.mjs';
import {ConnectorError} from './errors.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{16}$/i;
const COMMAND = Object.freeze({arm: 'on', disarm: 'off'});
const DENIED = new Set([401, 403]);
const AUTH_REFUSED = new Set([401, 412, 4003]);
const BLOCK_MS = 60000;

/**
 * @param {object} o
 * @param {{host,user,password,visuPassword?}|null} o.credentials  null = inactive
 * @param {() => Iterable<string>} o.allowed         uuids of the alarm devices, read at each call (the list can change)
 * @param {Function} [o.clientFactory]               () => client with connect(), control(uuid, 'on'|'off', opts), close(); injectable for tests
 */
export function createLoxoneControl({credentials, allowed, clientFactory, pin = null, now = Date.now}) {
  const make = clientFactory ?? (() => createLoxoneClient({host: credentials.host, user: credentials.user, password: credentials.password, info: 'habitat-voice-control', pin}));
  let blockedUntil = 0, chain = Promise.resolve();
  async function run(uuid, verb) {
    if (now() < blockedUntil) throw new ConnectorError('Loxone : authentification refusée récemment', 'unreachable');
    const t0 = performance.now(), client = make();
    try {
      try { await client.connect(); }
      catch (e) {
        if (e?.code === 'key-mismatch') throw new ConnectorError('Clé du Miniserver différente de celle mémorisée', 'key-mismatch');   // nothing was sent, no password was given
        if (AUTH_REFUSED.has(e?.code)) blockedUntil = now() + BLOCK_MS;
        throw new ConnectorError('Loxone injoignable', 'unreachable');
      }
      try { await client.control(uuid, verb, {visuPassword: credentials.visuPassword}); }
      catch (e) {
        const c = e?.code;
        if (DENIED.has(c)) throw new ConnectorError('Droits Loxone manquants', 'forbidden');
        if (c === 'timeout') throw new ConnectorError('Loxone : délai dépassé', 'timeout');
        if (typeof c === 'number') throw new ConnectorError('Loxone a refusé la commande (' + c + ')', 'refused');
        throw new ConnectorError('Réponse Loxone illisible', 'unknown');   // the command may have run: never a success
      }
    } finally { try { await client.close(); } catch { /* already closed */ } }
    return {ackMs: Math.round((performance.now() - t0) * 10) / 10};
  }
  return {
    get enabled() { return Boolean(credentials); },
    /**
     * Sends `arm` or `disarm`. Resolves {ackMs} once the Miniserver accepted the command.
     * Rejects with ConnectorError, code: 'not-allowed' (nothing sent), 'forbidden' (401/403: the account lacks the right),
     * 'timeout' and 'unknown' (the command may have run), 'unreachable' (not sent), 'refused' (other refusal).
     */
    async send(uuid, operation) {
      const verb = typeof operation === 'string' && Object.hasOwn(COMMAND, operation) ? COMMAND[operation] : undefined;   // not 'toString', not '__proto__'
      const known = typeof uuid === 'string' && UUID.test(uuid) ? [...allowed()].find(u => String(u).toLowerCase() === uuid.toLowerCase()) : undefined;
      if (!verb || !known) throw new ConnectorError('Commande Loxone refusée', 'not-allowed');
      if (!credentials) throw new ConnectorError('Loxone non configuré', 'not-allowed');
      const job = chain.then(() => run(String(known), verb));   // one connection at a time
      chain = job.catch(() => {});
      return job;
    }
  };
}
