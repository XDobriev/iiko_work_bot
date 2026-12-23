import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { GeminiInvoiceRecognizer } from '../src/gemini/recognizer.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData } from '../src/types/index.js';

const from = { id: config.telegram.allowedUserIds[0] ?? 123, is_bot: false, first_name: 'Сотрудник' };
const chat = { id: from.id, type: 'private' as const, first_name: from.first_name };
const botInfo = {
  id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false
} as const;
const invoice: InvoiceData = {
  date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
  items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
};

function setup() {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const recognizer = new GeminiInvoiceRecognizer();
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko: new InMemoryIikoTransport({ demo: true }) });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const calls: Array<{ method: string; payload: any }> = [];
  const telegram = { online: true, downloads: 0 };
  let messageId = 1000;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    if (method === 'getFile') {
      telegram.downloads++;
      if (!telegram.online) return { ok: false, error_code: 502, description: 'Bad Gateway' } as any;
      return { ok: true, result: { file_path: 'voice/fixture.ogg' } } as any;
    }
    return { ok: true, result: { message_id: ++messageId } } as any;
  });
  let update = 0;
  const voice = (message_id: number) => bot.handleUpdate({ update_id: ++update, message: { message_id, date: 0, from, chat,
    voice: { duration: 1, file_id: `voice-${message_id}`, file_unique_id: `v${message_id}` } } });
  const say = (text: string) => bot.handleUpdate({ update_id: ++update, message: { message_id: 500 + update, date: 0, from, chat, text,
    ...(text.startsWith('/') ? { entities: [{ type: 'bot_command' as const, offset: 0, length: text.length }] } : {}) } });
  const press = (data: string, message_id = 900) => bot.handleUpdate({ update_id: ++update, callback_query: {
    id: `cb-${update}`, from, chat_instance: 'test', data,
    message: { message_id, date: 0, from: botInfo, chat, text: 'Сообщение' } } });
  const saveSession = (invoiceId: number) =>
    workflow.editSessions.save(from.id, { invoiceId, cardMessageId: 50, chatId: chat.id });
  const ageSession = (minutes: number) =>
    db.prepare("UPDATE bot_edit_sessions SET updated_at = datetime('now', 'localtime', ?)").run(`-${minutes} minutes`);
  return { db, repo, workflow, recognizer, bot, calls, telegram, voice, say, press, saveSession, ageSession };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>(resolve => { setImmediate(resolve); }); };
const buttons = (payload: any): Array<{ text: string; callback_data?: string }> => (payload?.reply_markup?.inline_keyboard ?? []).flat();

test('an edit session left open for more than 30 minutes no longer takes new messages', () => {
  const { repo, workflow, saveSession, ageSession } = setup();
  const { invoiceId } = repo.saveInvoice(invoice, { chatId: chat.id, userId: from.id });
  saveSession(invoiceId);
  ageSession(29);
  assert.equal(workflow.resolveEditTarget({ userId: from.id, chatId: chat.id }), invoiceId);
  ageSession(31);
  assert.equal(workflow.resolveEditTarget({ userId: from.id, chatId: chat.id }), null);
});

test('using an edit session keeps it open', () => {
  const { repo, db, workflow, saveSession, ageSession } = setup();
  const { invoiceId } = repo.saveInvoice(invoice, { chatId: chat.id, userId: from.id });
  saveSession(invoiceId);
  ageSession(25);
  workflow.resolveEditTarget({ userId: from.id, chatId: chat.id });
  const { age } = db.prepare("SELECT (julianday('now', 'localtime') - julianday(updated_at)) * 1440 AS age FROM bot_edit_sessions").get() as { age: number };
  assert.ok(age < 1, `session age is ${age} minutes`);
});

test('an edit session of an invoice that can no longer be edited does not take new messages', () => {
  for (const status of ['synced', 'rejected', 'needs_review'] as const) {
    const { repo, workflow, saveSession } = setup();
    const { invoiceId } = repo.saveInvoice(invoice, { chatId: chat.id, userId: from.id });
    saveSession(invoiceId);
    repo.updateInvoiceStatus(invoiceId, status);
    assert.equal(workflow.resolveEditTarget({ userId: from.id, chatId: chat.id }), null, status);
  }
});

test('a voice message after an abandoned edit becomes a new invoice', async t => {
  const { repo, recognizer, bot, voice, saveSession, ageSession } = setup();
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  t.mock.method(recognizer, 'recognizeVoice', async () => ({ ...invoice, supplier: 'Бойня' }));
  const edit = t.mock.method(recognizer, 'recognizeVoiceEdit', async () => { throw new Error('must not edit the old invoice'); });
  const { invoiceId } = repo.saveInvoice(invoice, { chatId: chat.id, userId: from.id });
  saveSession(invoiceId);
  ageSession(60);

  await voice(7);
  await bot.resumePendingInvoices();
  assert.equal(edit.mock.callCount(), 0);
  assert.equal(repo.getInvoice(invoiceId)?.data.supplier, 'Ферма');
  const created = repo.findInvoiceByTelegramInput(chat.id, 7);
  assert.equal(created && repo.getInvoice(created.id)?.data.supplier, 'Бойня');
});

test('a voice edit says which invoice it is about to change', async t => {
  const { repo, recognizer, voice, saveSession, calls } = setup();
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  t.mock.method(recognizer, 'recognizeVoiceEdit', async () => ({ data: { ...invoice, supplier: 'Бойня' }, summary: 'поставщик' }));
  const { invoiceId } = repo.saveInvoice(invoice, { chatId: chat.id, userId: from.id });
  saveSession(invoiceId);
  await voice(7);
  const first = calls.find(call => call.method === 'sendMessage')!.payload.text as string;
  assert.match(first, new RegExp(`#${invoiceId}\\b`));
  assert.match(first, /\/new/);
});

test('a lasting failure is retried after 1, 5 and 15 minutes and then offers a retry button', async t => {
  const { repo, recognizer, telegram, calls, voice, press } = setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  t.mock.method(recognizer, 'recognizeVoice', async () => invoice);
  telegram.online = false;

  await voice(7);
  await settle();
  assert.equal(telegram.downloads, 1);
  const lastText = () => calls.filter(call => call.method === 'editMessageText').at(-1)!.payload;
  assert.match(lastText().text, /повторит через 1 мин/);
  assert.deepEqual(buttons(lastText()), []);
  for (const [index, minutes] of [1, 5, 15].entries()) {
    t.mock.timers.tick(minutes * 60_000);
    await settle();
    assert.equal(telegram.downloads, index + 2, `attempt after ${minutes} min`);
  }
  // One status message is reused by all attempts.
  assert.equal(calls.filter(call => call.method === 'sendMessage').length, 1);
  const retry = buttons(lastText()).find(button => button.text === 'Повторить');
  assert.ok(retry?.callback_data, 'the last failure offers a retry');
  t.mock.timers.tick(60 * 60_000);
  await settle();
  assert.equal(telegram.downloads, 4, 'no endless retries');

  telegram.online = true;
  await press(retry.callback_data, lastText().message_id);
  await settle();
  assert.ok(repo.findInvoiceByTelegramInput(chat.id, 7));
  assert.deepEqual(repo.telegramInputs.pending(), []);

  await press(retry.callback_data, 900);
  assert.match(calls.filter(call => call.method === 'answerCallbackQuery').at(-1)!.payload.text, /нет в очереди/);
  assert.equal(telegram.downloads, 5);
});

test('/work offers to retry files that are waiting after a failure', async t => {
  const { repo, recognizer, telegram, calls, voice, say, press } = setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  t.mock.method(recognizer, 'recognizeVoice', async () => invoice);
  telegram.online = false;
  await voice(7);
  await settle();

  await say('/work');
  const work = calls.filter(call => call.method === 'sendMessage').at(-1)!.payload;
  const retry = buttons(work).find(button => button.text === 'Повторить распознавание');
  assert.ok(retry?.callback_data);

  telegram.online = true;
  await press(retry.callback_data);
  await settle();
  assert.ok(repo.findInvoiceByTelegramInput(chat.id, 7));
  await say('/work');
  assert.ok(!buttons(calls.filter(call => call.method === 'sendMessage').at(-1)!.payload)
    .some(button => button.text === 'Повторить распознавание'));
});

test('a retry button does not start files of another chat', async () => {
  const { repo, telegram, calls, press } = setup();
  const input = repo.telegramInputs.add({ type: 'voice', chatId: -500, userId: from.id, messageId: 7, fileId: 'voice' });
  await press(`retry_input:${input.id}`);
  await settle();
  assert.equal(telegram.downloads, 0);
  assert.match(calls.filter(call => call.method === 'answerCallbackQuery').at(-1)!.payload.text, /нет в очереди/);
});
