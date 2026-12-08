import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { GeminiInvoiceRecognizer, type InvoiceRecognizer } from '../src/gemini/recognizer.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';

const user = { id: 123, is_bot: false, first_name: 'Сотрудник' };
const privateChat = { id: user.id, type: 'private' as const, first_name: user.first_name };
const groupChat = { id: -1001, type: 'group' as const, title: 'Закупки' };
const botInfo = {
  id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false
} as const;

function setup(recognizer?: InvoiceRecognizer) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko: new InMemoryIikoTransport({ demo: true }) });
  const { invoiceId } = repo.saveInvoice({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, warehouse: 'kitchen' }]
  });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  return { bot, repo, workflow, invoiceId };
}

test('Telegram lets staff reopen a saved invoice after delivery fails', async t => {
  const { bot, repo, invoiceId } = setup();
  const staff = config.telegram.allowedUserIds[0] ?? user.id;
  const from = { ...user, id: staff };
  const chat = { ...privateChat, id: staff };
  const replies: Array<{ text: string; reply_markup?: { inline_keyboard: Array<Array<{ callback_data?: string }>> } }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage') replies.push(payload as typeof replies[number]);
    return { ok: true, result: { message_id: 50 + replies.length } } as any;
  });
  const open = async (target: typeof chat | typeof groupChat, text: string, updateId: number) => {
    await bot.handleUpdate({
      update_id: updateId,
      message: { message_id: updateId, date: 0, from, chat: target, text,
        entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] }
    });
  };

  await open(chat, `/invoice ${invoiceId}`, 1);
  assert.match(replies[0]?.text || '', new RegExp(`Накладная #${invoiceId}`));
  assert.ok(replies[0].reply_markup?.inline_keyboard.flat().some(button => button.callback_data?.startsWith(`confirm:${invoiceId}:`)));
  assert.equal(repo.getInvoice(invoiceId)?.invoice.card_message_id, 51);

  await open(groupChat, `/invoice ${invoiceId}`, 2);
  assert.match(replies[1]?.text || '', /в этом чате не найдена/i);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.card_message_id, 51);

  const reviewToken = repo.reserveForIiko(invoiceId, repo.getInvoice(invoiceId)?.invoice.raw_json);
  assert.ok(reviewToken);
  repo.updateInvoiceStatus(invoiceId, 'needs_review', '0009');
  await open(chat, `/invoice_${invoiceId}`, 3);
  assert.match(replies[2]?.text || '', /Проверьте черновик.*0009/s);
  const reviewButtons = replies[2].reply_markup?.inline_keyboard.flat();
  assert.deepEqual(reviewButtons?.map(button => button.callback_data),
    [`retry_reviewed:${invoiceId}:${reviewToken}`, `review_found:${invoiceId}:${reviewToken}`]);
  await bot.handleUpdate({
    update_id: 4,
    callback_query: {
      id: 'checked', from, chat_instance: 'private', data: reviewButtons![0].callback_data!,
      message: { message_id: 53, date: 0, chat, text: 'Проверьте черновик', from: botInfo }
    }
  });
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, null);

  repo.updateInvoiceStatus(invoiceId, 'rejected');
  await open(chat, `/invoice_${invoiceId}`, 5);
  assert.match(replies[3]?.text || '', /Отклонена/);
  assert.ok(!replies[3].reply_markup?.inline_keyboard.flat().some(button => button.callback_data === `confirm:${invoiceId}`));
});

test('Telegram refuses to delete a different line when the picker is older than the invoice', async () => {
  const { bot, repo, workflow, invoiceId } = setup();
  const first = repo.getInvoiceData(invoiceId)!;
  workflow.applyDataEdit(invoiceId, {
    ...first,
    items: [...first.items, { name: 'Картофель', qty: 1, price: 90, sum: 90 }]
  });
  const answers: string[] = [];
  let buttons: Array<{ callback_data?: string }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'answerCallbackQuery' && 'text' in payload && typeof payload.text === 'string') answers.push(payload.text);
    if (method === 'editMessageText') buttons = (payload as any).reply_markup?.inline_keyboard.flat() || [];
    return { ok: true, result: true } as any;
  });
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const click = async (data: string, updateId: number) => {
    await bot.handleUpdate({
      update_id: updateId,
      callback_query: {
        id: String(updateId), from, chat_instance: 'test', data,
        message: { message_id: 50, date: 0, chat: { ...privateChat, id: from.id }, text: 'Правка', from: botInfo }
      }
    });
  };

  await click(`del_picker:${invoiceId}`, 1);
  const staleButton = buttons.find(button => button.callback_data?.startsWith('del_item:'))!;
  assert.ok(staleButton);
  workflow.deleteItem(invoiceId, 0);
  await click(staleButton.callback_data!, 2);
  assert.deepEqual(repo.getInvoiceData(invoiceId)?.items.map(item => item.name), ['Картофель']);
  assert.match(answers.at(-1) || '', /список устарел/i);

  await click(`del_picker:${invoiceId}`, 3);
  await click(buttons.find(button => button.callback_data?.startsWith('del_item:'))!.callback_data!, 4);
  assert.deepEqual(repo.getInvoiceData(invoiceId)?.items, []);
});

test('Telegram saves a found draft number from the review reply', async () => {
  const { bot, repo, workflow, invoiceId } = setup();
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const token = repo.reserveForIiko(invoiceId, repo.getInvoice(invoiceId)?.invoice.raw_json);
  assert.ok(token);
  workflow.updateInvoiceTelegramMessage(invoiceId, chat.id, 49);
  let promptText = '';
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage' && 'text' in payload && /Ответьте на это сообщение/.test(String(payload.text))) {
      promptText = String(payload.text);
    }
    return { ok: true, result: { message_id: 50 } } as any;
  });
  await bot.handleUpdate({
    update_id: 1,
    callback_query: {
      id: 'found', from, chat_instance: 'private', data: `review_found:${invoiceId}:${token}`,
      message: { message_id: 49, date: 0, chat, text: 'Проверьте черновик', from: botInfo }
    }
  });
  assert.match(promptText, /номером черновика/);
  await bot.handleUpdate({
    update_id: 2,
    message: { message_id: 51, date: 0, from, chat, text: '№ 0009',
      reply_to_message: { message_id: 50, date: 0, from: botInfo, chat, text: promptText, reply_to_message: undefined } }
  });
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, '0009');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
});

test('Telegram asks for a fresh confirmation if the invoice changed after the card was sent', async () => {
  const { bot, repo, workflow, invoiceId } = setup();
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  let confirmData: string | undefined;
  const answers: string[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage') {
      const buttons = (payload as any).reply_markup?.inline_keyboard.flat() || [];
      confirmData = buttons.find((button: any) => button.callback_data?.startsWith('confirm:'))?.callback_data || confirmData;
    }
    if (method === 'answerCallbackQuery' && 'text' in payload && typeof payload.text === 'string') answers.push(payload.text);
    return { ok: true, result: { message_id: 50 } } as any;
  });
  await bot.handleUpdate({
    update_id: 1,
    message: { message_id: 1, date: 0, from, chat, text: `/invoice ${invoiceId}`,
      entities: [{ type: 'bot_command', offset: 0, length: 8 }] }
  });
  assert.ok(confirmData);
  assert.equal(workflow.applyTextEdit(invoiceId, '1: 2 * 100').success, true);
  await bot.handleUpdate({
    update_id: 2,
    callback_query: {
      id: 'confirm-stale', from, chat_instance: 'private', data: confirmData,
      message: { message_id: 50, date: 0, chat, text: 'Накладная', from: botInfo }
    }
  });
  assert.match(answers[0] || '', /накладная изменилась/i);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});

test('Telegram onboarding, reports, model overview and access control work through commands', async t => {
  const previous = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [user.id];
  t.after(() => { config.telegram.allowedUserIds = previous; });
  const { bot } = setup();
  const calls: Array<{ method: string; payload: Record<string, any> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: { message_id: 50 } } as any;
  });

  let updateId = 0;
  const command = async (text: string, from = user) => {
    await bot.handleUpdate({
      update_id: ++updateId,
      message: { message_id: updateId, date: 0, from, chat: { ...privateChat, id: from.id }, text,
        entities: [{ type: 'bot_command', offset: 0, length: text.length }] }
    });
    return calls.at(-1)!;
  };

  assert.match((await command('/start')).payload.text, /создаст черновик/);
  assert.match((await command('/help')).payload.text, /Голосовые сообщения/);
  assert.match((await command('/today')).payload.text, /Общая сумма закупок/);
  assert.match((await command('/history')).payload.text, /Ферма/);
  assert.match((await command('/models')).payload.reply_markup.inline_keyboard[0][0].callback_data, /check_models/);
  assert.equal((await command('/export')).method, 'sendDocument');
  const guest = { ...user, id: 456 };
  assert.match((await command('/history', guest)).payload.text, /Доступ ограничен/);
  assert.match((await command('/id', guest)).payload.text, /<code>456<\/code>/);
});

test('Telegram opens Mini App in private chat and uses chat editing in the group', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('External requests are disabled'); });
  const original = { ...config.webapp };
  Object.assign(config.webapp, { enabled: true, url: 'https://webapp.test' });
  t.after(() => Object.assign(config.webapp, original));
  const previous = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [user.id];
  t.after(() => { config.telegram.allowedUserIds = previous; });
  const { bot, workflow, invoiceId } = setup();
  const calls: Array<{ method: string; payload: Record<string, any> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: { message_id: 50 } } as any;
  });

  for (const chat of [privateChat, groupChat]) {
    await bot.handleUpdate({
      update_id: chat === privateChat ? 1 : 2,
      message: { message_id: 1, date: 0, from: user, chat, text: '/app',
        entities: [{ type: 'bot_command', offset: 0, length: 4 }] }
    });
  }
  const [direct, group] = calls.filter(call => call.method === 'sendMessage');
  assert.equal(direct.payload.reply_markup.inline_keyboard[0][0].web_app.url, 'https://webapp.test');
  assert.match(group.payload.text, /личном чате/i);
  assert.equal(group.payload.reply_markup, undefined);

  workflow.updateInvoiceTelegramMessage(invoiceId, groupChat.id, 50);
  await bot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: 'group-toggle', from: user, chat_instance: 'group', data: `toggle_wh:${invoiceId}`,
      message: { message_id: 50, date: 0, chat: groupChat, text: 'Накладная', from: botInfo }
    }
  });
  const card = calls.find(call => call.method === 'editMessageText');
  const buttons = card?.payload.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some((button: any) => button.callback_data === `edit:${invoiceId}`));
  assert.ok(buttons.every((button: any) => !('web_app' in button)));
});

test('Telegram session handles edit, undo, finish, warehouse switch and rejection', async () => {
  const { bot, repo, workflow, invoiceId } = setup();
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  workflow.updateInvoiceTelegramMessage(invoiceId, chat.id, 50);
  bot.api.config.use(async () => ({ ok: true, result: { message_id: 51 } }) as any);
  let updateId = 0;
  const click = async (action: string, messageId = 50) => {
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId), from, chat_instance: 'private', data: `${action}:${invoiceId}`,
        message: { message_id: messageId, date: 0, chat, text: 'Накладная', from: botInfo }
      }
    });
  };

  await click('edit');
  assert.equal(workflow.getEditSession(from.id)?.invoiceId, invoiceId);
  await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 52, date: 0, from, chat, text: '1: 2 * 75' } });
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].sum, 150);
  await click('undo', 51);
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].sum, 100);
  await click('finish_edit', 51);
  assert.equal(workflow.getEditSession(from.id), null);
  await click('toggle_wh');
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].warehouse, 'household');
  await click('reject');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'rejected');
});

test('Telegram confirms a voice edit even when the progress message cannot be deleted', async t => {
  const previous = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [user.id];
  t.after(() => { config.telegram.allowedUserIds = previous; });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  const recognizer = new GeminiInvoiceRecognizer();
  t.mock.method(recognizer, 'recognizeVoiceEdit', async (invoice: Parameters<InvoiceRecognizer['recognizeVoiceEdit']>[0]) => ({
    data: { ...invoice, supplier: 'Новый поставщик' }, summary: 'Поставщик изменён'
  }));
  const { bot, repo, workflow, invoiceId } = setup(recognizer);
  workflow.updateInvoiceTelegramMessage(invoiceId, privateChat.id, 50);
  workflow.saveEditSession(user.id, { invoiceId, cardMessageId: 50, chatId: privateChat.id });
  const calls: Array<{ method: string; payload: Record<string, any> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    if (method === 'deleteMessage') throw new Error('message cannot be deleted');
    const result = method === 'getFile' ? { file_path: 'voice/test.ogg' } : { message_id: 51 };
    return { ok: true, result } as any;
  });
  await bot.handleUpdate({
    update_id: 1,
    message: { message_id: 5, date: 0, from: user, chat: privateChat,
      voice: { duration: 1, file_id: 'audio', file_unique_id: 'test-audio' } }
  });

  assert.equal(repo.getInvoiceData(invoiceId)?.supplier, 'Новый поставщик');
  assert.ok(calls.some(call => call.method === 'editMessageText' && call.payload.message_id === 50));
  assert.ok(calls.some(call => call.method === 'sendMessage' && /Карточка накладной.*обновлена/.test(call.payload.text)));
});

test('Telegram retries delivery of the saved card without recognizing a repeated photo again', async t => {
  const recognizer = new GeminiInvoiceRecognizer();
  const recognize = t.mock.method(recognizer, 'recognize', async () => ({
    date: '08.12.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100 }]
  }));
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  const { bot, repo, workflow, invoiceId } = setup(recognizer);
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  workflow.saveEditSession(from.id, { invoiceId, cardMessageId: 50, chatId: groupChat.id });
  let cards = 0;
  const photos: unknown[] = [];
  let latestCardButtons: Array<{ callback_data?: string }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage' && 'text' in payload && /Накладная #\d+<\/b>/.test(String(payload.text))) {
      if (++cards === 1) throw new Error('card delivery interrupted');
      latestCardButtons = (payload as any).reply_markup?.inline_keyboard.flat() || [];
    }
    if (method === 'sendPhoto' && 'photo' in payload) {
      photos.push(payload.photo);
      if (typeof payload.photo !== 'string') throw new Error('local photo upload interrupted');
    }
    const result = method === 'getFile' ? { file_path: 'photo/test.jpg' } : { message_id: 51 };
    return { ok: true, result } as any;
  });
  const message = {
    message_id: 5, date: 0, from, chat,
    photo: [{ file_id: 'photo', file_unique_id: 'test-photo', height: 100, width: 100 }]
  };
  await bot.handleUpdate({ update_id: 1, message });
  await bot.handleUpdate({ update_id: 2, message });

  assert.equal(recognize.mock.callCount(), 1);
  assert.equal(cards, 2);
  const saved = repo.getRecentInvoices().filter(invoice => invoice.telegram_message_id === message.message_id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].card_message_id, 51);
  assert.equal(workflow.getEditSession(from.id)?.invoiceId, invoiceId);

  await bot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: 'view-photo', from, chat_instance: 'private', data: `view_photo:${saved[0].id}`,
      message: { message_id: 51, date: 0, chat, text: 'Накладная', from: botInfo }
    }
  });
  assert.equal(photos.length, 2);
  assert.equal(photos.at(-1), 'photo');

  repo.updateInvoiceStatus(saved[0].id, 'synced', '0009');
  await bot.handleUpdate({
    update_id: 4,
    message: { message_id: 6, date: 0, from, chat, text: `/invoice ${saved[0].id}`,
      entities: [{ type: 'bot_command', offset: 0, length: 8 }] }
  });
  assert.deepEqual(latestCardButtons.map(button => button.callback_data), [`view_photo:${saved[0].id}`]);
});
