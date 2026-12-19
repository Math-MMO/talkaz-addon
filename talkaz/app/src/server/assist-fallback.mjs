// Safety net (lot C3): a final phrase that Talkaz did not understand goes to the local Assist agent of Home Assistant, once, with a short delay.
// Order of the answers: Talkaz (local, no network), then this, then the AI (if a key exists).
//
// Guards, all checked here and not by the caller:
//  - the option `ha_assist_fallback` is on;
//  - never a phrase with a sensitive word (same list as the phone, SENSITIVE_WORDS of core/devices.mjs);
//  - never while an entity of a sensitive family is exposed to Assist (lock, alarm panel, valve, water heater, camera, siren, garage/door/gate cover):
//    Home Assistant could command it without the Talkaz confirmation. The fallback is also off while the exposure is unknown;
//  - 1.5 s at most, then "not understood" and the next step runs;
//  - what Home Assistant did (the entities touched) is written to the administration journal. Never the phrase.
import {isSensitiveText} from '../core/devices.mjs';

export const ASSIST_TIMEOUT_MS = 1500;
export const ASSIST_AGENT = 'conversation.home_assistant';

/**
 * @param {object} o {enabled, connector (needs converse()), info: () => ({exposure, sensitive}) | null, journal(row), timeoutMs, language, agentId, log}
 */
export function createAssistFallback({enabled, connector, info, journal = () => {}, timeoutMs = ASSIST_TIMEOUT_MS, language = 'fr', agentId = ASSIST_AGENT, log = () => {}}) {
  /** {enabled, active, reason: null|'disabled'|'unavailable'|'exposure-unknown'|'sensitive-exposed', sensitive: [{entity, name, family}]} */
  function state() {
    if (!enabled) return {enabled: false, active: false, reason: 'disabled', sensitive: []};
    const i = typeof connector.converse === 'function' ? info?.() : null;
    if (!i) return {enabled: true, active: false, reason: 'unavailable', sensitive: []};
    if (i.exposure !== 'known') return {enabled: true, active: false, reason: 'exposure-unknown', sensitive: []};
    if (i.sensitive.length) return {enabled: true, active: false, reason: 'sensitive-exposed', sensitive: i.sensitive};
    return {enabled: true, active: true, reason: null, sensitive: []};
  }

  /**
   * @returns {Promise<{text, confirmed, targets: string[]}|null>} null = Home Assistant did not handle it (or the guards say no): the caller goes on.
   */
  async function ask(text, who = {}) {
    if (typeof text !== 'string' || !text.trim() || isSensitiveText(text) || !state().active) return null;
    let timer;
    try {
      const r = await Promise.race([connector.converse(text, {language, agentId, timeoutMs}), new Promise((_, no) => { timer = setTimeout(no, timeoutMs, Object.assign(Error('délai'), {code: 'timeout'})); })]);
      if (r.type !== 'action_done' && r.type !== 'query_answer') return null;   // "I did not understand" from HA: the next step
      const speech = r.speech || (r.type === 'action_done' ? 'C’est fait.' : '');
      if (!speech) return null;   // an answer with nothing to say is not an answer
      journal({event: 'assist', stage: 'execute', result: 'ok', reason: r.type, target: r.targets.map(t => t.id).join(','), ...who});
      const names = r.targets.map(t => t.name).filter(Boolean);
      return {text: speech, confirmed: r.type === 'action_done' && r.targets.length > 0 ? true : null, targets: names};
    } catch (e) {
      if (e?.code === 'timeout') journal({event: 'assist', stage: 'execute', result: 'failed', reason: 'timeout', ...who});
      else log('Assist : appel impossible (' + (e?.code ?? e?.name ?? 'erreur') + ')');
      return null;
    } finally { clearTimeout(timer); }
  }
  return {state, ask};
}
