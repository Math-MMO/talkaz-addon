// Optional LLM fallback. It only proposes an intent; the user confirms on screen.
// It never sees the HA token, only names and aliases of readable devices.
// The catalog is compact (one numbered line per device) to fit free-tier token limits.
import {validateIntent} from '../core/intent.mjs';
import {normalize} from '../core/text.mjs';

const OPS = new Set(['on', 'off', 'activate', 'state']);

export function buildCatalog(devices) {
  // The alarm is never offered to the model (ADR 0008): it cannot propose it, whatever the phrase.
  const list = devices.filter(d => d.type !== 'alarm' && (d.permissions.read || d.permissions.control));
  const lines = list.map((d, i) => {
    const seen = new Set([normalize(d.name)]);
    const extra = (d.aliases || []).filter(a => { const k = normalize(a); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 3);
    return [i + 1, d.name, d.type, ...extra].map(v => String(v).replace(/[|\r\n]+/g, ' ')).join('|');
  });
  return {list, text: lines.join('\n')};
}

// Model output: a JSON object {"operation":"…","n":<line number>} or null, possibly wrapped in text.
export function parseAnswer(content, list, devices) {
  // Try each {…} in turn: the model may write other braces before the answer.
  for (const m of String(content ?? '').matchAll(/\{[^{}]*\}/g)) {
    let o; try { o = JSON.parse(m[0]); } catch { continue; }
    if (!OPS.has(o?.operation) || !(typeof o.n === 'number' || (typeof o.n === 'string' && /^\d+$/.test(o.n)))) continue;
    const n = Number(o.n);
    if (!Number.isInteger(n) || n < 1 || n > list.length) return null;
    return validateIntent({operation: o.operation, id: list[n - 1].id}, devices);
  }
  return null;
}

const SYSTEM_HEAD = 'Tu traduis une demande domotique en français en UNE intention JSON {"operation":"on"|"off"|"activate"|"state","n":<numéro de ligne>}. '
  + 'on = allumer ou ouvrir (cover), off = éteindre ou fermer, activate = scene seulement, state = lire un état ou une mesure. Une plainte (« il fait sombre », « on n\'y voit rien », « c\'est trop fort ») demande l\'action qui la corrige. '
  + 'Si la demande est ambiguë, conditionnelle, négative, future, multiple, vise tout ou un appareil absent : réponds null. Rien d\'autre que le JSON ou null.\n'
  + 'Catalogue (n|nom|type|alias) :\n';

/**
 * `devices` is a list, or a function returning the current list (the active list changes with the automatic synchronisation).
 * The catalogue is rebuilt only when the list object changes; each request keeps the snapshot it was built from, so the line numbers
 * the model answers with always match the list used to read them.
 */
export function createSuggester(ai, devices, fetchImpl = fetch) {
  if (!ai) return async () => null;
  const current = typeof devices === 'function' ? devices : () => devices;
  let built = null;
  const snapshot = () => {
    const devs = current();
    if (built?.devs !== devs) { const {list, text} = buildCatalog(devs); built = {devs, list, system: SYSTEM_HEAD + text}; }
    return built;
  };
  snapshot();   // build once at creation: the first request pays nothing
  return async text => {
    const {devs, list, system} = snapshot();
    const body = {model: ai.model, max_completion_tokens: 400, messages: [{role: 'system', content: system}, {role: 'user', content: text}]};
    if (ai.reasoningEffort) body.reasoning_effort = ai.reasoningEffort;
    const r = await fetchImpl(ai.baseUrl + '/chat/completions', {
      method: 'POST', headers: {Authorization: 'Bearer ' + ai.key, 'Content-Type': 'application/json'},
      body: JSON.stringify(body), signal: AbortSignal.timeout(5500), redirect: 'error'
    });
    if (!r.ok) throw Error(r.status === 429 ? 'IA : limite atteinte' : 'IA indisponible');
    const j = await r.json();
    return parseAnswer(j.choices?.[0]?.message?.content, list, devs);
  };
}
