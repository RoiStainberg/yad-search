// POST /api/start – on-demand search: Claude writes the best search words, then one scrape starts.
import { checkLimits, checkAuth, readBody, cleanRequest, describeRequest, claude, parseJson, startRun, searchUrl, actorInput, MAX_RESULTS } from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAuth(req, res)) return;
  try {
    const q = cleanRequest(readBody(req));
    const limited = await checkLimits(req);
    if (limited) return res.status(429).json({ error: limited });

    let query = q.type;
    try {
      const out = await claude(
        'אתה כותב שאילתת חיפוש קצרה בעברית לפייסבוק מרקטפלייס. החזר JSON בלבד: {"query":"..."}. 1–3 מילים, כמו שמוכרים כותבים בכותרת מודעה. בלי מספרים ובלי מידות.',
        describeRequest(q), 200);
      const j = parseJson(out);
      if (j.query) query = String(j.query).slice(0, 40);
    } catch { /* fall back to the product type */ }

    const run = await startRun(actorInput(searchUrl(q, query), MAX_RESULTS, true));
    res.status(200).json({ ...run, queries: [query] });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}
