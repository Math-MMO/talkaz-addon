// Application Android servie aux téléphones (lot D1) : l'APK release signé TOLTEK est embarqué dans l'image du module.
// deploy.sh a vérifié le certificat de signature (apksigner) et écrit talkaz-apk.json. Ici, au démarrage et en tâche de fond :
// on recalcule le SHA-256 de l'APK et on le compare au JSON. Si quelque chose ne va pas, info() renvoie null et les routes répondent 404.
import {createReadStream} from 'node:fs';
import {stat, readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

const HEX64 = /^[0-9a-f]{64}$/;

/** Lit et contrôle talkaz-apk.json. Renvoie null si un champ manque ou n'a pas la bonne forme. */
export function parseApkMeta(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  const code = j?.versionCode, size = j?.size, name = j?.versionName;
  if (!Number.isSafeInteger(code) || code <= 0 || !Number.isSafeInteger(size) || size <= 0) return null;
  if (typeof name !== 'string' || !name || name.length > 40) return null;
  const sha = String(j.sha256 ?? '').toLowerCase(), cert = String(j.certSha256 ?? '').replace(/:/g, '').toLowerCase();
  if (!HEX64.test(sha) || !HEX64.test(cert)) return null;
  return {versionCode: code, versionName: name, sha256: sha, size, certSha256: cert};
}

/**
 * @param {object} o {file, metaFile, expectedCert (empreinte attendue du certificat, facultative), log}
 * Tant que la vérification n'est pas finie, ou si elle échoue, `info()` renvoie null. Aucun calcul dans le chemin d'une requête.
 */
export function createApkStore({file, metaFile, expectedCert = '', log = () => {}}) {
  let state = null;
  const ready = (async () => {
    if (!file || !metaFile) return;
    try {
      const meta = parseApkMeta(await readFile(metaFile, 'utf8'));
      if (!meta) { log('Application : talkaz-apk.json invalide, routes /api/app désactivées.'); return; }
      if (expectedCert && meta.certSha256 !== expectedCert) { log('Application : certificat du JSON différent de apk_cert_sha256, routes /api/app désactivées.'); return; }
      const size = (await stat(file)).size, hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (size !== meta.size || hash.digest('hex') !== meta.sha256) { log('Application : APK différent de talkaz-apk.json (taille ou SHA-256), routes /api/app désactivées.'); return; }
      state = meta;
    } catch (e) {
      if (e.code !== 'ENOENT') log('Application : lecture impossible (' + (e.code ?? e.name) + '), routes /api/app désactivées.');
    }
  })();
  return {ready, info: () => state ? {...state, file} : null};
}
