// Identity of the house: a random 128-bit id made at the first start and kept in the data folder (lot B1).
// It is public: it goes in the QR and in the /api/home answer so a phone can tell two houses apart. It opens nothing.
import {randomBytes} from 'node:crypto';
import {readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, copyFileSync} from 'node:fs';
import {dirname} from 'node:path';

const HOME_ID = /^[0-9a-f]{32}$/;

/** Reads the id, or makes it on first use (file missing only). A file that exists but cannot be read stops the start (EACCES, EIO...).
 *  A file with damaged content is copied to `<file>.corrupt-<date>` before a new identity is written: phones must then be invited again. */
export function loadHomeId(file) {
  let raw = null;
  try { raw = readFileSync(file, 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') throw Object.assign(Error('Identité de la maison illisible : démarrage refusé pour ne pas l’écraser'), {code: 'state-unreadable'}); }
  if (raw !== null) {
    let id; try { id = JSON.parse(raw)?.homeId; } catch { /* damaged */ }
    if (HOME_ID.test(id)) return id;
    try { copyFileSync(file, file + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-')); }
    catch { throw Object.assign(Error('Identité de la maison endommagée et copie impossible : démarrage refusé'), {code: 'state-unreadable'}); }
  }
  const homeId = randomBytes(16).toString('hex');
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify({version: 1, homeId, createdAt: new Date().toISOString()}), {mode: 0o600});
  chmodSync(tmp, 0o600); renameSync(tmp, file);
  return homeId;
}

/** House name from the options: control characters out, 40 characters at most, a default when empty. */
export const cleanHomeName = s => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Ma maison';
