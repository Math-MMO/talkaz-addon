// Percentiles, JSONL trace store, segment aggregation, CSV export.
import {mkdir, appendFile, readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';

export const SOURCES = ['voice', 'text', 'chip', 'bench', 'server', 'loxone', 'late'];
export const ROUTES = ['local', 'confirmed', 'ai-proposal', 'unrecognized', 'ambiguous', 'ha', 'no-target'];   // every route the server can answer with (app.mjs respond)
export const MARKS = ['tap', 'micStart', 'audioStart', 'speechStart', 'firstInterim', 'lastInterim', 'speechEnd', 'audioEnd', 'final', 'reqSent', 'resRecv', 'ttsStart', 'ttsEnd', 'lateResult', 'lateTtsStart'];
export const TIMINGS = ['parseMs', 'ackMs', 'confirmMs', 'serverMs', 'loxMs'];
export const SEGMENTS = ['micActivation', 'finalization', 'speechEndToFinal', 'apiRoundTrip', 'network', 'ack', 'confirm', 'server', 'lox', 'finalToFirstAudio', 'tapToFirstAudio'];

const r1 = x => Math.round(x * 10) / 10;

/** Nearest-rank percentiles. p99 is null below 100 samples (not meaningful). */
export function percentiles(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  const q = p => v.length ? r1(v[Math.max(0, Math.ceil(p * v.length) - 1)]) : null;
  return {count: v.length, p50: q(.5), p95: q(.95), p99: v.length >= 100 ? q(.99) : null};
}

const diff = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? r1(a - b) : null;
const num = x => Number.isFinite(x) ? x : null;

/** Per-row segments. ack/confirm/server overlap: they are never summed. */
export function computeSegments(row) {
  const apiRoundTrip = diff(row.resRecv, row.reqSent);
  return {
    micActivation: diff(row.micStart, row.tap),
    finalization: diff(row.final, row.lastInterim),
    speechEndToFinal: diff(row.final, row.speechEnd),
    apiRoundTrip,
    network: apiRoundTrip !== null && Number.isFinite(row.serverMs) ? r1(apiRoundTrip - row.serverMs) : null,
    ack: num(row.ackMs), confirm: num(row.confirmMs), server: num(row.serverMs), lox: num(row.loxMs),
    finalToFirstAudio: diff(row.ttsStart, row.final),
    tapToFirstAudio: diff(row.ttsStart, row.tap)
  };
}

// Server rows are authoritative for ack/confirm/server; client rows carry the same numbers
// only to compute `network`, so they must not be counted twice.
// `lox` comes only from the dedicated `loxone` rows (the server row may repeat loxMs: never count it twice).
const SERVER_SEGMENTS = new Set(['ack', 'confirm', 'server']);
export function aggregate(rows) {
  const buckets = Object.fromEntries(SEGMENTS.map(s => [s, []]));
  for (const row of rows) {
    const seg = computeSegments(row), isServer = row.source === 'server' || row.source === 'late';
    for (const s of SEGMENTS) {
      if (seg[s] === null) continue;
      if (s === 'lox' ? row.source === 'loxone' : SERVER_SEGMENTS.has(s) === isServer) buckets[s].push(seg[s]);
    }
  }
  return Object.fromEntries(SEGMENTS.map(s => [s, percentiles(buckets[s])]));
}

export const CSV_COLUMNS = ['ts', 'traceId', 'source', 'utterance', 'route', 'confirmed', 'pending', 'warm', 'net', 'ua', 'appVersion', 'transport', 'device', 'loxStatus', 'loxState', 'loxOverlap', 'haConfirmMs', ...MARKS, ...TIMINGS, ...SEGMENTS];

function cell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Neutralise spreadsheet formulas in text fields.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function toCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of rows) {
    const seg = computeSegments(row), all = {...row, ...seg};
    lines.push(CSV_COLUMNS.map(c => cell(all[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

// ---- Validation of a client trace (POST /api/metrics) ----
const bad = () => { const e = Error('Trace invalide'); e.status = 400; throw e; };
const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
const str = (v, max = 300) => typeof v === 'string' && v.length <= max ? v : bad();
const fin = v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e12 ? v : bad();
const onlyKeys = (o, keys) => { for (const k of Object.keys(o)) if (!keys.includes(k)) bad(); };

export function sanitizeClientTrace(body) {
  if (!isObj(body)) bad();
  onlyKeys(body, ['traceId', 'source', 'utterance', 'route', 'confirmed', 'pending', 'warm', 'net', 'ua', 'appVersion', 'marks', 'server', 'timings']);
  const row = {};
  if (body.traceId !== undefined) { if (!/^[A-Za-z0-9_-]{1,64}$/.test(body.traceId)) bad(); row.traceId = body.traceId; }
  if (body.source !== undefined) { if (!SOURCES.includes(body.source) || ['server', 'loxone', 'late'].includes(body.source)) bad(); row.source = body.source; } else row.source = 'text';
  if (body.utterance !== undefined) row.utterance = str(body.utterance);
  if (body.route !== undefined && body.route !== null) { if (!ROUTES.includes(body.route)) bad(); row.route = body.route; }
  if (body.confirmed !== undefined && body.confirmed !== null) { if (typeof body.confirmed !== 'boolean') bad(); row.confirmed = body.confirmed; }
  if (body.pending !== undefined) { if (typeof body.pending !== 'boolean') bad(); row.pending = body.pending; }
  if (body.warm !== undefined) { if (typeof body.warm !== 'boolean') bad(); row.warm = body.warm; }
  if (body.net !== undefined) row.net = str(body.net, 40);
  if (body.ua !== undefined) row.ua = str(body.ua, 300);
  if (body.appVersion !== undefined) { if (typeof body.appVersion !== 'string' || !/^[0-9A-Za-z.+-]{1,32}$/.test(body.appVersion)) bad(); row.appVersion = body.appVersion; }
  if (body.marks !== undefined) {
    if (!isObj(body.marks)) bad();
    onlyKeys(body.marks, MARKS);
    for (const [k, v] of Object.entries(body.marks)) if (v !== null) row[k] = fin(v);
  }
  // Server timings are accepted flat (`server:{parseMs,...}`) or nested (`server:{timings:{...}}`, `timings:{...}`).
  const timingSources = [body.timings, body.server?.timings, body.server && isObj(body.server) ? body.server : undefined];
  if (body.server !== undefined) { if (!isObj(body.server)) bad(); onlyKeys(body.server, [...TIMINGS, 'timings', 'transport']); if (body.server.transport !== undefined) row.transport = str(body.server.transport, 20); }
  for (const t of timingSources) {
    if (t === undefined) continue;
    if (!isObj(t)) bad();
    if (t !== body.server) onlyKeys(t, TIMINGS);
    for (const k of TIMINGS) if (t[k] !== undefined && t[k] !== null) row[k] = fin(t[k]);
  }
  return row;
}

// ---- JSONL store: one file per UTC day, appended asynchronously ----
export function createTraceStore({dir, log = () => {}}) {
  const pending = new Set();
  let ready = null;
  const append = row => {
    const ts = row.ts ?? new Date().toISOString();
    const line = JSON.stringify({ts, ...row, ts}) + '\n';
    const p = (async () => {
      ready ??= mkdir(dir, {recursive: true, mode: 0o700});
      await ready;
      await appendFile(join(dir, ts.slice(0, 10) + '.jsonl'), line, {mode: 0o600});
    })().catch(() => { ready = null; log('Écriture de trace impossible'); }).finally(() => pending.delete(p));
    pending.add(p);
    return p;
  };
  async function readRows(since) {
    let names = [];
    try { names = (await readdir(dir)).filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort(); } catch { return []; }
    const rows = [];
    for (const n of names) {
      if (since && n.slice(0, 10) < since) continue;
      for (const line of (await readFile(join(dir, n), 'utf8')).split('\n')) {
        if (!line) continue;
        try { rows.push(JSON.parse(line)); } catch { /* skip a torn line */ }
      }
    }
    return rows;
  }
  return {append, readRows, flush: () => Promise.all([...pending])};
}
