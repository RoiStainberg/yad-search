// POST /api/telegram – {action:'info'} bot name + how many phones are connected
//                     {action:'connect'} after pressing Start in the bot: saves the chat and says hello
import { checkAuth, readBody, tg, redis1 } from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAuth(req, res)) return;
  try {
    const b = readBody(req);
    const me = await tg('getMe');
    if (b.action === 'connect') {
      const updates = await tg('getUpdates', { limit: 100 });
      const chats = [...new Set(updates.map(u => u.message?.chat?.id).filter(Boolean).map(String))];
      if (!chats.length) throw new Error('לא מצאתי הודעה לבוט. פתחי את הבוט בטלגרם, לחצי Start, ונסי שוב.');
      const known = new Set(((await redis1(['SMEMBERS', 'tg:chats'])) || []).map(String));
      for (const c of chats) {
        if (known.has(c)) continue;
        await redis1(['SADD', 'tg:chats', c]);
        await tg('sendMessage', { chat_id: c, text: 'מחובר! 🎉 מעכשיו כל מודעה חדשה שמתאימה לחיפושים השמורים תגיע לכאן.' });
      }
    }
    const count = ((await redis1(['SMEMBERS', 'tg:chats'])) || []).length;
    res.status(200).json({ bot: me.username, connected: count });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}
