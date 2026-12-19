// Scripts and buttons that the administrator allowed to the voice (lot C, review point HIGH 1).
// A script or a button of Home Assistant can do anything (open a lock, stop an alarm). Exposed to Assist, it is read-only for Talkaz
// until the administrator allows it on the installer page. The choice lives in the data folder and survives a restart.
import {readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync, copyFileSync} from 'node:fs';
import {dirname} from 'node:path';

const MAX = 200, ENTITY = /^(?:script|button)\.[a-z0-9_]{1,80}$/;
export const isVoiceEntity = x => typeof x === 'string' && ENTITY.test(x);

/** @returns {{list: () => Set<string>, set: (entity: string, allow: boolean) => boolean}} set() is false when the change could not be saved. */
export function createVoiceAllow({file, log = () => {}}) {
  let allowed = new Set();
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    allowed = new Set((Array.isArray(j?.allowed) ? j.allowed : []).filter(isVoiceEntity).slice(0, MAX));
  } catch (e) {
    if (e.code !== 'ENOENT') {   // damaged: keep a copy, start empty (nothing is allowed: the safe side)
      try { copyFileSync(file, file + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-')); } catch { /* nothing to keep */ }
      log('Scripts et boutons autorisés : fichier illisible, liste vide.');
    }
  }
  return {
    list: () => new Set(allowed),
    set(entity, allow) {
      if (!isVoiceEntity(entity)) return false;
      const next = new Set(allowed); allow ? next.add(entity) : next.delete(entity);
      if (next.size > MAX) return false;
      try {
        mkdirSync(dirname(file), {recursive: true, mode: 0o700});
        const tmp = file + '.' + process.pid + '.tmp';
        writeFileSync(tmp, JSON.stringify({version: 1, allowed: [...next].sort()}), {mode: 0o600});
        chmodSync(tmp, 0o600); renameSync(tmp, file);
      } catch { log('Scripts et boutons autorisés : écriture impossible.'); return false; }
      allowed = next; return true;
    }
  };
}
