// POST /api/status – checks the scrape; when it is done, Claude reads every listing and ranks them.
import { checkAuth, readBody, cleanRequest, describeRequest, claude, parseJson, apify } from './_lib.js';

const SYSTEM = `אתה מסנן ומדרג מודעות יד שנייה מפייסבוק מרקטפלייס עבור משתמשת בישראל.
קבל בקשה ורשימת מודעות (JSON גולמי). לכל מודעה רלוונטית:
- חלץ מידות מהטקסט בשיקול דעת: "160/90", "1.28 נפתח ל-2.10" = 128 ס"מ, "קוטר 100", "מטר רוחב", ולפעמים מוכרים מחליפים אורך ורוחב. אם יש רק מידה במצב פתוח וסגור – השתמש במצב הסגור.
- כבד מחיר מקסימלי ומיקום. התעלם ממודעות שאינן מהסוג המבוקש (למשל כסאות כשמבקשים שולחן) או שהן מודעות של חנויות/ספאם.
- דרג לשלוש קבוצות:
  "exact" – עומד בכל הדרישות הקשות (סוג, מידות לפי סוג המידות, מחיר).
  "partial" – קרוב: מידות חורגות עד ~15 ס"מ, או מעט מעל המחיר, או העדפה רכה לא מתקיימת. כתוב ב-note למה.
  "unknown" – רלוונטי אבל המידות לא כתובות. כתוב ב-note מה לשאול את המוכר.
- עד 8 בכל קבוצה, הטובים ראשונים. העדפות חופשיות של המשתמשת משפיעות על הסדר.
החזר JSON בלבד, בעברית:
{"summary":"משפט או שניים: כמה מודעות נבדקו ומה השורה התחתונה","results":[{"tier":"exact|partial|unknown","title":"","price":מספר או null,"city":"","dims":"תיאור קצר או ריק","url":"קישור מלא https","note":"קצר"}]}
השתמש רק בקישורים שמופיעים בנתונים.`;

// Keep each listing small: drop images and noisy fields, cap the length.
function slim(item) {
  const drop = /image|photo|thumbnail|video|seller.*(pic|avatar)|story|tracking/i;
  const walk = (v, depth = 0) => {
    if (depth > 4) return undefined;
    if (Array.isArray(v)) return v.slice(0, 5).map(x => walk(x, depth + 1)).filter(x => x !== undefined);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) { if (!drop.test(k)) { const w = walk(x, depth + 1); if (w !== undefined && w !== null && w !== '') o[k] = w; } }
      return o;
    }
    return typeof v === 'string' ? v.slice(0, 700) : v;
  };
  return JSON.stringify(walk(item)).slice(0, 1800);
}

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

    const items = await apify(`datasets/${datasetId}/items?clean=true&format=json&limit=150`);
    if (!Array.isArray(items) || !items.length) {
      return res.status(200).json({ status: 'done', summary: 'לא נמצאו מודעות בחיפוש הזה. כדאי לנסות מילים אחרות או מרחק גדול יותר.', results: [], scanned: 0 });
    }

    const listing = items.map((it, i) => `#${i + 1} ${slim(it)}`).join('\n');
    const out = await claude(SYSTEM, `הבקשה:\n${describeRequest(q)}\n\nהמודעות (${items.length}):\n${listing}`, 6000);
    const j = parseJson(out);
    const results = (Array.isArray(j.results) ? j.results : [])
      .filter(r => r && ['exact', 'partial', 'unknown'].includes(r.tier) && /^https:\/\//.test(r.url || ''))
      .slice(0, 24);
    res.status(200).json({ status: 'done', summary: String(j.summary || ''), results, scanned: items.length });
  } catch (e) {
    res.status(200).json({ status: 'error', error: e.message });
  }
}
