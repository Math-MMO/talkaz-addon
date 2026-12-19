// Installer page behind Home Assistant ingress (lot B1). A SEPARATE http server on its own port (8099), never behind Caddy and never on 8443:
//  - it answers only the Supervisor ingress gateway (172.30.32.2). Any other peer gets 403 and nothing else. Home Assistant has already
//    logged the user in (and `panel_admin: true` keeps the page for administrators), so there is no login here;
//  - the phones' API is not served here, and these routes do not exist on the phones' port (404 there).
// Every change (POST, DELETE) needs the header X-Talkaz-Ingress: a form of another site cannot send it, a script of another site
// cannot send it without a CORS preflight that this server never accepts.
import http from 'node:http';
import {html, css, js} from './ingress-ui.mjs';
import {FONTS} from './ingress-fonts.mjs';
import {readAlarmHistory} from './alarm-history.mjs';
import {serveFile} from './model.mjs';
import {isVoiceEntity} from './voice-allow.mjs';

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const FILES = {'/': ['text/html; charset=utf-8', html], '/ui.css': ['text/css; charset=utf-8', css], '/ui.js': ['application/javascript; charset=utf-8', js]};
const stripV6 = a => String(a ?? '').replace(/^::ffff:/i, '');

/** True when the peer is one of the allowed gateway addresses. */
export const peerAllowed = (req, allowed) => allowed.includes(stripV6(req.socket.remoteAddress));

/**
 * Who may use the page. The Supervisor already refuses non-administrators when `panel_admin` is set (current versions) and then adds
 * X-Remote-User-Id (and X-Remote-User-Groups). We ask for it too, so an older Supervisor that does not filter cannot open the page to anyone:
 * no user id, no page; with a groups header, `system-admin` must be in it. INGRESS_REQUIRE_USER=0 turns this off (Supervisor too old).
 * @returns {string|null} a short user tag for the journal, or null when refused
 */
export function ingressUser(req, requireUser = true) {
  const id = String(req.headers['x-remote-user-id'] ?? ''), groups = req.headers['x-remote-user-groups'];
  if (!requireUser) return id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || '-';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  if (groups !== undefined && !String(groups).split(',').map(x => x.trim()).includes('system-admin')) return null;
  return id.slice(0, 8);
}

/**
 * @param {object} o {allowed: string[], admin (home-admin), accounts, sessions, keys, connector, loxone, config, homeId, homeName, version, tlsInfo, addresses, log}
 * @returns {http.Server} not listening yet
 */
export function createIngressServer({allowed, admin, accounts, sessions, connector, loxone, config, homeId, homeName, version, tlsInfo, addresses, alarmFiles = [], requireUser = true, assist = null, sync = null, apk = null, voiceAllow = null, journal = () => true, log = () => {}}) {
  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(status, {'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP});
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  const sendFont = (res, buf) => {
    res.writeHead(200, {'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP});
    res.end(buf);
  };

  async function state() {
    const a = await addresses(), tls = tlsInfo();
    return {version, home: {id: homeId, name: homeName}, haVia: config.haVia, ai: Boolean(config.ai), apkUrl: config.apkUrl || null,
      app: (a => a ? {versionName: a.versionName, versionCode: a.versionCode, size: a.size, sha256: a.sha256, certSha256: a.certSha256} : null)(apk?.info()),
      address: {ips: a.ips, source: a.source, port: config.publicPort}, tls: tls ? {fingerprint: tls.fingerprint, validTo: tls.validTo, source: config.tlsSource} : null,
      connections: {homeAssistant: connector.status(), loxone: loxone.status()},
      deviceSource: config.deviceSource ?? 'devices_json', devicesCount: sync?.status().total ?? null, assist: assist ? assist.state() : null, voice: sync ? sync.voice() : [],
      admins: accounts.adminCount(admin.live()), devices: admin.devicesView({session: null}, {withCode: false})};
  }

  // A small JSON body (the page sends a few bytes).
  const readJson = req => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 2048) { reject(Object.assign(Error('trop gros'), {code: 'too-big'})); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(null); } });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    if (!peerAllowed(req, allowed)) { res.writeHead(403); return res.end(); }   // not the gateway: nothing is said
    try {
      const user = ingressUser(req, requireUser);
      if (user === null) return send(res, 403, {error: 'Page réservée aux administrateurs de Home Assistant.'});
      const path = new URL(req.url, 'http://x').pathname, method = req.method, ip = 'ingress:' + user;
      if (method === 'GET' && FONTS[path]) return sendFont(res, FONTS[path]);
      if (method === 'GET' && FILES[path]) return send(res, 200, FILES[path][1], FILES[path][0]);
      if (method === 'GET' && path === '/download/talkaz.apk') {
        const a = apk?.info();
        if (!a) return send(res, 404, {error: 'app_unavailable'});
        return serveFile(req, res, {file: a.file, size: a.size, sha: a.sha256, type: 'application/vnd.android.package-archive', headers: {'Content-Disposition': 'attachment; filename="talkaz.apk"'}});
      }
      if (method === 'GET' && path === '/api/state') return send(res, 200, await state());
      if (method === 'GET' && path === '/api/alarm-history') return send(res, 200, {events: readAlarmHistory({files: alarmFiles, sessions})});
      if (method === 'GET' && path === '/api/devices') return send(res, 200, {devices: admin.devicesView({session: null}, {withCode: false})});
      const mutates = method === 'POST' || method === 'DELETE';
      if (mutates && req.headers['x-talkaz-ingress'] !== '1') return send(res, 403, {error: 'Requête refusée.'});
      if (method === 'POST' && path === '/api/commission') { const r = await admin.commission({by: ip, ip}); return send(res, r.status, r.body); }
      if (method === 'POST' && path === '/api/voice-allow') {
        // The administrator allows a script or a button to the voice (or takes the right back). Only an entity that Assist exposes, and that devices.json does not decide.
        const body = await readJson(req);
        if (!voiceAllow || !sync || !body || !isVoiceEntity(body.entity) || typeof body.allow !== 'boolean') return send(res, 400, {error: 'Demande invalide.'});
        const item = sync.voice().find(x => x.entity === body.entity);
        if (!item) return send(res, 404, {error: 'Ce script ou ce bouton n’est pas exposé à Assist.'});
        if (item.fixed) return send(res, 409, {error: 'Ce réglage vient de devices.json.'});
        if (!journal({event: 'voice-allow', stage: 'execute', result: body.allow ? 'allowed' : 'revoked', target: body.entity, ip})) return send(res, 503, {error: 'Journal indisponible : réglage refusé.'});   // no journal, no change
        if (!voiceAllow.set(body.entity, body.allow)) return send(res, 500, {error: 'Réglage non enregistré.'});
        await sync.run();   // the list follows at once
        return send(res, 200, {voice: sync.voice()});
      }
      const del = method === 'DELETE' && path.match(/^\/api\/devices\/([A-Za-z0-9_-]{1,40})$/);
      if (del) { const r = await admin.revokeFromIngress(del[1], {ip}); return send(res, r.status, r.body); }
      send(res, 404, {error: 'Route inconnue'});
    } catch (e) {
      if (res.headersSent) return res.end();
      send(res, 500, {error: 'Erreur du module.'});
      log('Erreur ingress : ' + (e?.code || e?.name));
    }
  });
  return server;
}
