import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData, WarehouseType } from '../src/types/index.js';

const from = { id: config.telegram.allowedUserIds[0] ?? 123, is_bot: false, first_name: 'Сотрудник' };
const chat = { id: from.id, type: 'private' as const, first_name: from.first_name };
const CARD = 50;

function setup(t: TestContext) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (overrides: Partial<InvoiceData> = {}) => repo.saveInvoice({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }],
    ...overrides
  }, { chatId: chat.id, userId: from.id, cardMessageId: CARD }).invoiceId;
  const bot = createBot(workflow);
  bot.botInfo = {
    id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot', can_join_groups: true,
    can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false
  };
  const sent: Array<{ method: string; payload: any }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload });
    return { ok: true, result: { message_id: CARD } } as any;
  });
  let update = 0;
  const tap = (data: string) => bot.handleUpdate({
    update_id: ++update,
    callback_query: { id: String(update), from, chat_instance: 'test', data,
      message: { message_id: CARD, date: 0, chat, text: 'Накладная', from: bot.botInfo } }
  });
  const say = (text: string) => bot.handleUpdate({
    update_id: ++update, message: { message_id: 1000 + update, date: 0, from, chat, text,
      entities: [{ type: 'bot_command', offset: 0, length: text.length }] }
  });
  const last = (method: string) => sent.filter(call => call.method === method).at(-1)?.payload;
  const warehouses = (id: number) => repo.getInvoice(id)!.data.items.map(item => item.warehouse);
  return { db, repo, workflow, save, sent, tap, say, last, warehouses };
}

const actions = (markup: any): string[] => (markup?.inline_keyboard ?? []).flat().map((button: any) => button.callback_data);
const line = (name: string, warehouse: WarehouseType) => ({ name, qty: 1, price: 100, sum: 100, unit: 'шт', warehouse });

// --- Warehouse ---------------------------------------------------------------

test('the warehouse button asks before it wipes the split of a mixed invoice', async t => {
  const { save, tap, last, warehouses } = setup(t);
  const id = save({ items: [line('Лук', 'kitchen'), line('Ведро', 'household')] });

  await tap(`toggle_wh:${id}`);
  assert.deepEqual(warehouses(id), ['kitchen', 'household'], 'nothing changes before the choice');
  assert.deepEqual(actions(last('editMessageReplyMarkup').reply_markup),
    [`set_wh:${id}:kitchen`, `set_wh:${id}:household`, `confirm_no:${id}`]);

  await tap(`set_wh:${id}:kitchen`);
  assert.deepEqual(warehouses(id), ['kitchen', 'kitchen']);
  assert.ok(actions(last('editMessageText').reply_markup).includes(`undo:${id}`));
  await tap(`undo:${id}`);
  assert.deepEqual(warehouses(id), ['kitchen', 'household'], 'undo brings the split back');
});

test('an invoice of one warehouse switches with one tap, whatever its header says', async t => {
  const { save, tap, last, warehouses } = setup(t);
  const id = save();
  await tap(`toggle_wh:${id}`);
  assert.deepEqual(warehouses(id), ['household']);
  assert.match(last('answerCallbackQuery').text, /Хоз склад/);

  const stale = save({ warehouse: 'kitchen', items: [line('Ведро', 'household')] });
  await tap(`toggle_wh:${stale}`);
  assert.deepEqual(warehouses(stale), ['kitchen']);
});

test('a warehouse choice ignores unknown values and closed invoices', async t => {
  const { repo, save, tap, last, warehouses } = setup(t);
  const id = save({ items: [line('Лук', 'kitchen'), line('Ведро', 'household')] });
  await tap(`set_wh:${id}:garage`);
  assert.deepEqual(warehouses(id), ['kitchen', 'household']);

  repo.updateInvoiceStatus(id, 'rejected');
  await tap(`toggle_wh:${id}`);
  assert.equal(last('editMessageReplyMarkup'), undefined, 'a closed invoice gets no choice');
  await tap(`set_wh:${id}:kitchen`);
  assert.deepEqual(warehouses(id), ['kitchen', 'household']);
});

// --- /today ------------------------------------------------------------------

test('/today tells what is already in iiko and what still waits', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T12:00:00Z') });
  const { repo, save, say, last } = setup(t);
  repo.updateInvoiceStatus(save(), 'synced');
  repo.updateInvoiceStatus(save({ supplier: 'Рынок' }), 'needs_review');
  save({ supplier: 'Бойня' });
  save({ supplier: 'База' });
  repo.updateInvoiceStatus(save({ supplier: 'Лишняя' }), 'rejected');

  await say('/today');
  const { text, reply_markup } = last('sendMessage');
  assert.match(text, /Всего накладных: <b>4<\/b>/);
  assert.match(text, /В iiko: <b>1<\/b>/);
  assert.match(text, /Не отправлены: <b>2<\/b>/);
  assert.match(text, /Проверить в iiko: <b>1<\/b>/);
  assert.deepEqual(actions(reply_markup), ['today:2026-12-07', 'work_open']);
});

test('the summary leafs through past days and never goes into the future', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-09T12:00:00Z') });
  const { db, repo, save, tap, last } = setup(t);
  const id = save();
  db.prepare("UPDATE invoices SET created_at = '2026-12-08 10:00:00' WHERE id = ?").run(id);
  repo.updateInvoiceStatus(id, 'synced');

  await tap('today:2026-12-08');
  assert.match(last('editMessageText').text, /Сводка за 08\.12\.2026(?=.*Ферма)/s);
  assert.deepEqual(actions(last('editMessageText').reply_markup), ['today:2026-12-07', 'today:2026-12-09']);

  await tap('today:2026-12-07');
  assert.match(last('editMessageText').text, /За этот день накладных нет/);
  await tap('today:2026-12-31');
  assert.match(last('editMessageText').text, /Сводка за 09\.12\.2026/);
  assert.deepEqual(actions(last('editMessageText').reply_markup), ['today:2026-12-08']);
});
