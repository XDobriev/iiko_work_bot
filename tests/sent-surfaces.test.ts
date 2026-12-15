import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { invoiceVersion } from '../src/workflow/invoice-version.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { createBot } from '../src/bot/bot.js';
import { showSentUpdate } from '../src/bot/invoice-card.js';
import { webAppFetch } from './helpers/webapp-request.js';

const data = {
  date: '02.12.2026', supplier: 'Овощи', warehouse: 'kitchen' as const, total_written: null,
  items: [{ name: 'Томаты', qty: 2, price: 100, sum: 200, unit: 'кг' }]
};

function initData(botToken: string, userId = 123): string {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId }) });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret)
    .update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  return params.toString();
}

async function sent() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  await workflow.confirmAndSync(invoiceId);
  return { repo, iiko, workflow, invoiceId };
}

test('the Mini App checks a sent invoice and rewrites its draft', async () => {
  const { repo, iiko, workflow, invoiceId } = await sent();
  const updates: number[] = [];
  const request = webAppFetch(createWebAppRequestHandler(workflow, {
    botToken: 'q', requireAuth: true, allowedUserIds: [123], onIikoUpdated: id => { updates.push(id); }
  }));
  const headers = { Authorization: `tma ${initData('q')}`, 'Content-Type': 'application/json' };

  const check = await (await request(`/api/invoice/${invoiceId}/iiko`, { headers })).json() as any;
  assert.equal(check.canEdit, true);
  const response = await request(`/api/invoice/${invoiceId}/iiko`, { method: 'POST', headers, body: JSON.stringify({
    version: invoiceVersion(repo.getInvoice(invoiceId)!.invoice.raw_json), iikoVersion: check.iikoVersion,
    data: { ...data, items: [{ ...data.items[0], qty: 3, sum: 300 }] }, mappings: []
  }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).success, true);
  assert.equal([...iiko.documents.values()][0].lines[0].qty, 3);
  assert.deepEqual(updates, [invoiceId]);
});

test('iiko documents are not served or changed without Telegram authorization', async () => {
  const { workflow, invoiceId } = await sent();
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken: 'q', requireAuth: false, allowedUserIds: [123] }));
  assert.equal((await request(`/api/invoice/${invoiceId}/iiko`)).status, 401);
  assert.equal((await request(`/api/invoice/${invoiceId}/iiko`, { method: 'POST', body: '{}' })).status, 401);
  const stranger = { Authorization: `tma ${initData('q', 999)}` };
  assert.equal((await request(`/api/invoice/${invoiceId}/iiko`, { headers: stranger })).status, 403);
});

function botFor(workflow: InvoiceWorkflow) {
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
  return { bot, calls };
}

test('/sent lists the sent invoices of the chat with their iiko numbers', async () => {
  const { workflow, invoiceId } = await sent();
  const { bot, calls } = botFor(workflow);
  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1, date: 1700000000, text: '/sent', entities: [{ type: 'bot_command', offset: 0, length: 5 }],
      from: { id: 123, is_bot: false, first_name: 'T' }, chat: { id: 123, type: 'private', first_name: 'T' }
    }
  });
  const message = calls.find(c => c.method === 'sendMessage')!.payload;
  assert.match(message.text, /DOC-0001/);
  assert.deepEqual(message.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data), [`work_invoice:${invoiceId}`]);
});

test('the chat is told what an edit changed in iiko', async () => {
  const { workflow, invoiceId } = await sent();
  const { bot, calls } = botFor(workflow);
  await showSentUpdate(bot, workflow, invoiceId, { success: true, message: '', numbers: ['0967'], lineCount: 2, total: 1500 });
  const text = calls.find(c => c.method === 'sendMessage')!.payload.text;
  assert.match(text, /0967/);
  assert.match(text, /2.*1\s500/);
});
