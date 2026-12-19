// Modèle vocal Vosk servi aux téléphones (zip embarqué dans l'image) et plage d'octets pour reprendre un téléchargement.
import {createReadStream} from 'node:fs';
import {pipeline} from 'node:stream';
import {stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';

export const MODEL_NAME = 'vosk-model-small-fr-0.22';
// Somme mesurée le 2026-12-19 (le site du modèle n'en publie pas). Même valeur que android/app/get-model.sh et ha-addon/deploy.sh.
export const MODEL_ZIP_SHA256 = 'cabf6180e177eb9b3a9a9d43a437bd5e549f3a7d09525e5d69a3fed787be12ad';

/**
 * Vérifie le zip une fois, en tâche de fond. Tant que la vérification n'est pas finie, ou si elle échoue, `info()` renvoie null.
 * Aucun calcul dans le chemin d'une requête.
 */
export function createModelStore({file, expectedSha = MODEL_ZIP_SHA256, log = () => {}}) {
  let state = null;   // {size, sha}
  const ready = (async () => {
    if (!file) return;
    try {
      const size = (await stat(file)).size, hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      const sha = hash.digest('hex');
      if (sha !== expectedSha) { log('Modèle vocal : somme SHA-256 différente de celle attendue, routes /api/model désactivées.'); return; }
      state = {size, sha};
    } catch (e) {
      if (e.code !== 'ENOENT') log('Modèle vocal : lecture impossible (' + (e.code ?? e.name) + '), routes /api/model désactivées.');
    }
  })();
  return {ready, info: () => state ? {name: MODEL_NAME, zipSha256: state.sha, zipSize: state.size, file} : null};
}

/** En-tête Range (une seule plage) -> {start, end} inclusifs, 'none' si absent, 'invalid' si non satisfaisable. */
export function parseRange(header, size) {
  if (header === undefined) return 'none';
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start, end;
  if (m[1] === '') {   // suffixe : les N derniers octets
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start >= size || start > end ? 'invalid' : {start, end};
}

/**
 * Streams one verified file: ETag, Accept-Ranges, Range (206), If-Range, 416. Never held in memory.
 * Shared by the voice model zip and the APK. `allow(start)` is the caller's rate limit: false -> 429 (full downloads start at byte 0).
 * @param {object} o {file, size, sha, type, allow?, headers?}
 */
export function serveFile(req, res, {file, size, sha, type, allow = () => true, headers = {}}) {
  const etag = '"' + sha + '"';
  const base = {'Content-Type': type, 'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff', ...headers};
  // If-Range with another validator: the file changed, send it whole.
  const range = req.headers['if-range'] !== undefined && req.headers['if-range'] !== etag ? 'none' : parseRange(req.headers.range, size);
  if (range === 'invalid') { res.writeHead(416, {...base, 'Content-Range': 'bytes */' + size, 'Content-Length': 0}); return res.end(); }
  const start = range === 'none' ? 0 : range.start, end = range === 'none' ? size - 1 : range.end;
  if (!allow(start)) {
    const body = JSON.stringify({error: 'Trop de téléchargements. Réessaie dans une heure.'});
    res.writeHead(429, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '3600', 'Content-Length': Buffer.byteLength(body)});
    return res.end(body);
  }
  res.writeHead(range === 'none' ? 200 : 206, {...base, 'Content-Length': end - start + 1, ...(range === 'none' ? {} : {'Content-Range': 'bytes ' + start + '-' + end + '/' + size})});
  pipeline(createReadStream(file, {start, end}), res, () => {});   // closes the file if the client disconnects
}
