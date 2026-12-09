// Claude's two jobs: a cheap first look at new titles, and a final ranking with full descriptions.
import { claude, parseJson, describeRequest } from './_lib.js';

const DIMS_RULES = `- חלץ מידות מהטקסט בשיקול דעת: "160/90", "1.28 נפתח ל-2.10" = 128 ס"מ, "קוטר 100", "מטר רוחב", ולפעמים מוכרים מחליפים אורך ורוחב. אם יש מצב סגור ופתוח – השתמש בסגור.
- כבד מחיר מקסימלי. התעלם ממודעות שאינן מהסוג המבוקש (למשל כסאות כשמבקשים שולחן), מחנויות שמפרסמות סחורה חדשה בכמויות ומספאם.`;

const RANK = `אתה מסנן ומדרג מודעות יד שנייה מפייסבוק מרקטפלייס עבור משתמשת בישראל.
${DIMS_RULES}
- דרג לשלוש קבוצות:
  "exact" – עומד בכל הדרישות הקשות (סוג, מידות לפי סוג המידות, מחיר).
  "partial" – קרוב: מידות חורגות עד ~15 ס"מ, או מעט מעל המחיר, או העדפה רכה לא מתקיימת. כתוב ב-note למה.
  "unknown" – רלוונטי אבל המידות לא כתובות. כתוב ב-note מה לשאול את המוכר.
  "no" – לא רלוונטי.
- העדפות חופשיות של המשתמשת משפיעות על הסדר.
החזר JSON בלבד, בעברית:
{"summary":"משפט או שניים","results":[{"id":"","tier":"exact|partial|unknown|no","title":"","price":מספר או null,"city":"","dims":"תיאור קצר או ריק","url":"","note":"קצר"}]}
העתק id ו-url בדיוק כמו בנתונים.`;

export async function rank(q, listings) {
  if (!listings.length) return { summary: '', results: [] };
  const text = listings.map(l => JSON.stringify(l)).join('\n');
  const j = parseJson(await claude(RANK, `הבקשה:\n${describeRequest(q)}\n\nהמודעות (${listings.length}):\n${text}`, 6000));
  const byId = new Map(listings.map(l => [l.id, l]));
  const results = (Array.isArray(j.results) ? j.results : [])
    .filter(r => r && ['exact', 'partial', 'unknown'].includes(r.tier))
    .map(r => { const src = byId.get(String(r.id)); return { ...r, url: src?.url || r.url }; })
    .filter(r => /^https:\/\/(www\.)?facebook\.com\//.test(r.url || ''));
  return { summary: String(j.summary || ''), results };
}

// First look: titles and prices only (no descriptions yet – those cost extra).
// Returns the ids worth opening.
export async function triage(q, listings) {
  if (!listings.length) return [];
  const text = listings.map(l => JSON.stringify({ id: l.id, title: l.title, price: l.price, city: l.city })).join('\n');
  const j = parseJson(await claude(
    `אתה עושה סינון ראשוני למודעות יד שנייה לפי כותרת ומחיר בלבד.
${DIMS_RULES}
בחר רק מודעות שעשויות להתאים לבקשה (סוג מוצר נכון, מחיר סביר). אם כתובות מידות בכותרת והן בבירור לא מתאימות – אל תבחר.
החזר JSON בלבד: {"ids":["..."]} – עד 3, הכי מבטיחות קודם. אם אין – רשימה ריקה.`,
    `הבקשה:\n${describeRequest(q)}\n\nמודעות חדשות:\n${text}`, 400));
  const ok = new Set(listings.map(l => l.id));
  return (Array.isArray(j.ids) ? j.ids : []).map(String).filter(id => ok.has(id)).slice(0, 3);
}
