// Owner commands, shared by the CLI (scripts/sessions.mjs) and the add-on stdin channel (server.mjs, ADMIN_STDIN=1).
// One parser, one executor. Output lines never hold a secret: ids and labels only.
import {createInterface} from 'node:readline';
import {DeviceKeyStore, PENDING_TTL_MS} from './device-keys.mjs';

export const MAX_LINE = 200;
export const COMMANDS = {
  'list': [], 'revoke': ['id'], 'revoke-all': [], 'list-keys': [], 'pending-keys': [], 'approve-key': ['id', 'code'], 'revoke-key': ['id'],
  'reset-loxone-key': [], 'reset-login-limit': [], 'promote': ['id']
};
const ID = /^[A-Za-z0-9_-]{1,40}$/, CODE = /^[A-Za-z0-9]{1,16}$/, SAFE = /^[A-Za-z0-9_ .-]+$/;
const USAGE = 'Commandes : ' + Object.entries(COMMANDS).map(([c, a]) => [c, ...a.map(x => '<' + x + '>')].join(' ')).join(' | ') + ' (revoke-all accepte --keys)';

/** Line -> {cmd, args, keys} or {error}. Never throws. */
export function parseAdminLine(line) {
  const text = String(line ?? '').trim();
  if (!text) return {ignored: true};
  if (text.length > MAX_LINE) return {error: 'Ligne trop longue : ignorée.'};
  if (!SAFE.test(text)) return {error: 'Caractères non autorisés.'};
  let [cmd, ...rest] = text.split(/\s+/);
  if (!Object.hasOwn(COMMANDS, cmd)) return {error: 'Commande inconnue. ' + USAGE};
  let keys = false;
  if (cmd === 'revoke-all') { keys = rest.includes('--keys'); rest = rest.filter(x => x !== '--keys'); }
  const spec = COMMANDS[cmd];
  if (rest.length !== spec.length) return {error: 'Usage : ' + [cmd, ...spec.map(x => '<' + x + '>')].join(' ')};
  if (spec[0] === 'id' && !ID.test(rest[0])) return {error: 'Identifiant invalide.'};
  if (spec[1] === 'code' && !CODE.test(rest[1])) return {error: 'Code invalide.'};
  return {cmd, args: rest, keys};
}

const clean = s => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');   // a label never forges a log line
const roleText = (a, on) => !on ? '' : a ? `  rôle ${a.role}${a.installer ? ' (installateur)' : ''}` : '  rôle member (ancienne clé)';
const age = (now, ms) => { const m = Math.max(0, Math.round((now - ms) / 60000)); return m < 60 ? m + ' min' : Math.round(m / 60) + ' h'; };

/**
 * Runs a parsed command. ctx: {sessions, keys, pin, audit, keyFile, resetLoginLimit?, now?}.
 * Returns {ok, lines}. Approval and revoke are checked again from the disk.
 */
export async function runAdmin(p, ctx) {
  const {sessions, keys, pin, audit, now = Date.now, via = 'cli'} = ctx, keyFile = keys.file, lines = [];
  const out = (ok, ...l) => ({ok, lines: [...lines, ...l]});
  if (p.error) return out(false, p.error);
  if (p.ignored) return out(true);
  const [id, code] = p.args;
  switch (p.cmd) {
    case 'list': {
      const rows = sessions.list();
      if (!rows.length) return out(true, 'Aucune session.');
      return out(true, ...rows.map(s => `${s.id}  ${clean(s.label)}  créée ${new Date(s.createdAt).toISOString()}  vue ${new Date(s.lastSeenAt).toISOString()}  expire ${new Date(s.expiresAt).toISOString()}` + roleText(ctx.accounts?.device(s.id), !!ctx.accounts)));
    }
    case 'revoke': {
      const done = await sessions.revoke(id);
      if (done) { keys.removeSession(id); ctx.accounts?.removeDevice(id); }
      return out(done, done ? 'Session révoquée : ' + id : 'Session inconnue : ' + id);
    }
    case 'revoke-all': {
      const n = await sessions.revokeAll();
      if (p.keys) keys.prune(new Set(), {all: true}); else keys.prune(new Set());   // without --keys, approved keys stay (inert without their session)
      return out(true, n + ' session(s) révoquée(s).' + (p.keys ? ' Clés supprimées.' : ' Clés approuvées conservées (--keys pour les supprimer).'));
    }
    case 'list-keys': {
      const rows = keys.list();
      if (!rows.length) return out(true, 'Aucune clé de téléphone.');
      return out(true, ...rows.map(k => `${k.keyId}  ${k.status === 'active' ? 'active ' : 'attente'}  IP ${clean(k.ip ?? '?')}  ${k.level ?? '?'}  ${age(now(), k.createdAt)}  ${clean(k.label)}  session ${k.sessionId}`));
    }
    case 'pending-keys': {
      // The keys that wait for approval, with their age. No verification code: it is shown on the phone and in the Devices list only.
      const rows = keys.pending();
      if (!rows.length) return out(true, 'Aucune clé en attente.');
      return out(true, ...rows.map(k => `${k.keyId}  attente depuis ${age(now(), k.createdAt)}  expire dans ${age(k.createdAt + PENDING_TTL_MS, now())}  ${clean(k.label)}  session ${k.sessionId}`));
    }
    case 'approve-key': {
      const r = keys.approve(id, code);
      const msg = {unknown: 'Clé inconnue ou expirée : ' + id, 'not-pending': 'Cette clé est déjà active : ' + id, code: 'Code de vérification incorrect. Compare avec le code affiché par le téléphone.',
        'several-pending': 'Plusieurs clés en attente : approuvez depuis l’app Talkaz (Appareils), ou retirez les autres avec revoke-key.'}[r.error];
      if (msg) { audit.append({event: 'key', stage: 'approve', result: 'refused', reason: r.error, keyId: id}); return out(false, msg); }
      if (new DeviceKeyStore({file: keyFile}).list().find(k => k.keyId === id)?.status !== 'active') return out(false, 'Approbation non enregistrée : réessaie.');
      audit.append({event: 'key', stage: 'approve', result: 'ok', reason: via, keyId: id, label: r.key.label, session: r.key.sessionId, ip: r.key.ip});
      return out(true, 'Clé approuvée : ' + id + ' (' + clean(r.key.label) + ')');
    }
    case 'revoke-key': {
      const label = keys.labelOf(id);
      if (!keys.revoke(id)) return out(false, 'Clé inconnue : ' + id);
      if (new DeviceKeyStore({file: keyFile}).list().some(k => k.keyId === id)) return out(false, 'Révocation non enregistrée : réessaie.');
      audit.append({event: 'key', stage: 'revoke', result: 'ok', reason: via, keyId: id, label});
      return out(true, 'Clé révoquée : ' + id);
    }
    case 'promote': {
      // Migration path (1.0.0): a phone already paired, with an approved key, becomes admin. It never creates a session: the id must exist.
      if (!ctx.accounts) return out(false, 'Comptes indisponibles.');
      if (!sessions.list().some(s => s.id === id)) return out(false, 'Session inconnue : ' + id);
      if (keys.sessionStatus(id) !== 'active') return out(false, 'Ce téléphone n’a pas de clé d’empreinte approuvée. Approuve-la d’abord (approve-key), puis promeus.');
      ctx.accounts.promote(id);
      ctx.adminAudit?.append({event: 'promote', stage: 'execute', result: 'ok', reason: via, session: id, role: 'admin'});
      return out(true, 'Appareil promu administrateur : ' + id);
    }
    case 'reset-loxone-key':
      return out(true, pin.reset() ? 'Clé du Miniserver oubliée. La prochaine connexion réussie en mémorisera une nouvelle.' : 'Aucune clé mémorisée.');
    case 'reset-login-limit':
      if (!ctx.resetLoginLimit) return out(false, 'Disponible seulement dans le serveur (canal stdin du module).');
      ctx.resetLoginLimit();
      return out(true, 'Compteur de connexions remis à zéro.');
  }
  return out(false, 'Commande inconnue.');
}

/** Reads lines from a stream (the add-on stdin), runs each, writes "[admin] ..." through log. Returns a stop function. */
export function attachAdminChannel(stream, ctx, log) {
  const rl = createInterface({input: stream, crlfDelay: Infinity, terminal: false});
  let chain = Promise.resolve();
  rl.on('line', line => {
    chain = chain.then(async () => {
      if (line.length > MAX_LINE) return void log('[admin] Ligne trop longue : ignorée.');
      const p = parseAdminLine(line);
      if (p.ignored) return;
      log('[admin] > ' + (p.cmd ? [p.cmd, ...p.args].join(' ').replace(/^(approve-key \S+) \S+$/, '$1 ******') : 'refusée'));
      try { for (const l of (await runAdmin(p, {...ctx, via: 'stdin'})).lines) log('[admin] ' + l); } catch (e) { log('[admin] Erreur : ' + (e?.message ?? e)); }
      try { ctx.onKeysChanged?.(); } catch { /* optional */ }
    });
  });
  return () => rl.close();
}
