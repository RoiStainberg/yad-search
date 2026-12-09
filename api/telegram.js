// POST /api/telegram – {action:'info'}    bot name + how many of MY phones are connected
//                     {action:'connect'} after pressing Start in the bot (opened through my personal link)
// The personal link is t.me/<bot>?start=<my id>, so Telegram sends "/start <my id>" and we know whose phone it is.
import { checkAuth, readBody, tg, redis, redis1, userId } from './_lib.js';
import { allWatches } from './watches.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAuth(req, res)) return;
  try {
    const me = userId(req);
    if (!me) throw new Error('רענני את הדף ונסי שוב.');
    const b = readBody(req);
    const bot = await tg('getMe');
    if (b.action === 'connect') {
      // Read every "/start <id>" waiting for the bot, save each phone under its person, then mark them read.
      const updates = await tg('getUpdates', { limit: 100 });
      const admins = new Set(((await redis1(['SMEMBERS', 'tg:chats'])) || []).map(String));
      let last = 0; const other = [];
      for (const u of updates) {
        last = Math.max(last, u.update_id);
        const m = u.message; const text = (m?.text || '').trim();
        // "/start <id>" from the personal link, or the code typed by hand (with or without /start)
        const owner = text.match(/^(?:\/start(?:@\w+)?\s+)?([a-z0-9]{12,32})$/i)?.[1]?.toLowerCase();
        if (m?.chat?.id && !owner) other.push(text.slice(0, 40) || '(בלי טקסט)');
        if (!m?.chat?.id || !owner) continue;
        const chat = String(m.chat.id);
        if ((await redis1(['SADD', 'tg:user:' + owner, chat])) === 1) {
          await tg('sendMessage', { chat_id: chat, text: 'מחובר! 🎉 מעכשיו מודעות חדשות שמתאימות לחיפושים השמורים שלך יגיעו לכאן.' });
        }
        // The site owner's phone: saved searches from before personal ids move to him
        if (admins.has(chat)) {
          const old = (await allWatches()).filter(w => !w.owner);
          if (old.length) await redis(old.map(w => ['SET', 'watch:' + w.id, JSON.stringify({ ...w, owner })]));
        }
      }
      if (last) await tg('getUpdates', { offset: last + 1, limit: 1 });
      if (other.length) await redis([['LPUSH', 'tg:debug', ...other], ['LTRIM', 'tg:debug', 0, 9]]);
      if (!((await redis1(['SCARD', 'tg:user:' + me])) || 0)) {
        const seen = ((await redis1(['LRANGE', 'tg:debug', 0, 2])) || []).join(' | ');
        throw new Error('לא מצאתי את הטלפון שלך. שלחי לבוט בטלגרם את הקוד שמופיע כאן ולחצי שוב "חיבור לטלגרם".' + (seen ? ` (הבוט קיבל לאחרונה: ${seen})` : ''));
      }
    }
    const count = (await redis1(['SCARD', 'tg:user:' + me])) || 0;
    res.status(200).json({ bot: bot.username, connected: count });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}
