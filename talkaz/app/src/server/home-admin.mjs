// Administration of the house (lot A1): joining by token, roles, invitations, approval of keys, removal of devices.
// This module holds the rules and returns {status, body}. app.mjs maps routes to it (phones, port 8443) and ingress.mjs maps the
// installer page to it (port 8099). It never touches the path of a voice command.
//
// Every administration action of a phone is SIGNED, with the mechanism of the alarm (ADR 0008):
//   1. the admin asks for the action (POST /api/admin/request): the server checks it and binds it to a random 32-byte challenge (30 s, one use);
//   2. the phone signs those 32 bytes with its attested key, after the fingerprint (ECDSA P-256, SHA-256, DER);
//   3. the server checks session, ACTIVE key of that session, signature, delay, one use (POST /api/admin/confirm), then runs the action
//      it stored at step 1. The phone cannot change the action after signing, the challenge does not carry it.
import {createOneShot, verifySignature} from './alarm-guard.mjs';
import {ROLES, INVITE_TTL_MS, COMMISSION_TTL_MS, HA_USER_RE, MAX_HA_DEVICES_PER_USER} from './accounts.mjs';
import {qrSvg} from './qr.mjs';

export const ADMIN_CHALLENGE_TTL_MS = 30000;
export const ACTIONS = ['invite', 'approve-key', 'revoke-device', 'revoke-key'];
const ID = /^[A-Za-z0-9_-]{1,40}$/, CODE = /^[0-9]{6}$/;
const out = (status, body, extra = {}) => ({status, body, ...extra});
const fail = (status, reason, error) => out(status, {error, reason});
const clean = s => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * @param {object} o {config, homeId, homeName, sessions, keys, accounts, audit (alarm journal), adminAudit (administration journal),
 *   now, tlsInfo, addresses, onRevoked(sessionId)}
 */
export function createHomeAdmin({config, homeId, homeName, sessions, keys, accounts, audit, adminAudit, now = Date.now, tlsInfo, addresses, onRevoked = () => {}, onKeysChanged = () => {}}) {
  const challenges = createOneShot({now, ttlMs: ADMIN_CHALLENGE_TTL_MS, perSession: 5, total: 100});
  const live = () => new Set(sessions.list().map(s => s.id));
  /** Sessions whose key is approved. Only those can sign: an admin without an active key is not able to administer. */
  const signing = () => new Set(sessions.list().map(s => s.id).filter(id => keys.sessionStatus(id) === 'active'));
  const roleOf = sessionId => accounts.device(sessionId);
  const j = (row, store = adminAudit) => store.append(row);

  // ---- link and QR ----
  /** talkaz://join?v=1&h=<addresses>&p=<port>&fp=<spki-sha256>&home=<homeId>&n=<name>&t=<token> (contract: docs/specs/v1.0-api.md). */
  async function joinLink(token) {
    const tls = tlsInfo();
    if (!tls) throw Object.assign(Error('TLS absent'), {code: 'no-tls'});
    const {ips, source} = await addresses();
    const hosts = ips.length ? ips : ['homeassistant.local'];
    const link = 'talkaz://join?' + ['v=1', 'h=' + hosts.join(','), 'p=' + config.publicPort, 'fp=' + tls.fingerprint, 'home=' + homeId, 'n=' + encodeURIComponent(homeName), 't=' + token].join('&');
    return {link, svg: qrSvg(link, {level: 'M'}), addresses: hosts, addressSource: source};
  }

  // ---- commissioning (ingress) ----
  /** The installer page asks for a commissioning code. The first phone that presents it becomes admin and installer. */
  async function commission({by = 'ingress', ip} = {}) {
    let t;
    try { t = accounts.createToken({kind: 'commission', role: 'admin', installer: true, by}); } catch { return fail(500, 'error', 'Mise en service impossible.'); }
    try {
      const l = await joinLink(t.token);
      j({event: 'commission', stage: 'create', result: 'ok', via: by, ip, role: 'admin'});
      return out(200, {link: l.link, svg: l.svg, addresses: l.addresses, addressSource: l.addressSource, expiresAt: new Date(t.expiresAt).toISOString(), expiresInMs: COMMISSION_TTL_MS});
    } catch (e) {
      accounts.revokeTokens('commission');
      if (e.code === 'no-tls') return fail(409, 'no-tls', 'Certificat du module introuvable : redémarre le module.');
      return fail(500, 'error', 'Mise en service impossible.');
    }
  }

  // ---- a Home Assistant user invites his own phone (page of the family member) ----
  // The owner decided: automatic, no approval by an administrator. The role is ALWAYS member (never admin, never installer): it is fixed here,
  // whatever the headers or the body said. The invitation has the format, the life (10 minutes), the single use and the hash of every invitation.
  const haRequests = [];   // times of the last creations, for the limit of the whole house
  const HA_PER_HOUR = 10, HA_PER_USER_HOUR = 3, haUserRequests = new Map();   // per Home Assistant user: one account cannot use up the whole limit of the house
  /** @param {{haUser: string, haName?: string, tag?: string, ip?: string}} o  haUser: X-Remote-User-Id, required (not optional, whatever INGRESS_REQUIRE_USER says) */
  async function inviteFromHa({haUser, haName = '', ip} = {}) {
    if (typeof haUser !== 'string' || !HA_USER_RE.test(haUser)) return fail(403, 'no-identity', 'Home Assistant n’a pas donné votre identité. Ouvrez la page depuis Home Assistant.');
    const t0 = now();
    while (haRequests.length && t0 - haRequests[0] > 3600000) haRequests.shift();
    if (haRequests.length >= HA_PER_HOUR) { j({event: 'invite', stage: 'execute', result: 'refused', reason: 'house-limit', ip}); return fail(429, 'house-limit', 'Trop d’invitations cette heure. Réessayez plus tard.'); }
    const alive = live(), mine = accounts.devices().filter(d => d.haUser === haUser && alive.has(d.sessionId)).length;
    const userTimes = haUserRequests.get(haUser) ?? [];
    while (userTimes.length && t0 - userTimes[0] > 3600000) userTimes.shift();
    if (mine >= MAX_HA_DEVICES_PER_USER) { j({event: 'invite', stage: 'execute', result: 'refused', reason: 'user-limit', ip}); return fail(409, 'user-limit', 'Trois téléphones sont déjà liés à votre compte. Demandez à un administrateur d’en retirer un.'); }
    if (userTimes.length >= HA_PER_USER_HOUR) { j({event: 'invite', stage: 'execute', result: 'refused', reason: 'user-rate', ip}); return fail(429, 'user-rate', 'Trop de demandes pour votre compte cette heure. Réessayez plus tard.'); }
    // The slot is taken BEFORE the first await: parallel requests cannot all pass the check. Given back if the creation fails.
    haRequests.push(t0); userTimes.push(t0); haUserRequests.set(haUser, userTimes);
    const release = () => { const a = haRequests.indexOf(t0); if (a >= 0) haRequests.splice(a, 1); const b = userTimes.lastIndexOf(t0); if (b >= 0) userTimes.splice(b, 1); if (!userTimes.length) haUserRequests.delete(haUser); };
    let t;
    const name = clean(haName).slice(0, 40);
    try { t = accounts.createToken({kind: 'invite', role: 'member', installer: false, name: name || 'Proche', by: 'ha:' + haUser.slice(0, 8), haUser, haName: name}); } catch { release(); return fail(500, 'error', 'Invitation impossible.'); }
    try {
      const l = await joinLink(t.token);
      j({event: 'invite', stage: 'execute', result: 'ok', reason: 'ha', role: 'member', label: name, via: 'ha:' + haUser.slice(0, 8), ip});
      return out(200, {link: l.link, expiresAt: new Date(t.expiresAt).toISOString(), expiresInMs: INVITE_TTL_MS});
    } catch (e) {
      release();
      try { accounts.revokeToken(t.id); } catch { /* it expires in 10 minutes anyway */ }
      return e.code === 'no-tls' ? fail(409, 'no-tls', 'Certificat du module introuvable.') : fail(500, 'error', 'Invitation impossible.');
    }
  }

  // ---- joining with a token (public route, rate-limited by the caller) ----
  async function join({token, label, ip, maxSessions}) {
    const refuse = (status, reason, error) => { j({event: 'join', stage: 'token', result: 'refused', reason, ip}); return fail(status, reason, error); };
    if (typeof token !== 'string') return refuse(400, 'bad-request', 'Requête invalide.');
    if (sessions.list().length >= maxSessions) return refuse(429, 'too-many-sessions', 'Trop de sessions actives. Un administrateur peut en retirer.');
    const used = accounts.consumeToken(token);
    if (!used.ok) return refuse(401, 'token-invalid', 'Jeton invalide, utilisé ou expiré.');
    const e = used.entry;
    const {token: sessionToken, session} = await sessions.create(typeof label === 'string' && clean(label) ? clean(label) : (e.name || 'Téléphone'));
    accounts.setDevice(session.id, {role: e.role, installer: e.installer, name: e.name, via: e.kind, autoApprove: e.kind === 'commission', haUser: e.haUser, haName: e.haName});
    j({event: 'join', stage: 'token', result: 'ok', reason: e.kind, session: session.id, role: e.role, via: e.by, ip, label: e.name || session.label});
    return out(200, {id: session.id, label: session.label, role: e.role, installer: e.installer, homeId, name: homeName, expiresAt: new Date(session.expiresAt).toISOString()}, {sessionToken, session});
  }

  // ---- who am I ----
  function me(auth) {
    const sid = auth.session?.id ?? null, acc = sid ? roleOf(sid) : null;
    return out(200, {sessionId: sid, role: acc?.role ?? 'member', installer: acc?.installer === true, legacy: !acc, homeId, name: homeName, key: sid ? {status: keys.sessionStatus(sid)} : null,
      pendingApprovals: acc?.role === 'admin' ? keys.pending().filter(k => k.sessionId !== sid).length : 0});   // not the key of the asking admin: he does not approve himself   // the app shows a banner to an administrator
  }

  // ---- reading (admin session) ----
  const isAdmin = auth => Boolean(auth.session && roleOf(auth.session.id)?.role === 'admin');
  /** `withCode`: the 6-digit code of a pending key is for the admin phones, which compare it with the new phone. The installer page does not need it. */
  function devicesView(auth, {withCode = true} = {}) {
    const kById = new Map();
    for (const k of keys.list()) kById.set(k.sessionId, k);
    return sessions.list().map(s => {
      const a = roleOf(s.id), k = kById.get(s.id);
      return {id: s.id, label: s.label, name: a?.name ?? '', role: a?.role ?? 'member', installer: a?.installer === true, legacy: !a, viaHa: a?.haUser ? {name: a.haName || ''} : null, current: s.id === auth.session?.id,
        createdAt: new Date(s.createdAt).toISOString(), lastSeenAt: new Date(s.lastSeenAt).toISOString(),
        key: k ? {keyId: k.keyId, status: k.status, level: k.level ?? null, label: k.label, ip: k.ip ?? null, createdAt: new Date(k.createdAt).toISOString(), ...(k.replaced ? {replaced: true} : {}), ...(withCode && k.status === 'pending' ? {code: k.code} : {})} : null};
    });
  }
  function devices(auth) {
    if (!isAdmin(auth)) return fail(403, 'not-admin', 'Réservé aux administrateurs.');
    return out(200, {devices: devicesView(auth), admins: accounts.adminCount(live())});
  }

  // ---- the actions: check (step 1) and run (step 3) ----
  /** 409 when `sessionId` is an admin with an active key and no other admin with an active key remains. */
  function lastAdmin(sessionId) {
    if (roleOf(sessionId)?.role === 'admin' && keys.sessionStatus(sessionId) === 'active' && accounts.adminCount(signing()) <= 1) return fail(409, 'last-admin', 'Impossible de retirer le dernier administrateur.');
    return null;
  }
  function checkTarget(actor, targetId) {
    const target = sessions.list().find(s => s.id === targetId);
    if (!target) return fail(404, 'unknown-device', 'Appareil inconnu.');
    const t = roleOf(targetId);
    const last = lastAdmin(targetId);
    if (last) return last;
    // The installer cannot remove the customer's administrator. The customer can remove the installer.
    if (actor && roleOf(actor)?.installer && t?.role === 'admin' && !t.installer && actor !== targetId) return fail(403, 'owner-protected', 'L’installateur ne peut pas retirer l’administrateur du client.');
    return null;
  }
  /** Validates the parameters and the state. Returns {error} (an out()) or {params} (cleaned). */
  function check(actor, action, p) {
    switch (action) {
      case 'invite': {
        if (!ROLES.includes(p?.role)) return {error: fail(400, 'bad-request', 'Rôle invalide (admin ou member).')};
        const name = clean(p.name).slice(0, 40);
        if (accounts.tokens().filter(t => t.kind === 'invite' && !t.haUser).length >= 10) return {error: fail(429, 'token-limit', 'Trop d’invitations en attente. Attends 10 minutes.')};
        return {params: {role: p.role, name}};
      }
      case 'approve-key': {
        if (typeof p?.keyId !== 'string' || !ID.test(p.keyId) || typeof p.code !== 'string' || !CODE.test(p.code)) return {error: fail(400, 'bad-request', 'Clé ou code invalide (6 chiffres).')};
        const list = keys.list(), k = list.find(x => x.keyId === p.keyId);
        if (!k) return {error: fail(404, 'unknown-key', 'Clé inconnue ou expirée.')};
        if (k.status !== 'pending') return {error: fail(409, 'not-pending', 'Cette clé est déjà active.')};
        if (k.code !== p.code) return {error: fail(403, 'code', 'Code incorrect. Compare avec l’écran du nouveau téléphone.')};
        return {params: {keyId: p.keyId, code: p.code, sessionId: k.sessionId}};   // the target phone is fixed at step 1: a key replaced since then is not approved
      }
      case 'revoke-device': {
        if (typeof p?.sessionId !== 'string' || !ID.test(p.sessionId)) return {error: fail(400, 'bad-request', 'Appareil invalide.')};
        const e = checkTarget(actor, p.sessionId);
        return e ? {error: e} : {params: {sessionId: p.sessionId}};
      }
      case 'revoke-key': {
        if (typeof p?.keyId !== 'string' || !ID.test(p.keyId)) return {error: fail(400, 'bad-request', 'Clé invalide.')};
        const k = keys.list().find(x => x.keyId === p.keyId);
        if (!k) return {error: fail(404, 'unknown-key', 'Clé inconnue.')};
        const e = sessions.list().some(x => x.id === k.sessionId) ? checkTarget(actor, k.sessionId) : null;   // revoking the key of an admin is removing that admin: same rules
        return e ? {error: e} : {params: {keyId: p.keyId}};
      }
    }
    return {error: fail(400, 'bad-request', 'Action inconnue.')};
  }

  /** Step 1. The challenge is bound to the action. */
  function request(auth, body) {
    if (!isAdmin(auth)) return fail(403, 'not-admin', 'Réservé aux administrateurs.');
    if (keys.sessionStatus(auth.session.id) !== 'active') return fail(403, keys.sessionStatus(auth.session.id) ? 'key-pending' : 'no-key', 'Ce téléphone n’a pas de clé d’empreinte approuvée.');
    const action = body?.action;
    if (!ACTIONS.includes(action)) return fail(400, 'bad-request', 'Action inconnue.');
    const c = check(auth.session.id, action, body);
    if (c.error) { j({event: action, stage: 'request', result: 'refused', reason: c.error.body.reason, session: auth.session.id}); return c.error; }
    const {id, bytes} = challenges.add(auth.session.id, {action, params: c.params});
    j({event: action, stage: 'request', result: 'challenge', session: auth.session.id});
    return out(200, {challengeId: id, challenge: bytes.toString('base64'), expiresInMs: ADMIN_CHALLENGE_TTL_MS, action});
  }

  /** Step 3. Same refusal text for every failure of the proof, like the alarm. */
  async function confirm(auth, body, ip) {
    const deny = (reason, extra = {}) => { j({event: 'admin', stage: 'confirm', result: 'refused', reason, session: auth.session?.id, ip, ...extra}); return out(403, {error: 'Confirmation refusée.'}); };
    if (!auth.session) return deny('no-session');
    const keyId = typeof body?.keyId === 'string' ? body.keyId : undefined;
    const taken = challenges.take(body?.challengeId, auth.session.id);   // removed now, whatever follows
    if (!taken.ok) return deny(taken.reason, {keyId});
    const key = keys.get(keyId, auth.session.id);
    if (!key) return deny(keys.statusOf(keyId, auth.session.id) === 'pending' ? 'key-pending' : 'unknown-key', {keyId});
    if (!verifySignature(key, taken.entry.bytes, body.signature)) return deny('bad-signature', {keyId});
    if (!isAdmin(auth)) return deny('not-admin', {keyId});   // the role may have changed since step 1
    const {action, params} = taken.entry, actor = auth.session.id;
    if (!j({event: action, stage: 'confirm', result: 'accepted', session: actor, keyId, ip})) return out(403, {error: 'Confirmation refusée.'});   // no journal, no action
    const again = check(actor, action, params);   // the state may have changed in 30 s
    if (again.error) { j({event: action, stage: 'execute', result: 'refused', reason: again.error.body.reason, session: actor}); return again.error; }
    const done = await run(auth, action, params, ip);
    try { onKeysChanged(); } catch { /* the notifications never block an action */ }
    return done;
  }

  async function run(auth, action, p, ip) {
    const actor = auth.session?.id ?? null, via = actor ?? 'ingress';
    switch (action) {
      case 'invite': {
        let t;
        try { t = accounts.createToken({kind: 'invite', role: p.role, name: p.name, by: actor}); } catch (e) { return e.code === 'token-limit' ? fail(429, 'token-limit', 'Trop d’invitations en attente. Attends 10 minutes.') : fail(500, 'error', 'Invitation impossible.'); }
        try {
          const l = await joinLink(t.token);
          j({event: 'invite', stage: 'execute', result: 'ok', session: actor, role: p.role, label: p.name, ip});
          return out(200, {ok: true, action, role: p.role, name: p.name, link: l.link, svg: l.svg, addresses: l.addresses, expiresAt: new Date(t.expiresAt).toISOString(), expiresInMs: INVITE_TTL_MS});
        } catch (e) { try { accounts.revokeToken(t.id); } catch { /* the token expires in 10 minutes anyway */ } return e.code === 'no-tls' ? fail(409, 'no-tls', 'Certificat du module introuvable : redémarre le module.') : fail(500, 'error', 'Invitation impossible.'); }
      }
      case 'approve-key': {
        const r = keys.approve(p.keyId, p.code, {allowSeveral: true, sessionId: p.sessionId});
        if (r.error) { j({event: action, stage: 'execute', result: 'refused', reason: r.error, session: actor, keyId: p.keyId}); return fail(r.error === 'code' ? 403 : r.error === 'unknown' ? 404 : 409, r.error === 'unknown' ? 'unknown-key' : r.error, 'Approbation refusée.'); }
        j({event: action, stage: 'execute', result: 'ok', session: actor, target: r.key.sessionId, keyId: p.keyId, label: r.key.label, ip});
        j({event: 'key', stage: 'approve', result: 'ok', reason: 'admin', session: r.key.sessionId, keyId: p.keyId, label: r.key.label, ip}, audit);   // the alarm journal keeps the life of the keys
        return out(200, {ok: true, action, keyId: p.keyId, label: r.key.label});
      }
      case 'revoke-key': {
        const label = keys.labelOf(p.keyId);
        if (!keys.revoke(p.keyId)) return fail(404, 'unknown-key', 'Clé inconnue.');
        j({event: action, stage: 'execute', result: 'ok', session: actor, keyId: p.keyId, label, ip});
        j({event: 'key', stage: 'revoke', result: 'ok', reason: 'admin', keyId: p.keyId, label}, audit);
        return out(200, {ok: true, action, keyId: p.keyId});
      }
      case 'revoke-device': {
        const target = sessions.list().find(s => s.id === p.sessionId), acc = roleOf(p.sessionId);
        if (!await sessions.revoke(p.sessionId)) return fail(404, 'unknown-device', 'Appareil inconnu.');
        keys.removeSession(p.sessionId); accounts.removeDevice(p.sessionId); onRevoked(p.sessionId);
        j({event: action, stage: 'execute', result: 'ok', session: actor, target: p.sessionId, role: acc?.role ?? 'member', label: target?.label, via: actor ? undefined : 'ingress', ip});
        return out(200, {ok: true, action, sessionId: p.sessionId}, actor === p.sessionId ? {clearCookie: true} : {});
      }
    }
    return fail(400, 'bad-request', 'Action inconnue.');
  }

  /** Removal from the installer page: Home Assistant already protects the page, so no signature and no "last admin" rule
   *  (all the phones may be lost: the page is the way back). The next phone is commissioned again. */
  async function revokeFromIngress(targetId, {ip} = {}) {
    if (typeof targetId !== 'string' || !ID.test(targetId)) return fail(400, 'bad-request', 'Appareil invalide.');
    return run({session: null}, 'revoke-device', {sessionId: targetId}, ip);
  }

  return {joinLink, commission, inviteFromHa, join, me, devices, devicesView, isAdmin, request, confirm, revokeFromIngress, roleOf, live, lastAdmin, get pendingChallenges() { return challenges.size; }};
}
