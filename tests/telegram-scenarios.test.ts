import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { GeminiInvoiceRecognizer, type InvoiceRecognizer } from '../src/gemini/recognizer.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData } from '../src/types/index.js';

const user = { id: 123, is_bot: false, first_name: 'Сотрудник' };
const privateChat = { id: user.id, type: 'private' as const, first_name: user.first_name };
const groupChat = { id: -1001, type: 'group' as const, title: 'Закупки' };
const botInfo = {
  id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false
} as const;

function setup(recognizer?: InvoiceRecognizer, repo = new InvoicesRepository(getDatabase(':memory:'))) {
  const iiko = new InMemoryIikoTransport({ demo: true });
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, warehouse: 'kitchen' }]
  });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  return { bot, repo, workflow, invoiceId, iiko };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test('Telegram offers active containers and rechecks the chosen conversion', async () => {
  const { bot, repo, iiko } = setup();
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const product = { id: 'cream', name: 'Сметана', unit: 'кг', containers: [{ id: 'bucket', name: 'Ведро', count: 2.5 }] };
  iiko.setProducts([product]);
  const { invoiceId } = repo.saveInvoice({
    date: '01.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 760,
    items: [{ name: 'Сметана', qty: 2, price: 380, sum: 760, unit: 'бан', iiko_product_id: product.id, iiko_product_name: product.name }]
  }, { userId: from.id, chatId: chat.id, cardMessageId: 50 });
  const messages: any[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage') messages.push(payload);
    return { ok: true, result: { message_id: 50 + messages.length } } as any;
  });
  const original = { message_id: 50, date: 0, from: botInfo, chat, text: `Накладная #${invoiceId}` };
  const choose = async (update: number, count: number) => {
    await bot.handleUpdate({ update_id: update, message: { date: 0, message_id: 200 + update, from, chat, text: 'тара 1', reply_to_message: original } });
    const option = messages.at(-1).reply_markup.inline_keyboard[0][0];
    assert.match(option.text, /Ведро.*кг/);
    product.containers[0].count = count;
    await bot.handleUpdate({ update_id: update + 1, callback_query: { id: String(update), from, chat_instance: 'test',
      data: option.callback_data, message: { ...original, message_id: 50 + messages.length } } });
  };
  await choose(1, 3);
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].unit, 'бан');
  product.containers[0].count = 2.5;
  await choose(3, 2.5);
  const row = repo.getInvoiceData(invoiceId)!.items[0];
  assert.deepEqual([row.qty, row.unit, row.price, row.sum, row.package_conversion?.containerId], [5, 'кг', 152, 760, 'bucket']);
  assert.equal(iiko.drafts.length, 0);
});

test('Telegram selects a catalog item, remembers a supplier package and forgets the factor independently', async t => {
  const { bot, repo, workflow, iiko } = setup();
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const photosDir = mkdtempSync(join(tmpdir(), 'iiko-telegram-packing-'));
  t.after(() => rmSync(photosDir, { recursive: true, force: true }));
  const data: InvoiceData = {
    date: '02.12.2026', supplier: 'Fast Food Market', warehouse: 'kitchen', total_written: 5200,
    items: [{ name: 'Филе кур. грудки охлажденное', qty: 1, unit: 'шт', price: 5200, sum: 5200 }]
  };
  const { invoiceId } = repo.saveInvoice(data, { userId: from.id, chatId: chat.id, cardMessageId: 50, recognitionSource: data });
  t.mock.method(iiko, 'getProducts', async () => [
    { id: 'chicken-fillet', name: '|Т| Куриное филе', unit: 'кг' },
    { id: 'fish-fillet', name: '|Т| Тунец филе', unit: 'кг' }
  ]);
  Object.assign(iiko, { getSuppliers: async () => [{ id: 'fast-food', name: data.supplier }] });

  const messages: Array<{ text: string; reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage') messages.push(payload as typeof messages[number]);
    return { ok: true, result: { message_id: 50 + messages.length } } as any;
  });
  const original = { message_id: 50, date: 0, from: botInfo, chat, text: `Накладная #${invoiceId}` };
  const send = async (text: string, update: number) => bot.handleUpdate({
    update_id: update, message: { message_id: 200 + update, from, date: 0, chat, text, reply_to_message: original }
  });
  const choose = async (data: string, messageId: number, update: number) => bot.handleUpdate({
    update_id: update, callback_query: { id: `choice-${update}`, from, chat_instance: 'test', data,
      message: { ...original, message_id: messageId } }
  });

  await send('запомнить товар 1: куриное филе', 1);
  const staleChoice = messages.at(-1)?.reply_markup?.inline_keyboard[0][0];
  assert.match(staleChoice?.text || '', /Куриное филе \(кг\)/);
  const staleMessageId = 50 + messages.length;
  assert.equal(workflow.applyTextEdit(invoiceId, 'дата: 03.12.2026').success, true);
  await choose(staleChoice!.callback_data, staleMessageId, 2);
  assert.match(messages.at(-1)?.text || '', /изменилась/i);
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].iiko_product_id, undefined);

  await send('запомнить товар 1: куриное филе', 3);
  const choice = messages.at(-1)!.reply_markup!.inline_keyboard[0][0];
  await choose(choice.callback_data, 50 + messages.length, 4);
  await send('запомнить фасовку 1: 1 коробка = 10 кг', 5);
  const saved = repo.getInvoiceData(invoiceId)?.items[0];
  assert.deepEqual([saved?.iiko_product_id, saved?.qty, saved?.unit, saved?.price, saved?.sum],
    ['chicken-fillet', 10, 'кг', 520, 5200]);
  await send('память 1', 6);
  assert.match(messages.at(-1)?.text || '', /1 шт = 10 кг/);
  assert.deepEqual(iiko.drafts, []);

  const newPhoto = new InvoiceWorkflow({ repo, iiko, photosDir, recognizer: {
    recognize: async () => structuredClone(data)
  } as InvoiceRecognizer });
  const next = await newPhoto.processPhotoInvoice({ photoBuffer: Buffer.from('new invoice') });
  assert.equal(next.data.items[0].qty, 10);
  const changedSupplier = newPhoto.applyTextEdit(next.invoiceId, 'поставщик: Другой');
  assert.deepEqual([changedSupplier.data?.items[0].qty, changedSupplier.data?.items[0].unit, changedSupplier.data?.items[0].iiko_product_id],
    [1, 'шт', undefined]);
  const synced = await newPhoto.processPhotoInvoice({ photoBuffer: Buffer.from('synced invoice') });
  assert.equal((await newPhoto.confirmAndSync(synced.invoiceId, synced.version)).success, true);
  assert.equal(repo.findProductMapping(data.items[0].name), null);
  await send('забыть фасовку 1', 7);
  const after = await newPhoto.processPhotoInvoice({ photoBuffer: Buffer.from('another invoice') });
  assert.deepEqual([after.data.items[0].iiko_product_id, after.data.items[0].qty], ['chicken-fillet', 1]);
});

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
    ['retry_reviewed', 'review_found', 'find_draft'].map(action => `${action}:${invoiceId}:${reviewToken}`));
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
  let asked: any;
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage' && 'text' in payload && /Ответьте на это сообщение/.test(String(payload.text))) {
      promptText = String(payload.text);
    }
    if (method === 'sendMessage') asked = payload;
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
  // iiko has no such document, so the number is saved only after a second look.
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'needs_review');
  await bot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: 'anyway', from, chat_instance: 'private', data: asked.reply_markup.inline_keyboard[0][0].callback_data,
      message: { message_id: 52, date: 0, chat, text: asked.text, from: botInfo }
    }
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
  const { bot, repo } = setup();
  repo.saveInvoice({ ...intakeInvoice, supplier: 'Ферма этого чата' }, { chatId: user.id });
  for (let i = 0; i < 10; i++) {
    repo.saveInvoice({ ...intakeInvoice, supplier: 'Чужой чат' }, { chatId: groupChat.id });
  }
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

  const start = await command('/start');
  assert.match(start.payload.text, /создаст черновик/);
  assert.deepEqual(start.payload.reply_markup.inline_keyboard.flat().map((button: any) => button.callback_data),
    ['new_invoice', 'work_open']);
  assert.match((await command('/help')).payload.text, /наговорите накладную голосом/);
  assert.match((await command('/today')).payload.text, /Общая сумма закупок/);
  const history = await command('/history');
  assert.match(history.payload.text, /Ферма этого чата/);
  assert.doesNotMatch(history.payload.text, /Чужой чат/);
  assert.match((await command('/models')).payload.reply_markup.inline_keyboard[0][0].callback_data, /check_models/);
  assert.equal((await command('/export')).method, 'sendDocument');
  const guest = { ...user, id: 456 };
  assert.match((await command('/history', guest)).payload.text, /Доступ ограничен/);
  assert.match((await command('/id', guest)).payload.text, /<code>456<\/code>/);
});

test('Telegram lists unfinished invoices from the current chat, opens cards and pages older work', async () => {
  const { bot, repo } = setup();
  const { invoiceId: needsReview } = repo.saveInvoice({ ...intakeInvoice, supplier: 'На проверке' },
    { chatId: groupChat.id, messageId: 20 });
  repo.updateInvoiceStatus(needsReview, 'needs_review', '0017');
  const other = repo.saveInvoice({ ...intakeInvoice, supplier: 'Чужой чат' }, { chatId: privateChat.id }).invoiceId;
  const done = repo.saveInvoice({ ...intakeInvoice, supplier: 'Готовая накладная' }, { chatId: groupChat.id }).invoiceId;
  repo.updateInvoiceStatus(done, 'synced', '0018');
  const drafts = Array.from({ length: 9 }, (_, i) => repo.saveInvoice({ ...intakeInvoice, supplier: `Поставка ${i}` },
    { chatId: groupChat.id }).invoiceId);
  repo.telegramInputs.add({ type: 'photo', chatId: groupChat.id, messageId: 20, fileId: 'already saved' });
  repo.telegramInputs.add({ type: 'voice', chatId: groupChat.id, messageId: 21, fileId: 'queued' });
  repo.telegramInputs.add({ type: 'voice', chatId: privateChat.id, messageId: 22, fileId: 'other queued' });

  const messages: Array<{ text: string; reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage' || method === 'editMessageText') messages.push(payload as typeof messages[number]);
    return { ok: true, result: { message_id: 50 + messages.length } } as any;
  });
  await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 0, from: user, chat: groupChat, text: '/work',
    entities: [{ type: 'bot_command', offset: 0, length: 5 }] } });

  const buttons = messages[0]?.reply_markup?.inline_keyboard.flat() || [];
  assert.match(messages[0]?.text || '', /Файлов в очереди.*1/);
  assert.equal(buttons[0]?.callback_data, `work_invoice:${needsReview}`);
  assert.match(buttons[0]?.text || '', /Проверить в iiko/);
  assert.ok(buttons.some(button => button.callback_data === `work_invoice:${drafts.at(-1)}`));
  assert.ok(buttons.every(button => ![other, done].some(id => button.callback_data === `work_invoice:${id}`)));
  assert.ok(buttons.some(button => button.callback_data === 'work_page:1'));

  const click = async (data: string, updateId: number) => bot.handleUpdate({ update_id: updateId, callback_query: {
    id: `work-${updateId}`, from: user, chat_instance: 'group', data,
    message: { message_id: 51, date: 0, from: botInfo, chat: groupChat, text: 'Накладные в работе' }
  } });
  await click('work_page:1', 2);
  assert.ok(messages.at(-1)?.reply_markup?.inline_keyboard.flat().some(button => button.callback_data === `work_invoice:${drafts[0]}`));
  await click(`work_invoice:${needsReview}`, 3);
  assert.match(messages.at(-1)?.text || '', /Проверьте черновик.*0017/s);
  await click(`work_invoice:${other}`, 4);
  assert.match(messages.at(-1)?.text || '', /в этом чате не найдена/i);

  const recentOther = repo.saveInvoice({ ...intakeInvoice, supplier: 'Другая поставка' }, { chatId: privateChat.id }).invoiceId;
  const recentDraft = drafts.at(-1)!;
  repo.updateInvoiceStatus(recentDraft, 'synced', '0019');
  await bot.handleUpdate({ update_id: 5, message: { message_id: 5, date: 0, from: user, chat: groupChat, text: '/history',
    entities: [{ type: 'bot_command', offset: 0, length: 8 }] } });
  assert.doesNotMatch(messages.at(-1)?.text || '', /\/invoice_\d+/);
  const historyButtons = messages.at(-1)?.reply_markup?.inline_keyboard.flat() || [];
  assert.ok(historyButtons.some(button => button.text === `#${recentDraft}` && button.callback_data === `work_invoice:${recentDraft}`));
  assert.ok(!historyButtons.some(button => button.callback_data === `work_invoice:${recentOther}`));
  await click(`work_invoice:${recentDraft}`, 6);
  assert.match(messages.at(-1)?.text || '', /Документ в iiko.*0019/s);
});

test('Telegram opens a group invoice editor via a private button without requiring a typed command', async t => {
  const { bot, repo } = setup();
  t.mock.property(config.webapp, 'url', 'https://webapp.test');
  const invoiceId = repo.saveInvoice(intakeInvoice, { chatId: groupChat.id }).invoiceId;
  const messages: Array<{ chat_id: number; reply_markup?: { inline_keyboard: Array<Array<{
    text: string; callback_data?: string; web_app?: { url: string };
  }>> } }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage') messages.push(payload as typeof messages[number]);
    return { ok: true, result: { message_id: 50 + messages.length } } as any;
  });
  const click = async (data: string, chat: typeof groupChat | typeof privateChat, updateId: number) => bot.handleUpdate({
    update_id: updateId,
    callback_query: {
      id: `review-${updateId}`, from: user, chat_instance: 'group', data,
      message: { message_id: 50, date: 0, from: botInfo, chat, text: 'Накладная' }
    }
  });
  await click(`work_invoice:${invoiceId}`, groupChat, 1);
  assert.ok(messages[0]?.reply_markup?.inline_keyboard.flat().some(button =>
    button.text === 'Сверить и исправить' && button.callback_data === `open_editor:${invoiceId}`));
  await click(`open_editor:${invoiceId}`, privateChat, 2);
  assert.equal(messages.length, 1, 'cannot use another chat to request an editor link');
  await click(`open_editor:${invoiceId}`, groupChat, 3);
  assert.equal(messages[1]?.chat_id, user.id);
  const link = messages[1]?.reply_markup?.inline_keyboard[0][0]?.web_app?.url;
  assert.equal(link && new URL(link).searchParams.get('invoiceId'), String(invoiceId));
  assert.equal(repo.getInvoice(invoiceId)?.invoice.telegram_chat_id, groupChat.id);
});

test('Telegram starts a new invoice without carrying over the edit session in that chat', async () => {
  const { bot, workflow, invoiceId } = setup();
  const replies: string[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage' && 'text' in payload && typeof payload.text === 'string') replies.push(payload.text);
    return { ok: true, result: { message_id: 50 + replies.length } } as any;
  });
  workflow.editSessions.save(user.id, { invoiceId, cardMessageId: 50, chatId: groupChat.id });
  await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 0, from: user, chat: privateChat, text: '/new',
    entities: [{ type: 'bot_command', offset: 0, length: 4 }] } });
  assert.equal(workflow.editSessions.get(user.id)?.chatId, groupChat.id);
  assert.match(replies.at(-1) || '', /Отправьте фото.*голосом/s);

  await bot.handleUpdate({ update_id: 2, callback_query: { id: 'new-invoice', from: user, chat_instance: 'group',
    data: 'new_invoice', message: { message_id: 51, date: 0, from: botInfo, chat: groupChat, text: 'Начало работы' }
  } });
  assert.equal(workflow.editSessions.get(user.id), null);
  assert.match(replies.at(-1) || '', /Отправьте фото.*голосом/s);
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
  const sentMessages = calls.filter(call => call.method === 'sendMessage');
  const direct = sentMessages[0];
  const groupDm = sentMessages[1];
  const group = sentMessages[2];
  assert.equal(direct.payload.reply_markup.inline_keyboard[0][0].web_app.url, 'https://webapp.test');
  assert.equal(groupDm.payload.chat_id, user.id);
  assert.equal(groupDm.payload.reply_markup.inline_keyboard[0][0].web_app.url, 'https://webapp.test');
  assert.equal(group.payload.chat_id, groupChat.id);
  assert.match(group.payload.text, /личный чат/i);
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
  assert.equal(workflow.editSessions.get(from.id)?.invoiceId, invoiceId);
  await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 52, date: 0, from, chat, text: '1: 2 * 75' } });
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].sum, 150);
  await click('undo', 51);
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].sum, 100);
  await click('finish_edit', 51);
  assert.equal(workflow.editSessions.get(from.id), null);
  await click('toggle_wh');
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].warehouse, 'household');
  await click('reject');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending', 'the first tap only asks');
  await click('reject_yes');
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
  workflow.editSessions.save(user.id, { invoiceId, cardMessageId: 50, chatId: privateChat.id });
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
  workflow.editSessions.save(from.id, { invoiceId, cardMessageId: 50, chatId: groupChat.id });
  let cards = 0;
  const firstCard = gate();
  const failFirstCard = gate();
  const photos: unknown[] = [];
  let latestCardButtons: Array<{ callback_data?: string }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage' && 'text' in payload && /Накладная #\d+<\/b>/.test(String(payload.text))) {
      if (++cards === 1) {
        firstCard.release();
        await failFirstCard.promise;
        throw new Error('card delivery interrupted');
      }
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
  await firstCard.promise;
  const firstAttempt = bot.resumePendingInvoices();
  failFirstCard.release();
  await firstAttempt;
  assert.equal(cards, 1);
  assert.equal(repo.telegramInputs.pending().length, 1);
  await bot.handleUpdate({ update_id: 2, message });
  await bot.resumePendingInvoices();

  assert.equal(recognize.mock.callCount(), 1);
  assert.equal(cards, 2);
  const saved = repo.getRecentInvoices().filter(invoice => invoice.telegram_message_id === message.message_id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].card_message_id, 51);
  assert.deepEqual(repo.telegramInputs.pending(), []);
  assert.equal(workflow.editSessions.get(from.id)?.invoiceId, invoiceId);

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

const intakeInvoice = {
  date: '08.12.2026', supplier: 'Овощи', warehouse: 'kitchen' as const, total_written: null,
  items: [{ name: 'Лук', qty: 1, price: 100, sum: 100 }]
};

test('Telegram handles commands and accepts distinct invoices while the first photo is still downloading', async t => {
  const recognizer = new GeminiInvoiceRecognizer();
  const photoRecognition = t.mock.method(recognizer, 'recognize', async () => intakeInvoice);
  const voiceRecognition = t.mock.method(recognizer, 'recognizeVoice', async () => intakeInvoice);
  const { bot, repo, iiko } = setup(recognizer);
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const photo = { message_id: 5, date: 0, from, chat,
    photo: [{ file_id: 'photo', file_unique_id: 'unique-photo', width: 100, height: 100 }] };
  const voice = { message_id: 6, date: 0, from, chat,
    voice: { duration: 1, file_id: 'voice', file_unique_id: 'unique-voice' } };
  const fileRequests: unknown[] = [];
  const replies: string[] = [];
  const confirmations: Array<{ data: string; messageId: number }> = [];
  const download = gate();
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'getFile' && 'file_id' in payload) {
      fileRequests.push(payload.file_id);
      if (payload.file_id === 'photo') await download.promise;
      return { ok: true, result: { file_path: 'media/test.bin' } } as any;
    }
    if (method === 'sendMessage' && 'text' in payload) {
      replies.push(String(payload.text));
      const buttons = (payload as any).reply_markup?.inline_keyboard.flat() || [];
      const confirmData = buttons.find((button: any) => button.callback_data?.startsWith('confirm:'))?.callback_data;
      if (confirmData) confirmations.push({ data: confirmData, messageId: 50 + replies.length });
    }
    return { ok: true, result: { message_id: 50 + replies.length } } as any;
  });

  const photoUpdate = bot.handleUpdate({ update_id: 1, message: photo });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([photoUpdate, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error('Photo update waited for the download')), 500);
    })]);
    await bot.handleUpdate({ update_id: 2, message: photo });
    await bot.handleUpdate({ update_id: 3, message: voice });
    await bot.handleUpdate({ update_id: 4, message: { message_id: 7, date: 0, from, chat, text: '/help',
      entities: [{ type: 'bot_command', offset: 0, length: 5 }] } });

    assert.ok(replies.some(reply => /наговорите накладную голосом/.test(reply)));
    assert.ok(replies.some(reply => /добавлена в очередь/.test(reply)));
    assert.equal(repo.telegramInputs.pending().length, 2);
    assert.equal(photoRecognition.mock.callCount(), 0);
    assert.equal(voiceRecognition.mock.callCount(), 0);
  } finally {
    clearTimeout(deadline);
    download.release();
    await photoUpdate;
  }

  await bot.resumePendingInvoices();
  assert.deepEqual(fileRequests, ['photo', 'voice']);
  assert.equal(photoRecognition.mock.callCount(), 1);
  assert.equal(voiceRecognition.mock.callCount(), 1);
  assert.ok(repo.findInvoiceByTelegramInput(chat.id, photo.message_id)?.card_message_id);
  assert.ok(repo.findInvoiceByTelegramInput(chat.id, voice.message_id)?.card_message_id);
  assert.deepEqual(repo.telegramInputs.pending(), []);
  assert.equal(confirmations.length, 2);

  for (const [index, confirmation] of confirmations.entries()) {
    await bot.handleUpdate({ update_id: index + 5, callback_query: {
      id: `confirm-${index}`, from, chat_instance: 'private', data: confirmation.data,
      message: { message_id: confirmation.messageId, date: 0, from: botInfo, chat, text: 'Накладная' }
    } });
  }
  assert.equal(iiko.drafts.length, 2);
});

test('Telegram restores queued media and undelivered cards after reopening SQLite', async t => {
  const testDir = dirname(config.db.path);
  mkdirSync(testDir, { recursive: true });
  const filePath = join(mkdtempSync(join(testDir, 'intake-')), 'invoices.db');
  const chatId = config.telegram.allowedUserIds[0] ?? user.id;
  const db = getDatabase(filePath);
  const repo = new InvoicesRepository(db);
  const input = { chatId, userId: chatId, type: 'photo' as const, messageId: 5, fileId: 'photo' };
  repo.telegramInputs.add(input);
  repo.telegramInputs.add(input);
  repo.telegramInputs.add({ ...input, type: 'voice', messageId: 6, fileId: 'voice' });
  repo.telegramInputs.add({ ...input, messageId: 7, fileId: 'already delivered' });
  const saved = repo.saveInvoice(intakeInvoice, { chatId, userId: chatId, messageId: 6 });
  repo.saveInvoice(intakeInvoice, { chatId, userId: chatId, messageId: 7, cardMessageId: 49 });
  db.close();

  const reopened = getDatabase(filePath);
  t.after(() => reopened.close());
  const restartedRepo = new InvoicesRepository(reopened);
  const recognizer = new GeminiInvoiceRecognizer();
  const photoRecognition = t.mock.method(recognizer, 'recognize', async () => intakeInvoice);
  const voiceRecognition = t.mock.method(recognizer, 'recognizeVoice', async () => { throw new Error('Already recognized'); });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  const { bot } = setup(recognizer, restartedRepo);
  const downloads: unknown[] = [];
  let sentMessageId = 50;
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'getFile' && 'file_id' in payload) {
      downloads.push(payload.file_id);
      return { ok: true, result: { file_path: 'photo/test.jpg' } } as any;
    }
    return { ok: true, result: { message_id: ++sentMessageId } } as any;
  });

  await bot.resumePendingInvoices();
  assert.deepEqual(downloads, ['photo']);
  assert.equal(photoRecognition.mock.callCount(), 1);
  assert.equal(voiceRecognition.mock.callCount(), 0);
  assert.equal(restartedRepo.getRecentInvoices().filter(invoice => invoice.telegram_message_id === input.messageId).length, 1);
  assert.ok(restartedRepo.getInvoice(saved.invoiceId)?.invoice.card_message_id);
  assert.equal(restartedRepo.findInvoiceByTelegramInput(chatId, 7)?.card_message_id, 49);
  assert.deepEqual(restartedRepo.telegramInputs.pending(), []);
});

test('Telegram retries a temporary media failure from SQLite without requiring a new message', async t => {
  const recognizer = new GeminiInvoiceRecognizer();
  const recognize = t.mock.method(recognizer, 'recognizeVoice', async () => intakeInvoice);
  const { bot, repo } = setup(recognizer);
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const firstDownload = gate();
  let downloads = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  bot.api.config.use(async (_prev, method) => {
    if (method === 'getFile') {
      if (++downloads === 1) {
        await firstDownload.promise;
        return { ok: false, error_code: 502, description: 'Bad Gateway' } as any;
      }
      return { ok: true, result: { file_path: 'voice/fixture.ogg' } } as any;
    }
    return { ok: true, result: { message_id: 50 + downloads } } as any;
  });

  await bot.handleUpdate({ update_id: 1, message: { message_id: 5, date: 0, from, chat,
    voice: { duration: 1, file_id: 'voice', file_unique_id: 'test-voice' } } });
  const firstAttempt = bot.resumePendingInvoices();
  firstDownload.release();
  await firstAttempt;
  assert.equal(recognize.mock.callCount(), 0);
  assert.equal(repo.telegramInputs.pending().length, 1);

  t.mock.timers.tick(60_000);
  await new Promise<void>(resolve => { setImmediate(resolve); });
  assert.equal(downloads, 2);
  await bot.resumePendingInvoices();
  assert.equal(recognize.mock.callCount(), 1);
  assert.equal(repo.findInvoiceByTelegramInput(chat.id, 5)?.card_message_id, 52);
  assert.deepEqual(repo.telegramInputs.pending(), []);
});

test('Telegram coalesces /invoice with a pending background card delivery', async t => {
  const { bot, repo } = setup();
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const { invoiceId } = repo.saveInvoice(intakeInvoice, { chatId: chat.id, userId: from.id, messageId: 5 });
  repo.telegramInputs.add({ type: 'voice', chatId: chat.id, userId: from.id, messageId: 5, fileId: 'voice' });
  const started = gate();
  const telegram = gate();
  let deliveries = 0;
  bot.api.config.use(async (_prev, method) => {
    if (method === 'sendMessage' && ++deliveries === 1) {
      started.release();
      await telegram.promise;
    }
    return { ok: true, result: { message_id: 50 + deliveries } } as any;
  });

  const recovery = bot.resumePendingInvoices();
  await started.promise;
  const open = bot.handleUpdate({ update_id: 1, message: { message_id: 6, date: 0, from, chat,
    text: `/invoice ${invoiceId}`, entities: [{ type: 'bot_command', offset: 0, length: 8 }] } });
  try {
    await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.equal(deliveries, 1);
  } finally {
    telegram.release();
    await Promise.all([open, recovery]);
  }
  assert.equal(repo.getInvoice(invoiceId)?.invoice.card_message_id, 51);
  assert.deepEqual(repo.telegramInputs.pending(), []);
});

test('Telegram replay of a permanently failed attachment does not restart its job', async t => {
  const { bot, repo } = setup();
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const denied = gate();
  let downloads = 0;
  bot.api.config.use(async (_prev, method) => {
    if (method === 'getFile') {
      downloads++;
      await denied.promise;
      return { ok: false, error_code: 400, description: 'Bad Request: file is too big' } as any;
    }
    return { ok: true, result: { message_id: 51 } } as any;
  });
  const message = { message_id: 5, date: 0, from, chat,
    voice: { duration: 1, file_id: 'too-big', file_unique_id: 'test-voice' } };

  await bot.handleUpdate({ update_id: 1, message });
  const task = bot.resumePendingInvoices();
  denied.release();
  await task;
  assert.deepEqual(repo.telegramInputs.pending(), []);

  await bot.handleUpdate({ update_id: 2, message });
  await bot.resumePendingInvoices();
  assert.equal(downloads, 1);
});

test('Telegram /refresh command refreshes iiko references and reports goods, prepared, and services', async () => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    suppliers: ['ООО Ферма', 'ИП Доставка'],
    products: [
      { id: 'g1', name: '|Т| Томаты', type: 'GOODS', unit: 'кг' },
      { id: 'p1', name: '|ПФ| Соус томатный', type: 'PREPARED', unit: 'кг' },
      { id: 's1', name: 'Транспортный расход', type: 'SERVICE' }
    ]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const from = { ...user, id: config.telegram.allowedUserIds[0] ?? user.id };
  const chat = { ...privateChat, id: from.id };
  const edits: string[] = [];
  bot.api.config.use(async (_prev, method, payload: Record<string, any>) => {
    if (method === 'editMessageText') edits.push(String(payload.text || ''));
    return { ok: true, result: { message_id: 77 } } as any;
  });

  await bot.handleUpdate({
    update_id: 10,
    message: {
      message_id: 10, date: 0, from, chat, text: '/refresh',
      entities: [{ type: 'bot_command', offset: 0, length: 8 }]
    }
  });

  assert.equal(edits.length, 1);
  assert.match(edits[0], /Поставщиков: <b>2<\/b>/);
  assert.match(edits[0], /Товары: 1/);
  assert.match(edits[0], /Заготовки: 1/);
  assert.match(edits[0], /Услуги: 1/);
  db.close();
});
