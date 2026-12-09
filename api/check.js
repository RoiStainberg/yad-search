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
import { readBody, redis, redis1, apify, startRun, actorInput, searchUrl, listing, notifyAll, notifyUser, WATCH_ITEMS } from './_lib.js';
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

// Israel date and hour (handles summer/winter time)
function israelNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: parseInt(parts.hour, 10) };
}
const SUMMARY_HOUR = parseInt(process.env.SUMMARY_HOUR || '22', 10); // daily "still alive" summary, Israel time

async function runState(runId) {
  try { return (await apify(`actor-runs/${runId}`)).data.status; } catch { return 'FAILED'; }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!authorized(req)) return res.status(401).json({ error: 'not allowed' });
  const log = [];
  const { day, hour } = israelNow();
  const stats = {}; // per person: { checks, fresh, alerts }
  const stat = w => (stats[w.owner || 'admin'] ||= { checks: 0, fresh: 0, alerts: 0 });
  const isStart = new URL(req.url, 'http://x').searchParams.get('start') === '1';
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
        await notifyUser(w.owner, text);
        w.alerts = (w.alerts || 0) + 1;
        stat(w).alerts++;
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
      stat(w).fresh += fresh.length;
      const q = w.request;
      const priced = fresh.filter(l => q.price == null || l.price == null || l.price <= q.price * 1.15);
      for (const id of await triage(q, priced)) {
        const l = priced.find(x => x.id === id);
        const run = await startRun(actorInput(l.url, 1, true));
        keep.detail.push({ w: s.w, ...run, at: Date.now(), listing: l });
      }
    }

    // 3) Start new scans (only on the scheduled "start" call)
    if (isStart) {
      for (const w of watches.values()) {
        if (!w.active) continue;
        if (keep.search.some(s => s.w === w.id)) continue; // previous scan still running
        const run = await startRun(actorInput(searchUrl(w.request, w.request.type, true), WATCH_ITEMS, false));
        keep.search.push({ w: w.id, ...run, at: Date.now() });
        w.lastCheck = Date.now();
        log.push(`started ${w.id}`);
        stat(w).checks++;
      }
    }

    const ops = [['SET', 'pending', JSON.stringify(keep)]];
    for (const w of watches.values()) ops.push(['SET', 'watch:' + w.id, JSON.stringify(w)]);
    const sk = 'stats:' + day;
    for (const [who, st] of Object.entries(stats)) for (const [k, v] of Object.entries(st)) if (v) ops.push(['HINCRBY', sk, `${who}:${k}`, v]);
    ops.push(['EXPIRE', sk, 8 * 24 * 3600]);
    await redis(ops);

    // Once a day: "still alive" summary, so silence never means "broken"
    if (isStart && hour === SUMMARY_HOUR && (await redis1(['SET', 'summary:' + day, '1', 'NX', 'EX', 86400])) === 'OK') {
      const raw = (await redis1(['HGETALL', sk])) || [];
      const t = {}; for (let i = 0; i < raw.length; i += 2) t[raw[i]] = parseInt(raw[i + 1], 10) || 0;
      // one summary per person, about their own searches only
      const owners = new Set([...watches.values()].filter(w => w.active).map(w => w.owner || 'admin'));
      for (const who of owners) {
        const active = [...watches.values()].filter(w => w.active && (w.owner || 'admin') === who).map(w => w.request.type);
        const n = k => t[`${who}:${k}`] || 0;
        await notifyUser(who === 'admin' ? '' : who, [`📋 סיכום יומי – המערכת עובדת`,
          `חיפושים פעילים: ${active.join(', ')}`,
          `היום: ${n('checks')} בדיקות · ${n('fresh')} מודעות חדשות נבדקו · ${n('alerts')} התראות`,
          (n('alerts') ? '' : 'לא עלה היום משהו שמתאים. ממשיכים לחפש 🔎')].filter(Boolean).join('\n'));
      }
      log.push('daily summary sent');
    }
    res.status(200).json({ ok: true, log, pending: { search: keep.search.length, detail: keep.detail.length } });
  } catch (e) {
    try {
      if ((await redis1(['SET', 'erralert:' + day, '1', 'NX', 'EX', 86400])) === 'OK') {
        await notifyAll(`⚠️ הבדיקה האוטומטית נכשלה\n${e.message}\n(הודעה כזו נשלחת פעם אחת ביום לכל היותר)`);
      }
    } catch { /* if even this fails, the GitHub run shows red */ }
    res.status(500).json({ error: e.message, log });
  }
}
