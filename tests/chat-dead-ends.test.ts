import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BotError } from 'grammy';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { detectAudioMimeType, detectImageMimeType, type InvoiceRecognizer } from '../src/gemini/recognizer.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';

const from = { id: 1000, is_bot: false, first_name: 'Сотрудник' };
const chat = { id: from.id, type: 'private', first_name: from.first_name };
const group = { id: -500, type: 'supergroup', title: 'Закупки' };
const botInfo: any = { id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot' };
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A mp42')]);

function setup(t: TestContext) {
  const saved = { ids: config.telegram.allowedUserIds, url: config.webapp.url };
  config.telegram.allowedUserIds = [from.id];
  config.webapp.url = 'https://example.test';
  t.after(() => { config.telegram.allowedUserIds = saved.ids; config.webapp.url = saved.url; });
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const heard: string[] = [];
  const asked: string[] = [];
  const recognizer = {
    recognizeVoice: async (_audio: Buffer, mime: string) => {
      heard.push(mime);
      return { date: '20.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
        items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }] };
    },
    recognizeVoiceEdit: async (data: any, _audio: Buffer, mime: string) => {
      heard.push(`edit ${mime}`);
      return { data: { ...data, notes: 'срочно' }, summary: 'Добавлена пометка' };
    },
    recognizeEdit: async (data: any, text: string) => { asked.push(text); return { data, summary: '' }; }
  } as unknown as InvoiceRecognizer;
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(M4A)));
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko: new InMemoryIikoTransport() });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const calls: Array<{ method: string; payload: any }> = [];
  const failing = new Set<string>();
  bot.api.config.use(async (_prev, method, payload: any) => {
    calls.push({ method, payload });
    if (failing.has(method)) return { ok: false, error_code: 400, description: 'Bad Request: query is too old' } as any;
    return { ok: true, result: method === 'getFile' ? { file_path: 'x.m4a' } : { message_id: 100 + calls.length } } as any;
  });
  const save = () => repo.saveInvoice({
    date: '20.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items: [
      { name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Губки', qty: 1, price: 50, sum: 50, unit: 'шт', warehouse: 'household' }]
  }, { chatId: chat.id, userId: from.id, cardMessageId: 50 }).invoiceId;
  let update = 0;
  const reply = { reply_to_message: { message_id: 50, date: 0, from: botInfo, chat, text: 'Карточка' } };
  const send = (message: object, inChat: object = chat, kind = 'message') => bot.handleUpdate({
    update_id: ++update, [kind]: { message_id: 500 + update, date: 0, from, chat: inChat, ...message }
  } as any);
  const press = (data: string, inChat: object = chat) => bot.handleUpdate({ update_id: ++update, callback_query: {
    id: String(update), from, chat_instance: 't', data, message: { message_id: 50, date: 0, from: botInfo, chat: inChat, text: 'Карточка' } } } as any);
  const take = () => calls.splice(0);
  const last = (method: string) => calls.filter(call => call.method === method).at(-1)?.payload;
  return { db, repo, workflow, bot, heard, asked, save, send, press, reply, take, last, failing };
}

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise<void>(resolve => { setImmediate(resolve); }); };
const labels = (payload: any): string[] => (payload?.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.text);

// --- Invoices that cannot be edited in chat ----------------------------------------

test('an edit of a sent invoice points to the Mini App', async t => {
  const { db, asked, save, send, reply, last } = setup(t);
  const id = save();
  db.prepare("UPDATE invoices SET status = 'synced', iiko_document_id = '77' WHERE id = ?").run(id);
  await send({ text: 'замени лук на чеснок', ...reply });
  assert.match(last('sendMessage').text, new RegExp(`#${id}[\\s\\S]*уже в iiko[\\s\\S]*Mini App`));
  assert.deepEqual(labels(last('sendMessage')), ['Сверить накладную']);
  assert.deepEqual(asked, [], 'the model is not asked in vain');
});

test('once the kitchen draft exists, chat editing leads to the household editor', async t => {
  const { db, save, send, press, reply, take, last } = setup(t);
  const id = save();
  db.prepare("UPDATE invoices SET status = 'confirmed', iiko_kitchen_document = 'K1' WHERE id = ?").run(id);
  await press(`edit:${id}`);
  assert.ok(!take().some(call => call.method === 'sendMessage' && /Редактирование/.test(call.payload.text)));
  for (const message of [{ text: '2: 3 * 50' }, { text: 'товар 2: губка' }, { voice: { file_id: 'v', file_unique_id: 'v', duration: 1 } }]) {
    await send({ ...message, ...reply });
    assert.match(last('sendMessage').text, /[Чч]ерновик кухни уже/);
    assert.ok(labels(last('sendMessage')).includes('Исправить хозсклад'));
    take();
  }
});

test('a closed invoice offers the step that is possible', async t => {
  const { db, save, send, reply, last } = setup(t);
  const id = save();
  db.prepare("UPDATE invoices SET status = 'rejected' WHERE id = ?").run(id);
  await send({ text: '1: 3 * 50', ...reply });
  assert.match(last('sendMessage').text, /отклонена/);
  assert.ok((last('sendMessage').reply_markup.inline_keyboard.flat() as any[]).some(b => b.callback_data === `restore:${id}`));
  db.prepare("UPDATE invoices SET status = 'needs_review', iiko_attempt_token = 'tok' WHERE id = ?").run(id);
  await send({ text: '1: 3 * 50', ...reply });
  assert.match(last('sendMessage').text, /ждёт проверки/);
  assert.deepEqual(labels(last('sendMessage')), ['Открыть карточку']);
});

// --- Unexpected failures --------------------------------------------------------------

test('an unexpected failure is told to the person', async t => {
  const { workflow, bot, save, send, press, take, last, failing } = setup(t);
  t.mock.method(console, 'error', () => {});
  const id = save();
  t.mock.method(workflow, 'toggleWarehouse', () => { throw new Error('boom'); });
  t.mock.method(workflow.reports, 'getDailyStats', () => { throw new Error('boom'); });
  const fail = async (action: Promise<unknown>) => {
    const error = await action.then(() => assert.fail('must throw'), err => err);
    assert.ok(error instanceof BotError);
    await bot.errorHandler(error);
  };
  const handled = async (action: () => Promise<unknown>) => { take(); await fail(action()); };

  await handled(() => press(`set_wh:${id}:kitchen`));
  assert.match(last('answerCallbackQuery').text, /[Нн]е получилось/);
  assert.equal(last('sendMessage'), undefined);

  // The press may be too old to answer: then a message says it.
  failing.add('answerCallbackQuery');
  await handled(() => press(`set_wh:${id}:kitchen`));
  assert.match(last('sendMessage').text, /[Нн]е получилось/);
  failing.clear();

  await handled(() => send({ text: '/today', entities: [{ type: 'bot_command', offset: 0, length: 6 }] }));
  assert.match(last('sendMessage').text, /[Нн]е получилось/);
  assert.doesNotMatch(last('sendMessage').text, /boom/);
});

// --- Audio files, HEIC, edited messages ------------------------------------------------

test('audio files are dictated invoices and edits like voice messages', async t => {
  for (const message of [
    { audio: { file_id: 'a', file_unique_id: 'a', duration: 5, mime_type: 'audio/x-m4a' } },
    { document: { file_id: 'b', file_unique_id: 'b', file_name: 'Новая запись.m4a', mime_type: 'audio/mp4' } },
    { document: { file_id: 'd', file_unique_id: 'd', file_name: 'Запись.M4A' } }
  ]) {
    const { repo, heard, send } = setup(t);
    await send(message);
    await settle();
    assert.equal(repo.getRecentInvoices().length, 1);
    assert.deepEqual(heard, ['audio/mp4']);
  }
  const { repo, heard, save, send, reply } = setup(t);
  const id = save();
  await send({ audio: { file_id: 'c', file_unique_id: 'c', duration: 5 }, ...reply });
  assert.equal(heard.at(-1), 'edit audio/mp4');
  assert.equal(repo.getInvoiceData(id)!.notes, 'срочно');
});

test('a too large audio file is refused at once', async t => {
  const { send, last } = setup(t);
  await send({ audio: { file_id: 'a', file_unique_id: 'a', duration: 5, file_size: 15 * 1024 * 1024 } });
  assert.match(last('sendMessage').text, /больше 14 МБ/);
});

test('file types are told by their content', () => {
  const box = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(8)]);
  assert.equal(detectImageMimeType(box('heic')), 'image/heic');
  assert.equal(detectImageMimeType(box('heix')), 'image/heic');
  assert.equal(detectImageMimeType(box('mif1')), 'image/heif');
  assert.equal(detectAudioMimeType(Buffer.from('OggS00000000')), 'audio/ogg');
  assert.equal(detectAudioMimeType(M4A), 'audio/mp4');
  assert.equal(detectAudioMimeType(Buffer.from('ID3000000000')), 'audio/mp3');
  assert.equal(detectAudioMimeType(Buffer.from([0xff, 0xfb, 0x90, 0])), 'audio/mp3');
  assert.equal(detectAudioMimeType(Buffer.from([0xff, 0xf1, 0x50, 0])), 'audio/aac');
  assert.equal(detectAudioMimeType(Buffer.from('RIFF0000WAVE')), 'audio/wav');
  assert.equal(detectAudioMimeType(Buffer.from('fLaC00000000')), 'audio/flac');
  assert.equal(detectAudioMimeType(Buffer.from('непонятно')), 'audio/ogg');
});

test('an edit corrected after sending is not applied, and the bot says so', async t => {
  const { repo, save, send, press, reply, take, last } = setup(t);
  const id = save();
  await send({ text: 'просто слово', edit_date: 1 }, chat, 'edited_message');
  assert.deepEqual(take(), []);
  await press(`edit:${id}`);
  take();
  await send({ text: '1: 5 * 100', edit_date: 1 }, chat, 'edited_message');
  assert.match(last('sendMessage').text, new RegExp(`новым сообщением[\\s\\S]*#${id}|#${id}[\\s\\S]*новым сообщением`));
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 1);
  take();
  await send({ text: 'болтовня', edit_date: 1 }, group, 'edited_message');
  assert.deepEqual(take(), []);
  await send({ text: '1: 5 * 100', edit_date: 1, ...reply }, chat, 'edited_message');
  assert.ok(last('sendMessage'));
});
