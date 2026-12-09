// POST /api/status – on-demand search: checks the scrape; when done, Claude ranks the listings.
import { checkAuth, readBody, cleanRequest, apify, listing } from './_lib.js';
import { rank } from './_rank.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAuth(req, res)) return;
  try {
    const body = readBody(req);
    const runId = String(body.runId || '').replace(/[^\w]/g, '');
    const datasetId = String(body.datasetId || '').replace(/[^\w]/g, '');
    if (!runId || !datasetId) throw new Error('חסר מזהה ריצה');
    const q = cleanRequest(body.request);

    const run = await apify(`actor-runs/${runId}`);
    const st = run.data.status;
    if (['READY', 'RUNNING'].includes(st)) return res.status(200).json({ status: 'running' });
    if (st !== 'SUCCEEDED') return res.status(200).json({ status: 'error', error: 'הסריקה נכשלה (' + st + ')' });

    let items = (await apify(`datasets/${datasetId}/items?clean=true&format=json&limit=100`)) || [];
    items = items.map(listing).filter(l => l.url);
    // Keep Claude fast: drop clearly-too-expensive listings, then cap the count.
    if (q.price != null) items = items.filter(l => l.price == null || l.price <= q.price * 1.15);
    items = items.slice(0, 40);
    if (!items.length) {
      return res.status(200).json({ status: 'done', summary: 'לא נמצאו מודעות בחיפוש הזה. כדאי לנסות מילים אחרות או מרחק גדול יותר.', results: [], scanned: 0 });
    }
    const r = await rank(q, items);
    res.status(200).json({ status: 'done', summary: r.summary, results: r.results.slice(0, 24), scanned: items.length });
  } catch (e) {
    res.status(200).json({ status: 'error', error: e.message });
  }
}
