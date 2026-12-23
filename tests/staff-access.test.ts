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
import { webAppFetch } from './helpers/webapp-request.js';

const ADMIN = 1000;
const STAFF = 2000;
const NEWCOMER = 3000;
const botInfo = {
  id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false
} as const;

type Call = { method: string; payload: any };

function setup(t: TestContext, allowed = [ADMIN, STAFF]) {
  const saved = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = allowed;
  t.after(() => { config.telegram.allowedUserIds = saved; });
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko: new InMemoryIikoTransport() });
  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const calls: Call[] = [];
  const unreachable = new Set<number>();
  bot.api.config.use(async (_prev, method, payload: any) => {
    if (unreachable.has(payload.chat_id)) return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked' } as any;
    calls.push({ method, payload });
    return { ok: true, result: method === 'sendMessage' ? { message_id: 60 } : true } as any;
  });
  let update = 0;
  const person = (id: number, name: string) => ({ id, is_bot: false, first_name: name });
  const say = (id: number, text: string, name = 'Гость', groupId?: number) => bot.handleUpdate({
    update_id: ++update,
    message: {
      message_id: update, date: 0, text, from: person(id, name),
      chat: groupId ? { id: groupId, type: 'group', title: 'Кухня' } : { id, type: 'private', first_name: name },
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] } : {})
    }
  } as any);
  const tap = (id: number, data: string, name = 'Гость') => bot.handleUpdate({
    update_id: ++update,
    callback_query: { id: String(update), from: person(id, name), chat_instance: 'test', data,
      message: { message_id: 60, date: 0, chat: { id, type: 'private', first_name: name }, text: 'x', from: botInfo } }
  } as any);
  const take = () => calls.splice(0);
  const texts = (id: number, list: Call[]) => list
    .filter(call => call.method === 'sendMessage' && call.payload.chat_id === id).map(call => call.payload.text as string);
  return { db, workflow, say, tap, take, texts, unreachable };
}

const actions = (call: Call | undefined): string[] =>
  (call?.payload.reply_markup?.inline_keyboard ?? []).flat().map((button: any) => button.callback_data);

test('a newcomer asks for access, the administrator grants it and the bot serves them at once', async t => {
  const { say, tap, take, texts } = setup(t);
  await say(NEWCOMER, '/today', 'Мария <b>');
  const refusal = take();
  assert.match(texts(NEWCOMER, refusal)[0], /Доступ ограничен(?=.*3000)/s);
  assert.deepEqual(actions(refusal[0]), ['ask_access']);
  assert.equal(texts(ADMIN, refusal).length, 0, 'the administrator hears nothing until the newcomer asks');

  await tap(NEWCOMER, 'ask_access', 'Мария <b>');
  const request = take();
  const toAdmin = request.find(call => call.payload.chat_id === ADMIN && call.method === 'sendMessage');
  assert.match(toAdmin?.payload.text, /Мария &lt;b&gt;(?=.*3000)/s);
  assert.deepEqual(actions(toAdmin), ['access_yes:3000', 'access_no:3000']);

  await tap(ADMIN, 'access_yes:3000');
  assert.match(texts(NEWCOMER, take())[0], /Доступ открыт/);
  await say(NEWCOMER, '/today');
  assert.match(texts(NEWCOMER, take())[0], /Сводка за/);
});

test('only the administrator decides about access', async t => {
  const { workflow, say, tap, take, texts } = setup(t);
  await tap(NEWCOMER, 'ask_access');
  take();
  await tap(STAFF, 'access_yes:3000');
  await tap(NEWCOMER, 'access_yes:3000');
  await tap(ADMIN + 1, 'access_yes:3000');
  assert.equal(workflow.hasAccess(NEWCOMER), false);
  take();
  await say(STAFF, '/access');
  assert.match(texts(STAFF, take())[0], /только администратор/);
});

test('nobody gets access without a request, and repeated requests do not disturb the administrator', async t => {
  const { workflow, tap, take, texts } = setup(t);
  await tap(ADMIN, 'access_yes:3000');
  assert.equal(workflow.hasAccess(NEWCOMER), false, 'a forged button for an unknown id grants nothing');
  take();
  await tap(NEWCOMER, 'ask_access');
  await tap(NEWCOMER, 'ask_access');
  assert.equal(texts(ADMIN, take()).length, 1);

  await tap(ADMIN, 'access_no:3000');
  await tap(NEWCOMER, 'ask_access');
  assert.equal(texts(ADMIN, take()).length, 0, 'a refused person cannot ask again');
  assert.equal(workflow.hasAccess(NEWCOMER), false);
});

test('a request that did not reach the administrator can be repeated', async t => {
  const { tap, take, texts, unreachable } = setup(t);
  unreachable.add(ADMIN);
  await tap(NEWCOMER, 'ask_access');
  assert.match(take().find(call => call.method === 'answerCallbackQuery')?.payload.text, /Не удалось/);
  unreachable.clear();
  await tap(NEWCOMER, 'ask_access');
  assert.equal(texts(ADMIN, take()).length, 1);
});

test('strangers cannot flood the administrator with requests', async t => {
  const { tap, take, texts } = setup(t);
  for (let id = 5000; id < 5030; id++) await tap(id, 'ask_access');
  assert.equal(texts(ADMIN, take()).length, 10);
});

test('/access lists people and closes access, also for the Mini App', async t => {
  const { workflow, say, tap, take, texts } = setup(t);
  await tap(NEWCOMER, 'ask_access', 'Мария');
  await tap(ADMIN, 'access_yes:3000');
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: NEWCOMER }) });
  const secret = createHmac('sha256', 'WebAppData').update('q').digest();
  params.set('hash', createHmac('sha256', secret).update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken: 'q', requireAuth: true }));
  const status = async () => (await request('/api/invoices/recent', { headers: { Authorization: `tma ${params}` } })).status;
  assert.equal(await status(), 200);

  take();
  await say(ADMIN, '/access');
  const list = take()[0];
  assert.match(list.payload.text, /1000(?=.*2000)(?=.*Мария)/s);
  assert.deepEqual(actions(list), ['access_off:3000']);

  await tap(ADMIN, 'access_off:3000');
  assert.equal(await status(), 403);
  take();
  await say(NEWCOMER, '/today');
  assert.match(texts(NEWCOMER, take())[0], /Доступ ограничен/);
  await say(ADMIN, '/access');
  assert.deepEqual(actions(take()[0]), ['access_yes:3000'], 'closed access can be opened again');
});

test('granted access does not work once ALLOWED_USER_IDS is empty', async t => {
  const { workflow, tap, say, take } = setup(t);
  await tap(NEWCOMER, 'ask_access');
  await tap(ADMIN, 'access_yes:3000');
  assert.equal(workflow.hasAccess(NEWCOMER), true);
  config.telegram.allowedUserIds = [];
  assert.equal(workflow.hasAccess(NEWCOMER), false);
  take();
  await say(NEWCOMER, '/today');
  assert.deepEqual(actions(take()[0]), [], 'there is nobody to ask');
});

test('in a group the refusal has no request button', async t => {
  const { say, take } = setup(t);
  await say(NEWCOMER, '/today', 'Гость', -500);
  const [refusal] = take();
  assert.match(refusal.payload.text, /Доступ ограничен(?=.*личный чат)/s);
  assert.deepEqual(actions(refusal), []);
});
