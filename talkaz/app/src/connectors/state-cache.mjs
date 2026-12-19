// In-memory state cache with armed waiters (shared by every connector).
export class StateCache {
  constructor() { this.map = new Map(); this.waiters = new Map(); }
  get(ref) { return this.map.get(ref) ?? null; }
  delete(ref) { this.map.delete(ref); }
  set(ref, value, unit, source) {
    this.map.set(ref, {value, unit: unit ?? null, at: Date.now(), source});
    const list = this.waiters.get(ref);
    if (!list) return;
    for (const w of [...list]) if (w.value === value) w.finish(true);
  }
  /**
   * Resolves {confirmed, ms}; immediate when the cache already holds `value` (unless immediate=false,
   * used when the cache may be stale). The returned promise has a cancel() method.
   */
  waitFor(ref, value, timeoutMs, {immediate = true} = {}) {
    const t0 = performance.now();
    if (immediate && this.map.get(ref)?.value === value) return Object.assign(Promise.resolve({confirmed: true, ms: 0}), {cancel() {}});
    let w;
    const promise = new Promise(resolve => {
      w = {value, finish: ok => {
        clearTimeout(timer);
        const list = this.waiters.get(ref); list?.delete(w); if (list && !list.size) this.waiters.delete(ref);
        resolve({confirmed: ok, ms: Math.round((performance.now() - t0) * 10) / 10});
      }};
      const timer = setTimeout(() => w.finish(false), timeoutMs);
      if (!this.waiters.has(ref)) this.waiters.set(ref, new Set());
      this.waiters.get(ref).add(w);
    });
    return Object.assign(promise, {cancel: () => w.finish(false)});
  }
  cancelAll() { for (const list of [...this.waiters.values()]) for (const w of [...list]) w.finish(false); }
}
