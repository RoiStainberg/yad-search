// Claude's two jobs: a cheap first look at new titles, and a final ranking with full descriptions.
import { claude, parseJson, describeRequest } from './_lib.js';

const DIMS_RULES = `- חלץ מידות מהטקסט בשיקול דעת: "160/90", "1.28 נפתח ל-2.10" = 128 ס"מ, "קוטר 100", "מטר רוחב", ולפעמים מוכרים מחליפים אורך ורוחב. אם יש מצב סגור ופתוח – השתמש בסגור.
- כבד מחיר מקסימלי. התעלם ממודעות שאינן מהסוג המבוקש (למשל כסאות כשמבקשים שולחן), מחנויות שמפרסמות סחורה חדשה בכמויות ומספאם.`;

const RANK = `אתה מסנן ומדרג מודעות יד שנייה מפייסבוק מרקטפלייס עבור משתמשת בישראל.
${DIMS_RULES}
- דרג לשלוש קבוצות:
  "exact" – עומד בכל הדרישות הקשות (סוג, מידות לפי סוג המידות, מחיר).
  "partial" – קרוב: מידות חורגות עד ~15 ס"מ, או מעט מעל המחיר, או העדפה רכה לא מתקיימת. כתוב ב-note למה.
  "unknown" – רלוונטי, אבל חסר פרט חשוב כדי להחליט (מידה קריטית כמו גובה בשולחן בר, חומר, מצב). כתוב ב-note בדיוק מה לשאול את המוכר.
- מודעה לא רלוונטית: אל תכלול אותה בכלל בתשובה.
- העדפות חופשיות של המשתמשת משפיעות על הסדר.
- עד 12 מודעות בסך הכול, הטובות ראשונות. note: עד 12 מילים.
החזר JSON בלבד, בעברית, בלי title/url/price (הם כבר אצלי):
{"summary":"משפט אחד","results":[{"id":"","tier":"exact|partial|unknown","dims":"קצר או ריק","note":"קצר"}]}`;

export async function rank(q, listings) {
  if (!listings.length) return { summary: '', results: [] };
  const text = listings.map(l => JSON.stringify(l)).join('\n');
  const j = parseJson(await claude(RANK, `הבקשה:\n${describeRequest(q)}\n\nהמודעות (${listings.length}):\n${text}`, 8000));
  const byId = new Map(listings.map(l => [l.id, l]));
  const results = (Array.isArray(j.results) ? j.results : [])
    .filter(r => r && ['exact', 'partial', 'unknown'].includes(r.tier))
    .map(r => { const src = byId.get(String(r.id)); return src && { ...r, title: src.title || r.title || '', price: src.price ?? null, city: src.city || '', url: src.url }; })
    .filter(Boolean)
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
