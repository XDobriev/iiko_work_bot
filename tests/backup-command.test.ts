import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';

const ADMIN = 111;
const STAFF = 222;

function setupBot() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ products: [] }) });
  const bot = createBot(workflow);
  bot.botInfo = {
    id: 100,
    is_bot: true,
    first_name: 'TestBot',
    username: 'test_bot',
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false
  } as any;

  const calls: { method: string; payload: any }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: 0, type: 'private' } } } as any;
  });
  return { bot, calls };
}

function backupUpdate(fromId: number) {
  return {
    update_id: fromId,
    message: {
      message_id: 1,
      date: 0,
      chat: { id: fromId, type: 'private' as const, first_name: 'U' },
      from: { id: fromId, is_bot: false, first_name: 'U' },
      text: '/backup',
      entities: [{ type: 'bot_command' as const, offset: 0, length: 7 }]
    }
  };
}

test('/backup is refused to users other than the first allowed id', async (t) => {
  const saved = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [ADMIN, STAFF];
  t.after(() => { config.telegram.allowedUserIds = saved; });

  const { bot, calls } = setupBot();
  await bot.handleUpdate(backupUpdate(STAFF) as any);

  assert.ok(!calls.some(c => c.method === 'sendDocument'), 'no document for staff');
  assert.match(calls.find(c => c.method === 'sendMessage')?.payload.text ?? '', /только администратор/);
});

test('/backup is refused when the bot is open to everyone', async (t) => {
  const saved = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [];
  t.after(() => { config.telegram.allowedUserIds = saved; });

  const { bot, calls } = setupBot();
  await bot.handleUpdate(backupUpdate(STAFF) as any);

  assert.ok(!calls.some(c => c.method === 'sendDocument'));
});

test('/backup sends the database snapshot to the admin', async (t) => {
  const saved = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [ADMIN, STAFF];
  t.after(() => { config.telegram.allowedUserIds = saved; });

  const { bot, calls } = setupBot();
  await bot.handleUpdate(backupUpdate(ADMIN) as any);

  const doc = calls.find(c => c.method === 'sendDocument');
  assert.ok(doc, 'document sent');
  assert.strictEqual(doc.payload.chat_id, ADMIN);
  assert.match(doc.payload.caption, /Резервная копия базы/);
});

test('/backup during the daily run does not start a second snapshot', async (t) => {
  const saved = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [ADMIN];
  t.after(() => { config.telegram.allowedUserIds = saved; });

  const { createTelegramBackup } = await import('../src/bot/bot.js');
  const { bot, calls } = setupBot();
  const daily = createTelegramBackup(bot.api, ADMIN);
  assert.strictEqual(createTelegramBackup(bot.api, ADMIN), daily, 'one shared instance per bot');

  let release: () => void = () => {};
  const gate = new Promise<void>(r => { release = r; });
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === 'sendDocument') await gate;
    return prev(method, payload, signal);
  });

  const dailyRun = daily.runOnce();
  await bot.handleUpdate(backupUpdate(ADMIN) as any);
  release();
  assert.strictEqual(await dailyRun, true);

  assert.strictEqual(calls.filter(c => c.method === 'sendDocument').length, 1);
  assert.ok(calls.some(c => c.method === 'sendMessage' && /уже создаётся/.test(c.payload.text)));
});
