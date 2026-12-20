// Installer page behind Home Assistant ingress (lot B1). A SEPARATE http server on its own port (8099), never behind Caddy and never on 8443:
//  - it answers only the Supervisor ingress gateway (172.30.32.2). Any other peer gets 403 and nothing else. Home Assistant has already
//    logged the user in (and `panel_admin: true` keeps the page for administrators), so there is no login here;
//  - the phones' API is not served here, and these routes do not exist on the phones' port (404 there).
// Every change (POST, DELETE) needs the header X-Talkaz-Ingress: a form of another site cannot send it, a script of another site
// cannot send it without a CORS preflight that this server never accepts.
import http from 'node:http';
import {html, css, js, viewerHtml, viewerJs} from './ingress-ui.mjs';
import {FONTS} from './ingress-fonts.mjs';
import {readAlarmHistory} from './alarm-history.mjs';
import {serveFile} from './model.mjs';
import {isVoiceEntity} from './voice-allow.mjs';

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const FILES = {'/': ['text/html; charset=utf-8', html], '/ui.css': ['text/css; charset=utf-8', css], '/ui.js': ['application/javascript; charset=utf-8', js]};
// What a user who is not an administrator gets instead: the download of the application and its version.
const VIEWER_FILES = {'/': ['text/html; charset=utf-8', viewerHtml], '/ui.css': FILES['/ui.css'], '/ui.js': ['application/javascript; charset=utf-8', viewerJs]};
const stripV6 = a => String(a ?? '').replace(/^::ffff:/i, '');

/** True when the peer is one of the allowed gateway addresses. */
export const peerAllowed = (req, allowed) => allowed.includes(stripV6(req.socket.remoteAddress));

/**
 * Who is calling (lot "un proche télécharge l'application"). The module is declared with `panel_admin: false`, so Home Assistant lets every
 * user open the panel and the Supervisor no longer keeps non-administrators out. This module does it, on the server:
 *  - no X-Remote-User-Id: not a user known to Home Assistant -> refused (null). INGRESS_REQUIRE_USER=0 turns that off (the caller is then a viewer);
 *  - administrator = the header X-Remote-User-Groups is present and lists `system-admin`. Nothing else makes an administrator: a missing
 *    header (a Supervisor older than 2026.11, which sends no groups) gives a viewer, never an administrator.
 * A viewer only sees the download of the application and its version.
 * @returns {{tag: string, admin: boolean, groups: boolean}|null} tag: 8 characters of the user id, for the journal
 */
export function ingressIdentity(req, requireUser = true) {
  const id = String(req.headers['x-remote-user-id'] ?? ''), groups = req.headers['x-remote-user-groups'];
  const valid = /^[A-Za-z0-9_-]{1,64}$/.test(id);
  if (requireUser && !valid) return null;
  const admin = valid && groups !== undefined && String(groups).split(',').map(x => x.trim()).includes('system-admin');
  return {tag: valid ? id.slice(0, 8) : '-', admin, groups: groups !== undefined};
}

/**
 * Display name that the Supervisor forwards (X-Remote-User-Display-Name, else the user name). Node reads header bytes as latin1: bytes of a UTF-8 name are
 * decoded again. Control characters out, 40 characters at most. Empty when nothing usable.
 */
export function ingressDisplayName(req) {
  const raw = String(req.headers['x-remote-user-display-name'] ?? req.headers['x-remote-user-name'] ?? '');
  let s = raw;
  try { const u = Buffer.from(raw, 'latin1').toString('utf8'); if (!u.includes('\uFFFD')) s = u; } catch { /* keep the raw text */ }
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

/**
 * @param {object} o {allowed: string[], admin (home-admin), accounts, sessions, keys, connector, loxone, config, homeId, homeName, version, tlsInfo, addresses, log}
 * @returns {http.Server} not listening yet
 */
export function createIngressServer({allowed, admin, accounts, sessions, connector, loxone, config, homeId, homeName, version, tlsInfo, addresses, alarmFiles = [], requireUser = true, assist = null, sync = null, apk = null, voiceAllow = null, phrases = null, journal = () => true, log = () => {}}) {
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

  let noGroupsWarned = false;
  const server = http.createServer(async (req, res) => {
    if (!peerAllowed(req, allowed)) { res.writeHead(403); return res.end(); }   // not the gateway: nothing is said
    try {
      const who = ingressIdentity(req, requireUser);
      if (who === null) return send(res, 403, {error: 'Page réservée aux utilisateurs de Home Assistant.'});
      const path = new URL(req.url, 'http://x').pathname, method = req.method, ip = 'ingress:' + who.tag, isAdmin = who.admin;
      if (method === 'GET' && FONTS[path]) return sendFont(res, FONTS[path]);
      // The page and its script depend on who asks: an administrator gets the installer page, anybody else gets the download only.
      const files = isAdmin ? FILES : VIEWER_FILES;
      if (method === 'GET' && files[path]) return send(res, 200, files[path][1], files[path][0]);
      // Open to every Home Assistant user (the APK is public): the version offered, and the file.
      if (method === 'GET' && path === '/api/app-info') { const a = apk?.info(); return send(res, 200, {version, app: a ? {versionName: a.versionName, versionCode: a.versionCode, size: a.size} : null}); }
      // A Home Assistant user, administrator or not, asks for the invitation of his own phone. ALWAYS a member: the groups header plays no part here.
      // Without the user id of Home Assistant there is no invitation, whatever INGRESS_REQUIRE_USER says.
      if (method === 'POST' && path === '/api/invite-me') {
        if (req.headers['x-talkaz-ingress'] !== '1') return send(res, 403, {error: 'Requête refusée.'});
        const haUser = String(req.headers['x-remote-user-id'] ?? '');
        const r = await admin.inviteFromHa({haUser, haName: ingressDisplayName(req), ip});
        return send(res, r.status, r.body);
      }
      if (method === 'GET' && path === '/download/talkaz.apk') {
        const a = apk?.info();
        if (!a) return send(res, 404, {error: 'app_unavailable'});
        return serveFile(req, res, {file: a.file, size: a.size, sha: a.sha256, type: 'application/vnd.android.package-archive', headers: {'Content-Disposition': 'attachment; filename="talkaz.apk"'}});
      }
      // Everything below is for administrators only, and the answer for anybody else is 403 for every /api route, existing or not.
      if (!isAdmin) {
        if (!who.groups && !noGroupsWarned) { noGroupsWarned = true; log('Ingress : le Supervisor n’envoie pas X-Remote-User-Groups (Supervisor plus ancien que 2026.11 ?). Personne n’est reconnu administrateur : seul le téléchargement de l’application est proposé.'); }
        if (path.startsWith('/api/') || method !== 'GET') { journal({event: 'ingress', stage: 'request', result: 'refused', reason: 'not-admin', ip}); return send(res, 403, {error: 'Réservé aux administrateurs de Home Assistant.'}); }
        return send(res, 404, {error: 'Route inconnue'});
      }
      if (method === 'GET' && path === '/api/state') return send(res, 200, await state());
      if (method === 'GET' && path === '/api/alarm-history') return send(res, 200, {events: readAlarmHistory({files: alarmFiles, sessions})});
      if (method === 'GET' && path === '/api/phrases') return send(res, 200, {phrases: phrases ? phrases.list() : []});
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
