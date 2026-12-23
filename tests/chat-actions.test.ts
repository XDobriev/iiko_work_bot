import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData } from '../src/types/index.js';
import { webAppFetch } from './helpers/webapp-request.js';

const from = { id: config.telegram.allowedUserIds[0] ?? 123, is_bot: false, first_name: 'Сотрудник' };
const chat = { id: from.id, type: 'private' as const, first_name: from.first_name };
const botInfo = {
  id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false
} as const;
const CARD = 50;

type Call = { method: string; payload: any };
type Button = { text: string; callback_data?: string };

function setup(t: TestContext) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    suppliers: ['Ферма'], products: [{ id: 'onion', name: 'Лук', unit: 'кг', type: 'GOODS' }]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const save = (overrides: Partial<InvoiceData> = {}, cardMessageId = CARD) => repo.saveInvoice({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen',
      iiko_product_id: 'onion', iiko_product_name: 'Лук' }],
    ...overrides
  }, { chatId: chat.id, userId: from.id, cardMessageId }).invoiceId;
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const sent: Call[] = [];
  let nextMessage = 500;
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload });
    return { ok: true, result: { message_id: method === 'sendMessage' ? ++nextMessage : CARD } } as any;
  });
  let update = 0;
  const tap = (data: string, messageId = CARD) => bot.handleUpdate({
    update_id: ++update,
    callback_query: { id: String(update), from, chat_instance: 'test', data,
      message: { message_id: messageId, date: 0, chat, text: 'Накладная', from: botInfo } }
  });
  const say = (text: string) => bot.handleUpdate({
    update_id: ++update, message: { message_id: 1000 + update, date: 0, from, chat, text,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}) }
  });
  const edit = (id: number) => workflow.editSessions.save(from.id, { invoiceId: id, cardMessageId: CARD, chatId: chat.id });
  const last = (method: string) => sent.filter(call => call.method === method).at(-1)?.payload;
  const status = (id: number) => repo.getInvoice(id)?.invoice.status;
  return { db, repo, iiko, workflow, save, sent, tap, say, edit, last, status, lastMessageId: () => nextMessage };
}

const buttons = (markup: any): Button[] => markup?.inline_keyboard?.flat() ?? [];
const action = (markup: any, name: string) =>
  buttons(markup).find(button => button.callback_data?.split(':')[0] === name)?.callback_data;

// --- Sending right after an edit ---------------------------------------------

test('the reply to an edit shows the new total, what to check and the send button', async t => {
  const { workflow, save, edit, say, last } = setup(t);
  const id = save({ total_written: 100 });
  edit(id);
  await say('1: 2 * 75');
  const reply = last('sendMessage');
  assert.match(reply.text, /150 ₽/);
  assert.match(reply.text, /На чеке 100 ₽/);
  assert.equal(action(reply.reply_markup, 'confirm'), `confirm:${id}:${workflow.getInvoiceCard(id)!.version}`);
});

test('a failed edit does not offer to send the invoice', async t => {
  const { save, edit, say, last } = setup(t);
  edit(save());
  await say('удалить 99');
  assert.equal(action(last('sendMessage').reply_markup, 'confirm'), undefined);
});

test('sending from the edit reply shows the result there and takes the buttons off the old card', async t => {
  const { repo, iiko, save, edit, say, tap, last, sent, status, lastMessageId } = setup(t);
  const id = save();
  edit(id);
  await say('1: 2 * 75');
  const replyId = lastMessageId();
  const confirm = action(last('sendMessage').reply_markup, 'confirm')!;
  sent.length = 0;
  await tap(confirm, replyId);
  assert.equal(status(id), 'synced');
  assert.equal(iiko.drafts.length, 1);
  const result = last('editMessageText');
  assert.equal(result.message_id, replyId);
  assert.match(result.text, /Создано в iiko/);
  assert.ok(sent.some(call => call.method === 'editMessageReplyMarkup' && call.payload.message_id === CARD
    && !buttons(call.payload.reply_markup).length), 'the old card must not offer to send again');
  assert.equal(repo.getInvoice(id)?.invoice.card_message_id, replyId);
});

test('a send button left under an earlier edit does not send the changed invoice', async t => {
  const { iiko, save, edit, say, tap, last, status } = setup(t);
  const id = save();
  edit(id);
  await say('1: 2 * 75');
  const outdated = action(last('sendMessage').reply_markup, 'confirm')!;
  assert.ok(outdated);
  await say('1: 3 * 75');
  await tap(outdated, 501);
  assert.equal(status(id), 'pending');
  assert.equal(iiko.drafts.length, 0);
});

test('undo, removing a line and finishing the edit keep the send button at hand', async t => {
  const { workflow, save, edit, say, tap, last } = setup(t);
  const id = save({ items: [
    { name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }, { name: 'Лук красный', qty: 1, price: 50, sum: 50, unit: 'кг' }
  ] });
  const current = () => `confirm:${id}:${workflow.getInvoiceCard(id)!.version}`;
  edit(id);
  await say('1: 2 * 75');
  await tap(`undo:${id}`, 501);
  assert.equal(action(last('editMessageText').reply_markup, 'confirm'), current());
  await tap(`del_item:${id}:1:${workflow.getInvoiceCard(id)!.version}`, 501);
  assert.equal(action(last('editMessageText').reply_markup, 'confirm'), current());
  await tap(`finish_edit:${id}`, 501);
  assert.equal(action(last('editMessageText').reply_markup, 'confirm'), current());
});

test('finishing the edit of an invoice that was already sent offers nothing to send', async t => {
  const { repo, save, tap, last } = setup(t);
  const id = save();
  repo.updateInvoiceStatus(id, 'synced', '0001');
  await tap(`finish_edit:${id}`, 501);
  assert.equal(action(last('editMessageText').reply_markup, 'confirm'), undefined);
});

// --- Possible duplicate --------------------------------------------------------

test('a possible duplicate is sent only after a separate confirmation', async t => {
  const { repo, iiko, workflow, save, tap, last, status } = setup(t);
  const first = save({}, 40);
  repo.updateInvoiceStatus(first, 'synced', '0001');
  const second = save();
  const { version } = workflow.getInvoiceCard(second)!;
  await tap(`confirm:${second}:${version}`);
  assert.equal(status(second), 'pending');
  assert.equal(iiko.drafts.length, 0);
  const warning = last('answerCallbackQuery');
  assert.match(warning.text, new RegExp(`#${first}.*уже отправлялась в iiko`));
  assert.equal(warning.show_alert, true);
  assert.ok(warning.text.length <= 200);
  const question = last('editMessageReplyMarkup').reply_markup;
  assert.equal(action(question, 'work_invoice'), `work_invoice:${first}`);

  await tap(action(question, 'confirm_dup')!);
  assert.equal(status(second), 'synced');
  assert.equal(iiko.drafts.length, 1);
});

test('declining a possible duplicate brings the card buttons back', async t => {
  const { repo, iiko, workflow, save, tap, last, status } = setup(t);
  repo.updateInvoiceStatus(save({}, 40), 'synced', '0001');
  const second = save();
  await tap(`confirm:${second}:${workflow.getInvoiceCard(second)!.version}`);
  await tap(action(last('editMessageReplyMarkup').reply_markup, 'confirm_no')!);
  assert.equal(status(second), 'pending');
  assert.equal(iiko.drafts.length, 0);
  const markup = last('editMessageReplyMarkup').reply_markup;
  assert.ok(action(markup, 'confirm'));
  assert.ok(action(markup, 'reject'));
});

test('the duplicate confirmation is refused when the invoice changed after the question', async t => {
  const { repo, iiko, workflow, save, tap, last, status } = setup(t);
  repo.updateInvoiceStatus(save({}, 40), 'synced', '0001');
  const second = save();
  await tap(`confirm:${second}:${workflow.getInvoiceCard(second)!.version}`);
  const confirmed = action(last('editMessageReplyMarkup').reply_markup, 'confirm_dup')!;
  workflow.applyTextEdit(second, '1: 1 * 101');
  await tap(confirmed);
  assert.equal(status(second), 'pending');
  assert.equal(iiko.drafts.length, 0);
});

test('of two similar unsent invoices only the second one sent needs a confirmation', async t => {
  const { iiko, workflow, save, tap, last, status } = setup(t);
  const [first, second] = [save({}, 40), save()];
  await tap(`confirm:${first}:${workflow.getInvoiceCard(first)!.version}`, 40);
  assert.equal(status(first), 'synced', 'nothing similar is in iiko yet');
  await tap(`confirm:${second}:${workflow.getInvoiceCard(second)!.version}`);
  assert.equal(status(second), 'pending');
  assert.match(last('answerCallbackQuery').text, new RegExp(`#${first}`));
  assert.equal(iiko.drafts.length, 1);
});

test('a similar invoice waiting in the send queue counts as sent', async t => {
  const { workflow, save, tap, last, status } = setup(t);
  const [first, second] = [save({}, 40), save()];
  workflow.sendQueue.add(first, workflow.getInvoiceCard(first)!.version);
  await tap(`confirm:${second}:${workflow.getInvoiceCard(second)!.version}`);
  assert.equal(status(second), 'pending');
  assert.match(last('answerCallbackQuery').text, new RegExp(`#${first}.*в очереди`));
});

test('an ordinary invoice is sent with one press', async t => {
  const { iiko, workflow, save, tap, status } = setup(t);
  const id = save();
  await tap(`confirm:${id}:${workflow.getInvoiceCard(id)!.version}`);
  assert.equal(status(id), 'synced');
  assert.equal(iiko.drafts.length, 1);
});

// --- Returning a rejected invoice ----------------------------------------------

test('a rejected invoice can be returned to work from its card', async t => {
  const { workflow, save, tap, last, status } = setup(t);
  const id = save();
  await tap(`reject:${id}`);
  assert.doesNotMatch(last('answerCallbackQuery').text, /нельзя/);
  await tap(`reject_yes:${id}`);
  const restore = action(last('editMessageText').reply_markup, 'restore');
  assert.equal(restore, `restore:${id}`);
  await tap(restore!);
  assert.equal(status(id), 'pending');
  const card = last('editMessageText');
  assert.doesNotMatch(card.text, /отклонена/i);
  assert.equal(action(card.reply_markup, 'confirm'), `confirm:${id}:${workflow.getInvoiceCard(id)!.version}`);
});

test('/invoice opens a rejected invoice with the button that returns it', async t => {
  const { workflow, save, say, last } = setup(t);
  const id = save();
  workflow.rejectInvoice(id);
  await say(`/invoice ${id}`);
  assert.equal(action(last('sendMessage').reply_markup, 'restore'), `restore:${id}`);
});

test('a sheet merged into another invoice cannot be returned: its lines are already there', async t => {
  const { workflow, save, say, tap, last, status } = setup(t);
  const [target, sheet] = [save({}, 40), save({ items: [{ name: 'Мясо', qty: 1, price: 200, sum: 200, unit: 'кг' }] })];
  assert.equal(workflow.mergeInvoices(target, sheet).success, true);
  await say(`/invoice ${sheet}`);
  assert.equal(action(last('sendMessage').reply_markup, 'restore'), undefined);
  await tap(`restore:${sheet}`);
  assert.equal(status(sheet), 'rejected');
  assert.match(last('answerCallbackQuery').text, new RegExp(`#${target}`));
});

test('returning never reopens an invoice that is not rejected', t => {
  const { repo, workflow, save, status } = setup(t);
  const id = save();
  repo.updateInvoiceStatus(id, 'synced', '0001');
  assert.equal(workflow.restoreInvoice(id).success, false);
  assert.equal(status(id), 'synced');
  assert.equal(workflow.restoreInvoice(999).success, false);
});

const botToken = 'test-chat-actions-token';
function signedHeaders(): Record<string, string> {
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 123 }) });
  params.set('hash', createHmac('sha256', secret)
    .update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  return { 'Content-Type': 'application/json', Authorization: `tma ${params}` };
}

test('the Mini App returns a rejected invoice and tells the chat', async t => {
  const { workflow, save, status } = setup(t);
  const id = save();
  workflow.rejectInvoice(id);
  const restored: number[] = [];
  const request = webAppFetch(createWebAppRequestHandler(workflow, {
    botToken, allowedUserIds: [123], onInvoiceRestored: invoiceId => { restored.push(invoiceId); }
  }));
  const post = (headers: Record<string, string> = {}) => request(`/api/invoice/${id}/restore`, { method: 'POST', headers });
  assert.equal((await post()).status, 401);
  assert.equal(status(id), 'rejected');
  const headers = signedHeaders();
  assert.equal((await post(headers)).status, 200);
  assert.equal(status(id), 'pending');
  assert.deepEqual(restored, [id]);
  assert.equal((await post(headers)).status, 409, 'a second press changes nothing');
});

test('the Mini App API holds a possible duplicate until it is accepted explicitly', async t => {
  const { repo, iiko, workflow, save, status } = setup(t);
  const first = save({}, 40);
  repo.updateInvoiceStatus(first, 'synced', '0001');
  const second = save();
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken, allowedUserIds: [123] }));
  const confirm = (extra: object = {}) => request(`/api/invoice/${second}/confirm`, {
    method: 'POST', headers: signedHeaders(),
    body: JSON.stringify({ version: workflow.getInvoiceCard(second)!.version, reviewedItems: [0], ...extra })
  });
  const held = await confirm();
  assert.equal(held.status, 409);
  assert.equal((await held.json() as { duplicateOf?: number }).duplicateOf, first);
  assert.equal(status(second), 'pending');
  assert.equal(iiko.drafts.length, 0);
  assert.equal((await confirm({ duplicateAccepted: true })).status, 200);
  assert.equal(status(second), 'synced');
});
