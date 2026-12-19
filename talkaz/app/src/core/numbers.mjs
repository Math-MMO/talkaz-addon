// Spoken French numbers, 0 to 100 ("vingt et un", "soixante dix", "quatre vingt dix sept", "cent"), and digits.
// The recogniser (Vosk) writes numbers in words. Input is already normalised (no accent, lower case). Returns an integer, or null.
const UNITS = {zero: 0, un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10, onze: 11, douze: 12, treize: 13, quatorze: 14, quinze: 15, seize: 16};
const TENS = {vingt: 20, vingts: 20, trente: 30, quarante: 40, cinquante: 50, soixante: 60};

/** @param {string} text normalised words, or digits @returns {number|null} */
export function frenchNumber(text) {
  const t = String(text ?? '').trim();
  if (/^\d{1,3}$/.test(t)) return Number(t);
  const w = t.split(' ').filter(Boolean);
  if (!w.length || w.length > 6) return null;
  if (w.length === 1 && w[0] === 'cent') return 100;
  let base = 0, i = 0;
  if (w[0] === 'quatre' && (w[1] === 'vingt' || w[1] === 'vingts')) { base = 80; i = 2; }
  else if (w[0] in TENS) { base = TENS[w[0]]; i = 1; }
  if (i > 0) {
    if (i === w.length) return base;
    const rest = w.slice(i);
    if (rest[0] === 'et') rest.shift();
    if (!rest.length || rest.length > 2) return null;
    if (rest.length === 2) {   // "dix sept", "dix huit", "dix neuf" after soixante or quatre-vingt: 77, 78, 79, 97, 98, 99
      return rest[0] === 'dix' && ['sept', 'huit', 'neuf'].includes(rest[1]) && (base === 60 || base === 80) ? base + 10 + UNITS[rest[1]] : null;
    }
    const add = UNITS[rest[0]];
    if (add === undefined || add === 0) return null;
    if ((base < 60 && add > 9) || add > 16) return null;   // vingt et onze: no
    if (base < 60 && add > 9) return null;
    return base + add;
  }
  if (w.length === 1) return w[0] in UNITS ? UNITS[w[0]] : null;
  if (w.length === 2 && w[0] === 'dix' && ['sept', 'huit', 'neuf'].includes(w[1])) return 10 + UNITS[w[1]];
  return null;
}
