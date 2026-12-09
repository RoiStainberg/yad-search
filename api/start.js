// POST /api/start  – turns the form into search queries and starts a Facebook Marketplace scrape.
import { checkLimits, checkAuth, readBody, cleanRequest, describeRequest, claude, parseJson, apify, FB_ACTOR, MAX_RESULTS } from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAuth(req, res)) return;
  try {
    const q = cleanRequest(readBody(req));
    const limited = await checkLimits(req);
    if (limited) return res.status(429).json({ error: limited });

    // 1) Claude writes 3 short Hebrew search queries (sellers rarely write dimensions in titles).
    let queries = [q.type];
    try {
      const out = await claude(
        'אתה עוזר שכותב שאילתות חיפוש קצרות בעברית לפייסבוק מרקטפלייס. החזר JSON בלבד: {"queries":["...","...","..."]}. 3 שאילתות שונות, 1–3 מילים כל אחת, כמו שמוכרים כותבים בכותרת מודעה. אל תכניס מספרים או מידות.',
        describeRequest(q), 300);
      const j = parseJson(out);
      if (Array.isArray(j.queries) && j.queries.length) queries = j.queries.map(String).map(s => s.slice(0, 40)).slice(0, 3);
    } catch { /* fall back to the product type alone */ }

    // 2) Start the scrape (async – the browser polls /api/status).
    const params = new URLSearchParams({ radius: String(q.rad) });
    if (q.price != null) params.set('maxPrice', String(q.price));
    const startUrls = queries.map(s => ({
      url: `https://www.facebook.com/marketplace/${encodeURIComponent(q.city)}/search?query=${encodeURIComponent(s)}&${params}`,
    }));
    const run = await apify(`acts/${FB_ACTOR}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ startUrls, resultsLimit: MAX_RESULTS, includeListingDetails: true }),
    });
    res.status(200).json({ runId: run.data.id, datasetId: run.data.defaultDatasetId, queries });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}
