// Feeds the bot fake Telegram updates and records what it would send. Nothing reaches Telegram.
// Run: npx tsx scripts/bot-selftest.ts
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { FarmService } from '../src/farm/service.js';
import { createBot } from '../src/bot.js';

const ADMIN = 111111;
const STRANGER = 222222;

async function main() {
  const cfg = { ...loadConfig(), DRY_RUN: true, ADMIN_TELEGRAM_ID: ADMIN };
  const db = new Db(':memory:');
  const farm = new FarmService(cfg, db);
  const { bot } = createBot(cfg, db, farm, { restart: async () => {} });

  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (method === 'getMe') {
      return { ok: true, result: { id: 1, is_bot: true, first_name: 'Test', username: 'test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } } as never;
    }
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: 0, type: 'private' } } } as never;
  });
  await bot.init();

  let updateId = 1;
  const send = (from: number, text: string) =>
    bot.handleUpdate({
      update_id: updateId++,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from, type: 'private', first_name: 'U' },
        from: { id: from, is_bot: false, first_name: 'U' },
        text,
        entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : [],
      },
    });

  calls.length = 0;
  await send(ADMIN, '/backup');
  const doc = calls.find((c) => c.method === 'sendDocument');
  assert.ok(doc, `admin /backup sends a file (calls: ${calls.map((c) => c.method).join(', ') || 'none'})`);
  assert.equal(doc.payload.chat_id, ADMIN);
  console.log('OK  /backup from the admin sends the database file to the admin');

  calls.length = 0;
  await send(STRANGER, '/backup');
  assert.equal(calls.length, 0, 'non-admin /backup gets no reply at all');
  console.log('OK  /backup from anyone else is ignored');
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
