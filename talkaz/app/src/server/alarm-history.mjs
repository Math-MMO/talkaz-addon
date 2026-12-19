// Read-only view of the alarm journals for the installer page (1.0.0). The owner cannot read these files over SSH:
// the page is the way to check the attempts. Two files are merged: alarm-events.jsonl (what happened) and alarm-audit.jsonl (refusals).
// Only five fields leave this module: date, action, device, stage, result (+ the reason of a refusal). No session id, key id, trace id,
// address, code or signature. (The journals hold none of the last two, and this whitelist would drop them anyway.)
import {openSync, readSync, fstatSync, closeSync} from 'node:fs';

const TAIL_BYTES = 256 * 1024;   // a journal rotates at 1 MB: the last 256 KB hold far more than 50 lines
export const HISTORY_LIMIT = 50;
const ACTIONS = {disarm: 'Désactivation de l’alarme', arm: 'Activation de l’alarme', key: 'Empreinte du téléphone', audit: 'Journal'};
const STAGES = {request: 'demande', confirm: 'confirmation', execute: 'envoi', register: 'enregistrement', approve: 'approbation', revoke: 'retrait', summary: 'résumé'};
const RESULTS = {ok: 'réussi', accepted: 'accepté', challenge: 'défi envoyé', pending: 'en attente', refused: 'refusé'};
const REASONS = {'bad-signature': 'signature invalide', expired: 'délai dépassé', 'no-key': 'pas d’empreinte', 'key-pending': 'empreinte non approuvée', 'unknown-key': 'empreinte inconnue', replaced: 'remplacée', commissioning: 'mise en service', admin: 'par un administrateur', ignored: 'refus non détaillés'};

function tail(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size, start = Math.max(0, size - TAIL_BYTES), len = size - start, buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();   // the first line may be cut
    return lines;
  } catch { return []; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}
const text = v => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 60) : '';

/**
 * @param {object} o {files: string[], sessions: {list(): {id, label}[]}, limit}
 * @returns {{ts: string, action: string, stage: string, device: string, result: string, reason: string}[]} newest first
 */
export function readAlarmHistory({files, sessions, limit = HISTORY_LIMIT}) {
  const names = new Map(); try { for (const s of sessions.list()) names.set(s.id, s.label); } catch { /* none */ }
  const rows = [];
  for (const f of files) for (const line of tail(f)) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || typeof r.ts !== 'string' || !Number.isFinite(Date.parse(r.ts))) continue;
    const device = text(r.label) || names.get(r.session) || (r.session ? 'Téléphone retiré' : '');
    rows.push({ts: r.ts, action: ACTIONS[r.event] ?? text(r.event), stage: STAGES[r.stage] ?? text(r.stage), device: text(device),
      result: RESULTS[r.result] ?? text(r.result), reason: REASONS[r.reason] ?? (r.result === 'refused' ? text(r.reason) : '')});
  }
  rows.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return rows.slice(0, limit);
}
