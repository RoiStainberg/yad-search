// Shared helpers for the search API (Vercel serverless functions).
// Environment variables (set them in Vercel → Project → Settings → Environment Variables):
//   APIFY_TOKEN        – Apify API token
//   ANTHROPIC_API_KEY  – Claude API key
//   SITE_PASSWORD      – a password you choose, so strangers can't use your credits
//   FB_ACTOR           – optional, defaults to "apify~facebook-marketplace-scraper"
//   CLAUDE_MODEL       – optional, defaults to "claude-haiku-5-5"

export const FB_ACTOR = process.env.FB_ACTOR || 'apify~facebook-marketplace-scraper';
export const MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
export const MAX_RESULTS = parseInt(process.env.MAX_RESULTS || '90', 10); // cost guard: ~0.45$ per search with the official actor

// ---- Usage limits (so sharing the link can't drain your credits) ----
// Needs a free Upstash Redis database (Vercel → Storage → Upstash Redis adds these two variables):
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
// Limits (optional, defaults in brackets):
//   LIMIT_PER_PERSON_DAY [3]   – searches per person (by IP) per day
//   LIMIT_TOTAL_DAY      [20]  – searches for everyone together per day
//   LIMIT_TOTAL_MONTH    [150] – searches for everyone together per month
const lim = (name, d) => { const x = parseInt(process.env[name] || '', 10); return Number.isFinite(x) ? x : d; };

async function redis(commands) {
  const url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const r = await fetch(url.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!r.ok) throw new Error('Redis ' + r.status);
  return (await r.json()).map(x => x.result);
}

// Returns null if allowed, or a Hebrew message if over a limit. Counts the search when allowed.
export async function checkLimits(req) {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    // No database configured. Fail closed only if the owner asked for it.
    return process.env.REQUIRE_LIMITS === '1' ? 'האתר עוד לא מוגדר לגמרי. נסו מאוחר יותר.' : null;
  }
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || 'unknown').split(',')[0].trim();
  const now = new Date(Date.now() + 2 * 3600e3); // Israel-ish day boundary
  const day = now.toISOString().slice(0, 10), month = day.slice(0, 7);
  const kIp = `rl:ip:${ip}:${day}`, kDay = `rl:day:${day}`, kMonth = `rl:month:${month}`;
  try {
    const [cIp, cDay, cMonth] = (await redis([['GET', kIp], ['GET', kDay], ['GET', kMonth]])).map(v => parseInt(v || '0', 10));
    if (cMonth >= lim('LIMIT_TOTAL_MONTH', 150)) return 'נגמרה מכסת החיפושים של החודש. תודה שניסיתם!';
    if (cDay >= lim('LIMIT_TOTAL_DAY', 20)) return 'נגמרו החיפושים להיום, נסו שוב מחר.';
    if (cIp >= lim('LIMIT_PER_PERSON_DAY', 3)) return `אפשר עד ${lim('LIMIT_PER_PERSON_DAY', 3)} חיפושים ביום. נסו שוב מחר.`;
    await redis([['INCR', kIp], ['EXPIRE', kIp, 90000], ['INCR', kDay], ['EXPIRE', kDay, 90000], ['INCR', kMonth], ['EXPIRE', kMonth, 3000000]]);
    return null;
  } catch {
    return 'שגיאה זמנית בבדיקת המכסה. נסו שוב בעוד רגע.'; // fail closed: never spend money when unsure
  }
}

export function checkAuth(req, res) {
  const pass = process.env.SITE_PASSWORD;
  if (!pass) return true; // no password configured
  const got = req.headers['x-site-password'] || '';
  if (got !== pass) {
    res.status(401).json({ error: 'סיסמה שגויה' });
    return false;
  }
  return true;
}

export function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch { return {}; }
}

// Clean up the request coming from the form.
export function cleanRequest(r = {}) {
  const n = v => { const x = parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10); return Number.isFinite(x) ? x : null; };
  const s = (v, max = 300) => String(v ?? '').trim().slice(0, max);
  const type = s(r.type, 80);
  if (!type) throw new Error('חסר סוג מוצר');
  return {
    type,
    w: n(r.w), d: n(r.d), h: n(r.h),
    dm: ['max', 'approx', 'exact'].includes(r.dm) ? r.dm : 'max',
    mat: s(r.mat, 120),
    city: s(r.city, 40) || 'telaviv',
    rad: Math.min(Math.max(n(r.rad) || 15, 1), 100),
    price: n(r.price),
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

export async function claude(system, user, maxTokens = 4000) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('חסר ANTHROPIC_API_KEY בהגדרות השרת');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Claude API: ' + (j?.error?.message || r.status));
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

export function parseJson(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('התשובה של Claude לא הייתה JSON');
  return JSON.parse(text.slice(a, b + 1));
}

export async function apify(path, opts = {}) {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('חסר APIFY_TOKEN בהגדרות השרת');
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(`https://api.apify.com/v2/${path}${sep}token=${encodeURIComponent(token)}`, opts);
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('Apify: ' + (j?.error?.message || r.status));
  return j;
}
