import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { GeminiInvoiceRecognizer } from '../src/gemini/recognizer.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { editPromptText } from '../src/bot/invoice-card.js';
import { invoiceDateInMoscow } from '../src/workflow/invoice-date.js';
import type { InvoiceData } from '../src/types/index.js';

const botInfo = {
  id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false
} as const;
const from = { id: config.telegram.allowedUserIds[0] ?? 123, is_bot: false, first_name: 'Закупщик' };
const chat = { id: from.id, type: 'private' as const, first_name: from.first_name };
const group = { id: -1001, type: 'group' as const, title: 'Закупки' };

type Sent = { method: string; payload: any };
type Keyboard = Array<Array<{ text: string; callback_data?: string; web_app?: { url: string } }>>;

const readyInvoice: InvoiceData = {
  date: '14.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 450,
  items: [{ name: 'Лук', qty: 10, unit: 'кг', price: 45, sum: 450 }]
};

function setup(recognizer = new GeminiInvoiceRecognizer()) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({ demo: true });
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const sent: Sent[] = [];
  let nextMessage = 500;
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload });
    const result = method === 'getFile' ? { file_path: 'docs/test.jpg' } : { message_id: ++nextMessage, date: 0, chat };
    return { ok: true, result } as any;
  });
  let update = 1;
  const say = (text: string, where: typeof chat | typeof group = chat) => bot.handleUpdate({
    update_id: update++,
    message: { message_id: update + 1000, date: 0, from, chat: where, text,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(/\s/)[0].length }] } : {}) }
  });
  const tap = (data: string, messageId = 50, where: typeof chat | typeof group = chat) => bot.handleUpdate({
    update_id: update++,
    callback_query: { id: `cb-${update}`, from, chat_instance: 'x', data,
      message: { message_id: messageId, date: 0, from: botInfo, chat: where, text: 'Накладная' } }
  });
  const texts = (method = 'sendMessage') => sent.filter(s => s.method === method).map(s => String(s.payload.text ?? ''));
  const last = (method = 'sendMessage') => sent.filter(s => s.method === method).at(-1)?.payload;
  const save = (data: Partial<InvoiceData> = {}) => repo.saveInvoice({ ...readyInvoice, ...data },
    { userId: from.id, chatId: chat.id, cardMessageId: 50 }).invoiceId;
  return { bot, repo, workflow, iiko, sent, say, tap, texts, last, save, update: () => update++ };
}

const buttons = (keyboard?: { inline_keyboard: Keyboard }) => (keyboard?.inline_keyboard ?? []).flat();

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(condition(), what);
}

test('an image sent as a file is recognized like a photo', async t => {
  const recognizer = new GeminiInvoiceRecognizer();
  const recognize = t.mock.method(recognizer, 'recognize', async () => readyInvoice);
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  const { bot, sent, update } = setup(recognizer);
  await bot.handleUpdate({ update_id: update(), message: { message_id: 7, date: 0, from, chat,
    document: { file_id: 'doc', file_unique_id: 'u', file_name: 'WhatsApp Image.jpg', mime_type: 'image/jpeg' } } });
  await until(() => sent.some(s => s.method === 'sendMessage' && /Накладная #\d+/.test(String(s.payload.text))), 'card is sent');
  assert.equal(recognize.mock.callCount(), 1);
});

test('a document that is not an image gets an explanation instead of silence', async t => {
  const recognizer = new GeminiInvoiceRecognizer();
  const recognize = t.mock.method(recognizer, 'recognize', async () => readyInvoice);
  const { bot, texts, update } = setup(recognizer);
  await bot.handleUpdate({ update_id: update(), message: { message_id: 7, date: 0, from, chat,
    document: { file_id: 'doc', file_unique_id: 'u', file_name: 'price.xlsx', mime_type: 'application/vnd.ms-excel' } } });
  assert.match(texts().at(-1) ?? '', /не изображение|картинк|фото/i);
  assert.equal(recognize.mock.callCount(), 0);
});

test('free text and unknown commands in a private chat are answered with a hint', async () => {
  const { say, texts } = setup();
  await say('привет');
  assert.match(texts().at(-1) ?? '', /\/help/);
  await say('/unknowncmd');
  assert.match(texts().at(-1) ?? '', /\/help/);
  assert.equal(texts().length, 2);
});

test('chatter in a group stays unanswered', async () => {
  const { say, texts } = setup();
  await say('привет всем', group);
  await say('/unknowncmd', group);
  assert.equal(texts().length, 0);
});

test('a missing date is not replaced with today in the card or the edit text', async () => {
  const { repo, workflow, save } = setup();
  const id = save({ date: '' });
  assert.equal(repo.getInvoice(id)?.data.date, '');
  const card = workflow.getInvoiceCard(id)!;
  assert.match(card.cardText, /дата не указана/);
  assert.ok(!card.editableText.includes(invoiceDateInMoscow()), card.editableText);
});

test('an unnamed supplier is shown as a plain gap, not as a name', async () => {
  const { workflow, save } = setup();
  const id = save({ supplier: 'Не указан' });
  assert.match(workflow.getInvoiceCard(id)!.cardText, /Поставщик не указан/);
});

test('sending an incomplete invoice lists every problem once and points to the editor', async () => {
  const { tap, texts, iiko, workflow, save } = setup();
  const id = save({ date: '', supplier: 'Не указан', items: [
    { name: 'Сельдерей', qty: 0, unit: 'кг', price: 0, sum: 0 },
    { name: 'Масло', qty: 5, unit: 'л', price: 150, sum: 750 }
  ] });
  const version = workflow.getInvoiceCard(id)!.version;
  await tap(`confirm:${id}:${version}`);
  const reply = texts().at(-1) ?? '';
  assert.match(reply, /не указан поставщик/i);
  assert.match(reply, /не указана дата/i);
  assert.match(reply, /№1.*Сельдерей/s);
  assert.match(reply, /Сверить и исправить/);
  assert.doesNotMatch(reply, /Ошибка iiko|Время попытки/);
  assert.equal(iiko.drafts.length, 0);
});

test('the same problems come back as a list in the workflow result', async () => {
  const { workflow, save } = setup();
  const id = save({ date: '', items: [{ name: 'Сельдерей', qty: 0, unit: 'кг', price: 0, sum: 0 }] });
  const result = await workflow.confirmAndSync(id, workflow.getInvoiceCard(id)!.version);
  assert.equal(result.success, false);
  assert.equal(result.problems?.length, 2);
});

test('blocked unmatched items point to the button under the card, not to /app', async () => {
  const { tap, texts, workflow, save, iiko } = setup();
  iiko.setProducts([{ id: 'carrot', name: 'Морковь', unit: 'кг' }]);
  const id = save();
  await tap(`confirm:${id}:${workflow.getInvoiceCard(id)!.version}`);
  const reply = texts().at(-1) ?? '';
  assert.match(reply, /заблокировано/);
  assert.match(reply, /Сверить и исправить/);
  assert.doesNotMatch(reply, /\/app/);
});

test('reject asks for confirmation and can be cancelled', async () => {
  const { tap, repo, sent, save } = setup();
  const id = save();
  await tap(`reject:${id}`);
  assert.equal(repo.getInvoice(id)?.invoice.status, 'pending');
  const markup = sent.filter(s => s.method === 'editMessageReplyMarkup').at(-1)?.payload.reply_markup;
  const labels = buttons(markup).map(button => button.text);
  assert.ok(labels.some(label => /Да, отклонить/.test(label)), labels.join(' | '));
  assert.ok(labels.some(label => /Не отклонять|Назад/.test(label)), labels.join(' | '));

  await tap(`reject_no:${id}`);
  assert.equal(repo.getInvoice(id)?.invoice.status, 'pending');
  const restored = sent.filter(s => s.method === 'editMessageReplyMarkup').at(-1)?.payload.reply_markup;
  assert.ok(buttons(restored).some(button => button.callback_data === `reject:${id}`));
});

test('confirmed reject leaves a quiet card: no warnings, no review button', async () => {
  const { tap, repo, sent, save } = setup();
  const id = save({ total_written: 9999 });
  await tap(`reject:${id}`);
  await tap(`reject_yes:${id}`);
  assert.equal(repo.getInvoice(id)?.invoice.status, 'rejected');
  const edit = sent.filter(s => s.method === 'editMessageText').at(-1)!.payload;
  assert.match(edit.text, /отклонена/i);
  assert.doesNotMatch(edit.text, /Проверьте/);
  assert.ok(!buttons(edit.reply_markup).some(button => /Сверить накладную/.test(button.text)));
});

test('the edit prompt keeps to the everyday commands', () => {
  const text = editPromptText(1, 'Поставщик: Ферма');
  assert.match(text, /удалить/i);
  assert.match(text, /\+/);
  assert.doesNotMatch(text, /запомнить|фасовка 1|тара 1|память 1/);
  assert.ok(text.split('\n').length <= 14, text);
});

test('"+ name qty кг по price" adds a line', async () => {
  const { say, repo, save, workflow } = setup();
  const id = save();
  workflow.editSessions.save(from.id, { invoiceId: id, cardMessageId: 50, chatId: chat.id });
  await say('+ Чеснок 2 кг по 300');
  const items = repo.getInvoice(id)!.data.items;
  assert.equal(items.length, 2);
  assert.deepEqual([items[1].name, items[1].qty, items[1].price, items[1].sum], ['Чеснок', 2, 300, 600]);
});

test('a failed edit does not offer to undo an earlier, successful one', async () => {
  const { say, sent, save, workflow } = setup();
  const id = save();
  workflow.editSessions.save(from.id, { invoiceId: id, cardMessageId: 50, chatId: chat.id });
  await say('1: 12 * 50');
  await say('удалить 99');
  const failure = sent.filter(s => s.method === 'sendMessage').at(-1)!.payload;
  assert.match(failure.text, /не найдена/);
  assert.ok(!buttons(failure.reply_markup).some(button => /Отменить правку/.test(button.text)));
});

test('a successful edit confirms briefly without repeating the whole invoice', async () => {
  const { say, sent, save, workflow } = setup();
  const id = save();
  workflow.editSessions.save(from.id, { invoiceId: id, cardMessageId: 50, chatId: chat.id });
  await say('1: 12 * 50');
  const reply = sent.filter(s => s.method === 'sendMessage').at(-1)!.payload.text as string;
  assert.match(reply, /обновлена/);
  assert.doesNotMatch(reply, /Текущий состав|<pre>/);
});

test('/today uses the same day.month.year format as the cards', async () => {
  const { say, texts } = setup();
  await say('/today');
  assert.doesNotMatch(texts().at(-1) ?? '', /\b20\d\d-\d\d-\d\d\b/);
  assert.match(texts().at(-1) ?? '', /\b\d\d\.\d\d\.20\d\d\b/);
});

test('/help lists the daily commands and no technical ones', async () => {
  const { say, texts } = setup();
  await say('/help');
  const help = texts().at(-1) ?? '';
  for (const command of ['/work', '/sent', '/history', '/export', '/today']) assert.ok(help.includes(command), command);
  assert.doesNotMatch(help, /\/models/);
});

test('the copied edit text of an invoice without a date can be edited and sent back', () => {
  const { workflow, repo, save } = setup();
  const id = save({ date: '' });
  const text = workflow.getInvoiceCard(id)!.editableText;
  assert.match(text, /Дата: ДД\.ММ\.ГГГГ/);
  const result = workflow.applyTextEdit(id, text.replace('10 кг * 45', '12 кг * 45'));
  assert.equal(result.success, true, result.message);
  const data = repo.getInvoice(id)!.data;
  assert.equal(data.items[0].qty, 12);
  assert.equal(data.date, '');
});
