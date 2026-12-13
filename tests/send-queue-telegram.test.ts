import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createBot } from '../src/bot/bot.js';
import { renderSyncOutcome, showSendQueueEvent } from '../src/bot/invoice-card.js';

async function setup() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг' }]
  }, { userId: 123, chatId: 123 });
  workflow.updateInvoiceTelegramMessage(invoiceId, 123, 50);
  const bot = createBot(workflow);
  bot.botInfo = {
    id: 100, is_bot: true, first_name: 'TestBot', username: 'test_bot', can_join_groups: true,
    can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false
  };
  const calls: Array<{ method: string; payload: any }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: method === 'sendMessage' ? { message_id: 60 } : true } as any;
  });
  const result = await workflow.confirmAndSync(invoiceId);
  return { workflow, invoiceId, bot, calls, result };
}

const buttons = (payload: any): string[] => payload.reply_markup.inline_keyboard.flat().map((b: any) => b.text);

test('a queued result shows the queue state with a cancel button', async () => {
  const { result } = await setup();
  const view = renderSyncOutcome('Карточка', result);
  assert.match(view.cardText || '', /В очереди на отправку/);
  assert.equal(view.queued, true);
});

test('cancel_send removes the job and restores the normal card', async () => {
  const { workflow, invoiceId, bot, calls } = await setup();
  await bot.handleUpdate({
    update_id: 1,
    callback_query: {
      id: 'cb', chat_instance: 'x', data: `cancel_send:${invoiceId}`,
      from: { id: 123, is_bot: false, first_name: 'T' },
      message: { message_id: 50, date: 1700000000, chat: { id: 123, type: 'private', first_name: 'T' } }
    }
  });
  assert.equal(workflow.sendQueue.has(invoiceId), false);
  const edit = calls.find(c => c.method === 'editMessageText')!;
  assert.ok(buttons(edit.payload).some(text => text.includes('Создать в iiko')));
});

test('a finished job updates the card and sends a new message with the number', async () => {
  const { workflow, invoiceId, bot, calls } = await setup();
  workflow.sendQueue.cancel(invoiceId);
  await showSendQueueEvent(bot, workflow, { kind: 'result', invoiceId, result: { success: true, documentNumber: '0007' } });
  assert.match(calls.find(c => c.method === 'sendMessage')!.payload.text, /0007/);
});

test('an expired job brings back the send button and tells the chat', async () => {
  const { workflow, invoiceId, bot, calls } = await setup();
  workflow.sendQueue.cancel(invoiceId);
  await showSendQueueEvent(bot, workflow, { kind: 'expired', invoiceId });
  assert.match(calls.find(c => c.method === 'sendMessage')!.payload.text, /не отправлена/);
  assert.ok(buttons(calls.find(c => c.method === 'editMessageText')!.payload).some(t => t.includes('Создать в iiko')));
});
