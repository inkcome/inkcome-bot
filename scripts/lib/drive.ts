import assert from 'node:assert/strict';
import type { Bot } from 'grammy';
import { assertValidTelegramHtml } from './telegram-html.js';

type Button = { text: string; callback_data?: string; url?: string };
export interface Said { text: string; buttons: Button[]; to: number }
/** Drives one bot with fake updates, and collects what it says. */
export async function drive(bot: Bot, username: string) {
  const said: Said[] = [];
  let refuse: number | null = null;
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'getMe') return { ok: true, result: { id: 1, is_bot: true, first_name: 'T', username } } as never;
    const p = payload as { text?: string; chat_id?: number; reply_markup?: { inline_keyboard: Button[][] } };
    if (p.text !== undefined) {
      if (refuse !== null) return { ok: false, error_code: refuse, description: 'Forbidden: bot was blocked by the user' } as never;
      assertValidTelegramHtml(p.text);
      for (const b of p.reply_markup?.inline_keyboard.flat() ?? []) assert.ok(b.text && (b.url || Buffer.byteLength(b.callback_data!) <= 64), `button ${b.text}`);
      said.push({ text: p.text.replace(/<[^>]+>/g, ''), buttons: p.reply_markup?.inline_keyboard.flat() ?? [], to: p.chat_id! });
    }
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: 1, type: 'private' } } } as never;
  });
  await bot.init();
  let id = 1;
  const from = (n: number) => ({ id: n, is_bot: false, first_name: 'U' });
  const settle = () => new Promise((r) => setTimeout(r, 15));
  const type = async (who: number, text: string): Promise<Said> => {
    said.length = 0;
    await bot.handleUpdate({ update_id: id++, message: { message_id: id, date: 1, chat: { id: who, type: 'private', first_name: 'U' }, from: from(who), text, entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : [] } });
    await settle();
    return said.at(-1)!;
  };
  const tap = async (who: number, data: string): Promise<Said> => {
    said.length = 0;
    await bot.handleUpdate({ update_id: id++, callback_query: { id: String(id), from: from(who), chat_instance: 'x', data, message: { message_id: 1, date: 1, chat: { id: who, type: 'private', first_name: 'U' }, text: 'x' } } });
    await settle();
    return said.at(-1)!;
  };
  /** Presses the button with this label on the last message, as a person would. */
  const press = (who: number, label: string | RegExp) => {
    const b = said.at(-1)!.buttons.find((x) => (typeof label === 'string' ? x.text.includes(label) : label.test(x.text)));
    assert.ok(b?.callback_data, `no button ${label} under: ${said.at(-1)!.text.slice(0, 80)} [${said.at(-1)!.buttons.map((x) => x.text).join(' | ')}]`);
    return tap(who, b.callback_data);
  };
  return { said, type, tap, press, refuse: (code: number | null) => (refuse = code) };
}
