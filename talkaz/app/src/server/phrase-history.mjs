// The last phrases spoken to the house, for the administrator's page. Memory only: a phrase is private data, nothing goes to the disk.
export const PHRASE_MAX = 20;
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

export function createPhraseHistory(max = PHRASE_MAX) {
  const ring = [];
  return {
    /** One push in memory, nothing else (this runs on the answer path). `device` is {name, ref} or null. */
    push({at, text, device, refs, operation, value, by, phone}) {
      ring.push({at, text: clean(text, 300), device: device ? {name: clean(device.name, 80), ref: clean(device.ref, 80)} : null,
        refs: Array.isArray(refs) ? refs.slice(0, 30).map(r => clean(r, 80)) : null,   // a group phrase: every device it reached
        operation: operation ? clean(operation, 30) : null, value: value === undefined || value === null ? null : clean(value, 30), by, phone: clean(phone, 60)});
      if (ring.length > max) ring.shift();
    },
    /** Newest first. */
    list: () => ring.slice().reverse(),
    size: () => ring.length
  };
}
