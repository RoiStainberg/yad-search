// POST /api/watches – saved searches (alerts). Each person sees and changes only their own.
// {action:'list'} | {action:'add', request} | {action:'delete', id} | {action:'toggle', id}
import { checkAuth, readBody, cleanRequest, redis, redis1, userId, MAX_WATCHES, MAX_WATCHES_PER_USER } from './_lib.js';

export async function allWatches() {
  const ids = (await redis1(['SMEMBERS', 'watches'])) || [];
  if (!ids.length) return [];
  const raw = await redis1(['MGET', ...ids.map(id => 'watch:' + id)]);
  return raw.filter(Boolean).map(s => JSON.parse(s)).sort((a, b) => a.createdAt - b.createdAt);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAuth(req, res)) return;
  try {
    const me = userId(req);
    if (!me) throw new Error('רענני את הדף ונסי שוב.');
    const b = readBody(req);
    const id = String(b.id || '').replace(/[^\w-]/g, '');
    const all = await allWatches();
    const mine = all.filter(w => w.owner === me);
    const target = mine.find(w => w.id === id); // can't touch someone else's search
    if (b.action === 'add') {
      if (mine.length >= MAX_WATCHES_PER_USER) throw new Error(`אפשר לשמור עד ${MAX_WATCHES_PER_USER} חיפושים. מחקי אחד קודם.`);
      if (all.length >= MAX_WATCHES) throw new Error('המערכת מלאה כרגע, אי אפשר לשמור עוד חיפושים.');
      const w = { id: 'w' + Date.now().toString(36), owner: me, request: cleanRequest(b.request), active: true, createdAt: Date.now(), lastCheck: null, alerts: 0 };
      await redis([['SET', 'watch:' + w.id, JSON.stringify(w)], ['SADD', 'watches', w.id]]);
      mine.push(w);
    } else if (b.action === 'delete' && target) {
      await redis([['SREM', 'watches', id], ['DEL', 'watch:' + id], ['DEL', 'seen:' + id]]);
      mine.splice(mine.indexOf(target), 1);
    } else if (b.action === 'toggle' && target) {
      target.active = !target.active;
      await redis1(['SET', 'watch:' + id, JSON.stringify(target)]);
    }
    res.status(200).json({ watches: mine });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}
