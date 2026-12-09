// POST /api/watches – saved searches (alerts).
// {action:'list'} | {action:'add', request} | {action:'delete', id} | {action:'toggle', id}
import { checkAuth, readBody, cleanRequest, redis, redis1, MAX_WATCHES } from './_lib.js';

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
    const b = readBody(req);
    const id = String(b.id || '').replace(/[^\w-]/g, '');
    if (b.action === 'add') {
      const list = await allWatches();
      if (list.length >= MAX_WATCHES) throw new Error(`אפשר לשמור עד ${MAX_WATCHES} חיפושים. מחקי אחד קודם.`);
      const w = { id: 'w' + Date.now().toString(36), request: cleanRequest(b.request), active: true, createdAt: Date.now(), lastCheck: null, alerts: 0 };
      await redis([['SET', 'watch:' + w.id, JSON.stringify(w)], ['SADD', 'watches', w.id]]);
    } else if (b.action === 'delete' && id) {
      await redis([['SREM', 'watches', id], ['DEL', 'watch:' + id], ['DEL', 'seen:' + id]]);
    } else if (b.action === 'toggle' && id) {
      const s = await redis1(['GET', 'watch:' + id]);
      if (s) { const w = JSON.parse(s); w.active = !w.active; await redis1(['SET', 'watch:' + id, JSON.stringify(w)]); }
    }
    res.status(200).json({ watches: await allWatches() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}
