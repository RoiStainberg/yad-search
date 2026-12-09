// Shared helpers for the search API (Vercel serverless functions).
// Environment variables (Vercel → Project → Settings → Environment Variables):
//   APIFY_TOKEN        – Apify API token
//   ANTHROPIC_API_KEY  – Claude API key
//   SITE_PASSWORD      – password for the site, so strangers can't use your credits
//   TELEGRAM_BOT_TOKEN – token from @BotFather (alerts)
//   CRON_SECRET        – any long random string; the same value goes in GitHub → Settings → Secrets
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN – added automatically by Vercel → Storage → Upstash
// Optional: FB_ACTOR, CLAUDE_MODEL, MAX_RESULTS, WATCH_ITEMS, LIMIT_* (see README)

export const FB_ACTOR = process.env.FB_ACTOR || 'memo23~facebook-marketplace-scraper-ppe';
export const MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
// Measured lesson: cost is per listing returned. Keep these small.
export const MAX_RESULTS = parseInt(process.env.MAX_RESULTS || '25', 10);   // on-demand search
export const WATCH_ITEMS = parseInt(process.env.WATCH_ITEMS || '8', 10);    // per saved search, per check
export const MAX_WATCHES = 5;          // whole site (cost protection)
export const MAX_WATCHES_PER_USER = 3;

const num = v => { const x = parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10); return Number.isFinite(x) ? x : null; };

// ---------- auth ----------
export function checkAuth(req, res) {
  const pass = process.env.SITE_PASSWORD;
  if (!pass) return true;
  if ((req.headers['x-site-password'] || '') !== pass) {
    res.status(401).json({ error: 'סיסמה שגויה' });
    return false;
  }
  return true;
}

export function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch { return {}; }
}

// ---------- the search request ----------
export function cleanRequest(r = {}) {
  const s = (v, max = 300) => String(v ?? '').trim().slice(0, max);
  const type = s(r.type, 80);
  if (!type) throw new Error('חסר סוג מוצר');
  return {
    type,
    w: num(r.w), d: num(r.d), h: num(r.h),
    dm: ['max', 'approx', 'exact'].includes(r.dm) ? r.dm : 'max',
    mat: s(r.mat, 120),
    city: (s(r.city, 40) || 'telaviv').replace(/[^a-z0-9-]/gi, ''),
    rad: Math.min(Math.max(num(r.rad) || 15, 1), 100),
    price: num(r.price),
    cond: ['any', 'good', 'new'].includes(r.cond) ? r.cond : 'any',
    free: s(r.free, 600),
  };
}

export function describeRequest(q) {
  const dims = [q.w, q.d, q.h].some(x => x != null)
    ? `מידות בס"מ: רוחב/אורך ${q.w ?? 'לא צוין'}, עומק ${q.d ?? 'לא צוין'}, גובה ${q.h ?? 'לא צוין'}. סוג המידות: ${
        q.dm === 'max' ? 'מקסימום – הפריט לא יכול לעבור את המידות (בכל כיוון: הצד הארוך ≤ המידה הגדולה, הצד הקצר ≤ המידה הקטנה)'
        : q.dm === 'exact' ? 'בדיוק (±3 ס"מ)' : 'בערך (±10 ס"מ)'}`
    : 'לא צוינו מידות.';
  return [
    `סוג מוצר: ${q.type}`,
    dims,
    q.mat && `חומר/צבע/סגנון: ${q.mat}`,
    `אזור: ${q.city}, עד ${q.rad} ק"מ`,
    q.price != null && `מחיר מקסימלי: ${q.price} ₪`,
    `מצב: ${q.cond === 'new' ? 'חדש או כמו חדש' : q.cond === 'good' ? 'במצב טוב ומעלה' : 'לא משנה'}`,
    q.free && `בקשות חופשיות של המשתמשת (העדפות רכות, להתחשב בהן בדירוג): ${q.free}`,
  ].filter(Boolean).join('\n');
}

// Facebook Marketplace search address. newest=true: newest first, last day only
// (the scraper doesn't charge for listings that the filters remove).
export function searchUrl(q, query, newest = false) {
  const p = new URLSearchParams({ query, radius: String(q.rad), exact: 'false' });
  if (q.price != null) p.set('maxPrice', String(q.price));
  if (newest) { p.set('sortBy', 'creation_time_descend'); p.set('daysSinceListed', '1'); }
  return `https://www.facebook.com/marketplace/${q.city}/search?${p}`;
}

// Input for the scraper. Free plan: one start address per run.
export function actorInput(url, maxItems, details) {
  return { startUrls: [url], maxItems, includeSeller: !!details };
}

// ---------- Claude ----------
export async function claude(system, user, maxTokens = 4000) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('חסר ANTHROPIC_API_KEY בהגדרות השרת');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Claude API: ' + (j?.error?.message || r.status));
  if (j.stop_reason === 'max_tokens') throw new Error('התשובה של Claude נחתכה באמצע (ארוכה מדי)');
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

export function parseJson(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('התשובה של Claude לא הייתה JSON: ' + text.slice(0, 120));
  try { return JSON.parse(text.slice(a, b + 1)); }
  catch { throw new Error('התשובה של Claude לא הייתה JSON תקין: ' + text.slice(0, 120)); }
}

// A listing, small and with stable field names (falls back to a trimmed copy for other scrapers).
// Field names differ between scrapers and even between their own docs and real output
// (measured on memo23: marketplace_listing_title, formattedPrice "₪1,000", listingUrl, timestamp).
// So: try the known names, then search the object.
function deepFind(obj, keyRe, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (keyRe.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) return v;
  }
  for (const v of Object.values(obj)) {
    const r = deepFind(v, keyRe, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}
const toPrice = v => { if (v == null) return null; const n = parseFloat(String(v).replace(/[^\d.]/g, '')); return Number.isFinite(n) ? n : null; };

export function listing(it = {}) {
  const s = JSON.stringify(it);
  const id = String(it.id ?? it.listingId ?? s.match(/marketplace\/item\/(\d+)/)?.[1] ?? '');
  const url = String(it.listingUrl ?? it.itemUrl ?? s.match(/https:\/\/www\.facebook\.com\/marketplace\/item\/\d+\/?/)?.[0] ?? '');
  const title = it.marketplace_listing_title ?? it.listingTitle ?? it.title ?? it.custom_title ?? deepFind(it, /title/i) ?? '';
  const price = toPrice(it.listing_price?.amount ?? it.listingPrice?.amount ?? it.formattedPrice ?? it.price ?? deepFind(it, /price|amount/i));
  // Full details (with includeSeller) arrive inside "moreDetails": redacted_description, location_text, ...
  const md = it.moreDetails || {};
  const text = v => (v && typeof v === 'object' ? v.text : v) || '';
  const city = md.location_text ?? it.location?.reverse_geocode?.city ?? it.locationText ?? it.city ?? '';
  const description = text(md.redacted_description) || text(it.redacted_description) || it.description || deepFind(it, /descr/i) || '';
  return {
    id, url,
    title: String(title).slice(0, 200),
    price,
    city: String(city).slice(0, 60),
    description: String(description).slice(0, 700),
    age: String(it.listingAgeText ?? it.timestamp ?? ''),
  };
}

// ---------- Apify ----------
export async function apify(path, opts = {}) {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('חסר APIFY_TOKEN בהגדרות השרת');
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(`https://api.apify.com/v2/${path}${sep}token=${encodeURIComponent(token)}`, opts);
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('Apify: ' + (j?.error?.message || r.status));
  return j;
}

export async function startRun(input) {
  const run = await apify(`acts/${FB_ACTOR}/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  return { runId: run.data.id, datasetId: run.data.defaultDatasetId };
}

// ---------- Redis (Upstash, free) ----------
// The Vercel–Upstash integration names these either UPSTASH_REDIS_REST_* or KV_REST_API_*; accept both.
const R_URL = () => process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const R_TOKEN = () => process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
export const hasRedis = () => !!(R_URL() && R_TOKEN());

export async function redis(commands) {
  if (!hasRedis()) throw new Error('מסד הנתונים (Upstash) עוד לא מחובר לפרויקט ב-Vercel');
  const r = await fetch(R_URL().replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { authorization: `Bearer ${R_TOKEN()}`, 'content-type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!r.ok) throw new Error('Redis ' + r.status);
  return (await r.json()).map(x => x.result);
}
export const redis1 = async cmd => (await redis([cmd]))[0];

// ---------- usage limits for on-demand searches ----------
const lim = (name, d) => { const x = parseInt(process.env[name] || '', 10); return Number.isFinite(x) ? x : d; };

export async function checkLimits(req) {
  if (!hasRedis()) return process.env.REQUIRE_LIMITS === '1' ? 'האתר עוד לא מוגדר לגמרי. נסו מאוחר יותר.' : null;
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || 'unknown').split(',')[0].trim();
  const day = new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10), month = day.slice(0, 7);
  const kIp = `rl:ip:${ip}:${day}`, kDay = `rl:day:${day}`, kMonth = `rl:month:${month}`;
  try {
    const [cIp, cDay, cMonth] = (await redis([['GET', kIp], ['GET', kDay], ['GET', kMonth]])).map(v => parseInt(v || '0', 10));
    if (cMonth >= lim('LIMIT_TOTAL_MONTH', 40)) return 'נגמרה מכסת החיפושים של החודש.';
    if (cDay >= lim('LIMIT_TOTAL_DAY', 6)) return 'נגמרו החיפושים להיום, נסו שוב מחר.';
    if (cIp >= lim('LIMIT_PER_PERSON_DAY', 4)) return 'הגעת למכסת החיפושים היומית. נסו שוב מחר.';
    await redis([['INCR', kIp], ['EXPIRE', kIp, 90000], ['INCR', kDay], ['EXPIRE', kDay, 90000], ['INCR', kMonth], ['EXPIRE', kMonth, 3000000]]);
    return null;
  } catch {
    return 'שגיאה זמנית בבדיקת המכסה. נסו שוב בעוד רגע.'; // fail closed
  }
}

// ---------- Telegram ----------
export async function tg(method, body = {}) {
  const t = process.env.TELEGRAM_BOT_TOKEN;
  if (!t) throw new Error('חסר TELEGRAM_BOT_TOKEN בהגדרות השרת');
  const r = await fetch(`https://api.telegram.org/bot${t}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) throw new Error('Telegram: ' + (j.description || r.status));
  return j.result;
}

// Each browser makes a random id (no accounts). It separates saved searches and alerts between people.
export function userId(req) {
  const u = String(req.headers['x-user-id'] || '');
  return /^[a-z0-9]{12,32}$/.test(u) ? u : '';
}

// Alerts for one person: only the phones that person connected.
// Watches from before user ids existed (no owner) go to the admin phones.
export async function notifyUser(owner, text) {
  const chats = (await redis1(['SMEMBERS', owner ? 'tg:user:' + owner : 'tg:chats'])) || [];
  for (const chat_id of chats) {
    try { await tg('sendMessage', { chat_id, text, disable_web_page_preview: false }); } catch { /* keep going */ }
  }
  return chats.length;
}

// notifyAll = the admin phones (the site owner). Used for failure alerts.
export async function notifyAll(text) {
  const chats = (await redis1(['SMEMBERS', 'tg:chats'])) || [];
  for (const chat_id of chats) {
    try { await tg('sendMessage', { chat_id, text, disable_web_page_preview: false }); } catch { /* one bad chat shouldn't stop the rest */ }
  }
  return chats.length;
}
