// Pinning of the Miniserver public key (ADR 0008). The key arrives over plain HTTP before the encrypted channel exists:
// anyone on the network could answer in place of the Miniserver. The first successful connection stores the SHA-256 of the
// RSA key (SPKI); any other key is refused afterwards, by the monitor and by the alarm control. `fixed` (option
// LOXONE_PUBLIC_KEY_SHA256) sets the value by hand and wins over the stored one.
import {readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync, unlinkSync} from 'node:fs';
import {dirname} from 'node:path';

const HEX = /^[0-9a-f]{64}$/;
export const normalizeFingerprint = v => String(v ?? '').replace(/[:\s]/g, '').toLowerCase();

export function createKeyPin({file, fixed = ''}) {
  const fix = normalizeFingerprint(fixed);
  if (fix && !HEX.test(fix)) throw Error('LOXONE_PUBLIC_KEY_SHA256 invalide (64 caractères hexadécimaux)');
  const stored = () => { try { const v = normalizeFingerprint(JSON.parse(readFileSync(file, 'utf8')).sha256); return HEX.test(v) ? v : null; } catch { return null; } };
  return {
    /** The fingerprint a key must have, or null while nothing is pinned. */
    expected: () => fix || stored(),
    /** First successful connection: remembers the fingerprint (never replaces an existing one). */
    remember(fingerprint) {
      if (fix || stored() || !HEX.test(fingerprint)) return;
      mkdirSync(dirname(file), {recursive: true, mode: 0o700});
      const tmp = file + '.' + process.pid + '.tmp';
      writeFileSync(tmp, JSON.stringify({sha256: fingerprint, at: new Date().toISOString()}), {mode: 0o600}); chmodSync(tmp, 0o600); renameSync(tmp, file);
    },
    /** Owner decision (CLI): forget the stored key. */
    reset() { try { unlinkSync(file); return true; } catch { return false; } }
  };
}
