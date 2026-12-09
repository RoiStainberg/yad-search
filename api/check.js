// POST /api/check – the automatic alerts cycle. GitHub runs it on a schedule (see .github/workflows/check.yml):
//   /api/check?start=1  → starts a "newest listings" scan for every active saved search
//   /api/check          → (a few minutes later) picks up finished scans and moves each one forward
// Every call does whatever is ready, so a slow scan is simply handled on the next call.
//
// Flow per saved search:  scan newest (titles+prices, cheap)
//   → skip listings we've already seen (ids kept in Redis)
//   → Claude picks up to 3 promising titles
//   → open just those listings (full description, costs a bit more)
//   → Claude ranks them → Telegram alert for good matches
import { readBody, redis, redis1, apify, startRun, actorInput, searchUrl, listing, notifyAll, WATCH_ITEMS } from './_lib.js';
import { allWatches } from './watches.js';
import { triage, rank } from './_rank.js';

const SEEN_TTL = 60 * 24 * 3600;     // remember listings for 60 days
const MAX_AGE = 45 * 60 * 1000;      // give up on a scan after 45 minutes

const TIER = { exact: '✅ מתאים בדיוק', partial: '🟡 קרוב', unknown: '❔ חסר פרט חשוב – שווה לשאול' };

function authorized(req) {
  const cron = process.env.CRON_SECRET;
  if (cron && req.headers['x-cron-secret'] === cron) return true;
  const pass = process.env.SITE_PASSWORD;
  return !!pass && req.headers['x-site-password'] === pass; // "check now" button on the site
}

async function runState(runId) {
  try { return (await apify(`actor-runs/${runId}`)).data.status; } catch { return 'FAILED'; }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!authorized(req)) return res.status(401).json({ error: 'not allowed' });
  const log = [];
  try {
    const state = JSON.parse((await redis1(['GET', 'pending'])) || '{"search":[],"detail":[]}');
    const watches = new Map((await allWatches()).map(w => [w.id, w]));
    const keep = { search: [], detail: [] };

    // 1) Finished "open the listing" scans → final ranking → alerts
    for (const d of state.detail) {
      const w = watches.get(d.w);
      if (!w) continue;
      const st = await runState(d.runId);
      if (['READY', 'RUNNING'].includes(st)) { if (Date.now() - d.at < MAX_AGE) keep.detail.push(d); continue; }
      if (st !== 'SUCCEEDED') { log.push(`detail ${d.w}: ${st}`); continue; }
      const items = ((await apify(`datasets/${d.datasetId}/items?clean=true&format=json&limit=5`)) || []).map(listing);
      const l = items[0] || d.listing; // if the page couldn't be opened, rank on the title alone
      const r = await rank(w.request, [{ ...d.listing, ...Object.fromEntries(Object.entries(l).filter(([, v]) => v !== '' && v != null)) }]);
      for (const m of r.results) {
        const text = [`🔔 ${w.request.type}: נמצאה מודעה חדשה`, TIER[m.tier], m.title,
          [m.price != null ? `${m.price} ₪` : '', m.city].filter(Boolean).join(' · '),
          m.dims, m.note, m.url].filter(Boolean).join('\n');
        await notifyAll(text);
        w.alerts = (w.alerts || 0) + 1;
        log.push(`alert ${d.w}: ${m.tier}`);
      }
    }

    // 2) Finished "newest listings" scans → skip seen → triage → open the promising ones
    for (const s of state.search) {
      const w = watches.get(s.w);
      if (!w) continue;
      const st = await runState(s.runId);
      if (['READY', 'RUNNING'].includes(st)) { if (Date.now() - s.at < MAX_AGE) keep.search.push(s); continue; }
      if (st !== 'SUCCEEDED') { log.push(`search ${s.w}: ${st}`); continue; }
      let items = ((await apify(`datasets/${s.datasetId}/items?clean=true&format=json&limit=50`)) || []).map(listing).filter(l => l.id && l.url);
      if (!items.length) { log.push(`search ${s.w}: 0 listings`); continue; }
      const seen = await redis1(['SMISMEMBER', 'seen:' + s.w, ...items.map(l => l.id)]);
      const fresh = items.filter((_, i) => !seen[i]);
      await redis([['SADD', 'seen:' + s.w, ...items.map(l => l.id)], ['EXPIRE', 'seen:' + s.w, SEEN_TTL]]);
      log.push(`search ${s.w}: ${items.length} listings, ${fresh.length} new`);
      const q = w.request;
      const priced = fresh.filter(l => q.price == null || l.price == null || l.price <= q.price * 1.15);
      for (const id of await triage(q, priced)) {
        const l = priced.find(x => x.id === id);
        const run = await startRun(actorInput(l.url, 1, true));
        keep.detail.push({ w: s.w, ...run, at: Date.now(), listing: l });
      }
    }

    // 3) Start new scans (only on the scheduled "start" call)
    if (new URL(req.url, 'http://x').searchParams.get('start') === '1') {
      for (const w of watches.values()) {
        if (!w.active) continue;
        if (keep.search.some(s => s.w === w.id)) continue; // previous scan still running
        const run = await startRun(actorInput(searchUrl(w.request, w.request.type, true), WATCH_ITEMS, false));
        keep.search.push({ w: w.id, ...run, at: Date.now() });
        w.lastCheck = Date.now();
        log.push(`started ${w.id}`);
      }
    }

    const ops = [['SET', 'pending', JSON.stringify(keep)]];
    for (const w of watches.values()) ops.push(['SET', 'watch:' + w.id, JSON.stringify(w)]);
    await redis(ops);
    res.status(200).json({ ok: true, log, pending: { search: keep.search.length, detail: keep.detail.length } });
  } catch (e) {
    res.status(500).json({ error: e.message, log });
  }
}
