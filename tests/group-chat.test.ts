import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import type { InvoiceRecognizer } from '../src/gemini/recognizer.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';

const STAFF = { id: 1000, is_bot: false, first_name: 'Сотрудник' };
const COLLEAGUE = { id: 1001, is_bot: false, first_name: 'Коллега' };
const STRANGER = { id: 3000, is_bot: false, first_name: 'Гость' };
const group = { id: -500, type: 'supergroup', title: 'Закупки' };
const dm = { id: STAFF.id, type: 'private', first_name: 'Сотрудник' };
const botInfo: any = { id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot' };

function setup(t: TestContext) {
  const saved = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = [STAFF.id, COLLEAGUE.id];
  t.after(() => { config.telegram.allowedUserIds = saved; });
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const asked: string[] = [];
  const recognizer = {
    recognizeEdit: async (data: any, text: string) => { asked.push(text); return { data, summary: 'Ничего не изменилось' }; }
  } as unknown as InvoiceRecognizer;
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko: new InMemoryIikoTransport() });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const calls: Array<{ method: string; payload: any }> = [];
  let messageId = 100;
  bot.api.config.use(async (_prev, method, payload: any) => {
    calls.push({ method, payload });
    return { ok: true, result: method === 'sendMessage' ? { message_id: ++messageId } : true } as any;
  });
  const save = (chatId: number) => repo.saveInvoice({
    date: '20.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { chatId, userId: STAFF.id, cardMessageId: 50 }).invoiceId;
  let update = 0;
  const send = (message: object, from = STAFF, chat: object = group) => bot.handleUpdate({
    update_id: ++update, message: { message_id: 500 + update, date: 0, from, chat, ...message }
  } as any);
  const say = (text: string, from = STAFF, chat: object = group, extra: object = {}) => send({ text, ...extra,
    ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}) }, from, chat);
  const press = (data: string, from = STAFF, chat: object = group, message_id = 50) => bot.handleUpdate({
    update_id: ++update, callback_query: { id: `cb-${update}`, from, chat_instance: 't', data,
      message: { message_id, date: 0, from: botInfo, chat, text: 'Карточка' } }
  } as any);
  const take = () => calls.splice(0);
  const sent = () => take().filter(call => call.method === 'sendMessage').map(call => call.payload.text as string);
  const reply = (message_id: number, text: string, from: object = botInfo) =>
    ({ reply_to_message: { message_id, date: 0, chat: group, from, text } });
  return { repo, workflow, asked, bot, save, send, say, press, take, sent, reply };
}

test('in a group only replies to the bot are edits', async t => {
  const { repo, asked, save, say, press, take, sent, reply } = setup(t);
  const id = save(group.id);
  await press(`edit:${id}`);
  const prompt = take().find(call => call.method === 'sendMessage')!.payload.text as string;
  assert.match(prompt, /Ответьте на это сообщение/);

  await say('Заеду завтра, купи помидоры');
  await say('ок, спасибо', STAFF, group, reply(7, 'Приедешь?', COLLEAGUE));
  assert.deepEqual(asked, []);
  assert.deepEqual(sent(), []);
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 1);

  await say('1: 5 * 100', STAFF, group, reply(101, prompt));
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 5);
  const applied = sent().at(-1)!;
  await say('1: 6 * 100', COLLEAGUE, group, reply(102, applied));
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 6);
  await say('1: 7 * 100', STAFF, group, reply(50, 'Карточка'));
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 7);
});

test('a reply to a refused edit in a group still finds the invoice', async t => {
  const { repo, save, say, sent, reply } = setup(t);
  const id = save(group.id);
  await say('1: 12', STAFF, group, reply(50, 'Карточка'));
  const refusal = sent().at(-1)!;
  await say('1: 12 кг', STAFF, group, reply(101, refusal));
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 12);
});

test('an edit command written without a reply in a group gets a hint only while editing is open', async t => {
  const { repo, save, say, press, take, sent } = setup(t);
  const id = save(group.id);
  await say('1: 5 * 100');
  await say('10 человек придёт');
  assert.deepEqual(sent(), []);
  await press(`edit:${id}`);
  take();
  await say('1: 5 * 100');
  assert.match(sent()[0], /[Оо]тветьте на (?:её )?карточку/);
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 1);
});

test('in a private chat an opened edit takes messages without a reply', async t => {
  const { repo, save, say, press, take } = setup(t);
  const id = save(dm.id);
  await press(`edit:${id}`, STAFF, dm);
  assert.doesNotMatch(take().find(call => call.method === 'sendMessage')!.payload.text, /Ответьте на это сообщение/);
  await say('1: 5 * 100', STAFF, dm);
  assert.equal(repo.getInvoiceData(id)!.items[0].qty, 5);
});

test('strangers in a group are answered only when they address the bot', async t => {
  const { bot, send, say, press, take, sent } = setup(t);
  await say('привет', STRANGER);
  await send({ new_chat_members: [STRANGER] }, STRANGER);
  await send({ photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }] }, STRANGER);
  await say('/start@other_bot', STRANGER);
  await bot.handleUpdate({ update_id: 900, edited_message: { message_id: 1, date: 0, edit_date: 1, from: STRANGER, chat: group, text: 'x' } } as any);
  assert.deepEqual(take(), []);

  for (const text of ['/today', '/today@test_bot']) {
    await say(text, STRANGER);
    assert.match(sent()[0], /Доступ ограничен/, text);
  }
  await press('confirm:1:abc', STRANGER);
  const [answer, ...rest] = take();
  assert.equal(answer.method, 'answerCallbackQuery');
  assert.match(answer.payload.text, /Доступ ограничен/);
  assert.deepEqual(rest, [], 'the group sees nothing');
});

test('a stranger in a private chat is still answered', async t => {
  const { say, sent } = setup(t);
  await say('привет', STRANGER, { id: STRANGER.id, type: 'private', first_name: 'Гость' });
  assert.match(sent()[0], /Доступ ограничен/);
});
