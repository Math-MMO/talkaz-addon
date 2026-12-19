// Talkaz in the Home Assistant sidebar (1.2.4). config.yaml has no key for it: the Supervisor stores ingress_panel per installation,
// false by default (supervisor/apps/validate.py, SCHEMA_APP_USER). The module turns it on once, at the first start of a new installation.
// run.sh writes the mark before any other file: "pending" for a new /data, "done" for a house that already started (the owner may
// have removed the panel on purpose). This code runs once per mark, never again: a panel the owner removes stays removed.
// POST /addons/self/options with only ingress_panel: no restart, the options stay as they are (supervisor/api/apps.py, options()).
// /addons/self/* needs no hassio_role (supervisor/api/middleware/security.py, api_bypass). Nothing here runs on the path of a command.
import {readFile, writeFile} from 'node:fs/promises';

const pause = ms => new Promise(r => setTimeout(r, ms));

/**
 * @param {object} o {supervisor: {url, token}|null, markFile: string|null, fetchImpl, log, tries, waitMs, timeoutMs, sleep}
 * @returns {Promise<string>} off | done-before | shown | already | no-ingress | failed
 */
export async function showPanelOnce({supervisor = null, markFile = null, fetchImpl = fetch, log = () => {}, tries = 6, waitMs = 10000, timeoutMs = 5000, sleep = pause} = {}) {
  if (!supervisor?.token || !markFile) return 'off';
  const mark = await readFile(markFile, 'utf8').then(t => t.trim(), () => '');
  if (mark !== 'pending') return 'done-before';
  const base = supervisor.url.replace(/\/$/, ''), auth = {Authorization: 'Bearer ' + supervisor.token};
  let result = 'failed';
  for (let i = 0; i < tries && result === 'failed'; i++) {
    if (i) await sleep(waitMs);
    try {
      const r = await fetchImpl(base + '/addons/self/info', {headers: auth, signal: AbortSignal.timeout(timeoutMs)});
      if (!r.ok) continue;
      const panel = (await r.json())?.data?.ingress_panel;
      if (panel === true) { result = 'already'; break; }
      if (panel !== false) { result = 'no-ingress'; break; }
      const p = await fetchImpl(base + '/addons/self/options', {method: 'POST', headers: {...auth, 'Content-Type': 'application/json'},
        body: JSON.stringify({ingress_panel: true}), signal: AbortSignal.timeout(timeoutMs)});
      if (p.ok) result = 'shown';
    } catch { /* Supervisor not ready: next try */ }
  }
  // One try per installation, whatever the result: the owner keeps the last word (Settings > Apps > Talkaz > Show in sidebar).
  await writeFile(markFile, 'done\n', {mode: 0o600});
  log(result === 'shown' ? 'Talkaz ajouté à la barre latérale de Home Assistant.'
    : result === 'failed' ? 'Talkaz n\'a pas pu s\'ajouter à la barre latérale. Activez « Afficher dans la barre latérale » dans la page du module.'
      : 'Barre latérale : ' + result + '.');
  return result;
}
