import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { createBot } from '../src/bot/bot.js';
import { webAppFetch } from './helpers/webapp-request.js';

function setup(t: TestContext, allowed: number[]) {
  const saved = config.telegram.allowedUserIds;
  config.telegram.allowedUserIds = allowed;
  t.after(() => { config.telegram.allowedUserIds = saved; });
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  return new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
}

function initData(botToken: string, userId: number): string {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId }) });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret)
    .update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  return params.toString();
}

async function say(workflow: InvoiceWorkflow, text: string, userId = 123): Promise<string[]> {
  const bot = createBot(workflow);
  bot.botInfo = {
    id: 100, is_bot: true, first_name: 'TestBot', username: 'test_bot', can_join_groups: true,
    can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false
  };
  const replies: string[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage') replies.push((payload as { text: string }).text);
    return { ok: true, result: method === 'sendMessage' ? { message_id: 60 } : true } as any;
  });
  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1, date: 1700000000, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }],
      from: { id: userId, is_bot: false, first_name: 'T' }, chat: { id: userId, type: 'private', first_name: 'T' }
    }
  });
  return replies;
}

test('without a list of users the bot answers nobody but still tells them their id', async t => {
  const workflow = setup(t, []);
  const [refusal, ...rest] = await say(workflow, '/today');
  assert.match(refusal, /Доступ не настроен(?=.*ALLOWED_USER_IDS)(?=.*123)/s);
  assert.equal(rest.length, 0);
  assert.match((await say(workflow, '/id'))[0], /123/);
});

test('a listed user is served and others are refused', async t => {
  const workflow = setup(t, [123]);
  assert.match((await say(workflow, '/today'))[0], /Отчет|отчет/);
  assert.match((await say(workflow, '/today', 456))[0], /Доступ ограничен/);
});

test('without a list of users the Mini App API is closed, the page and health check are not', async t => {
  const workflow = setup(t, []);
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken: 'q', requireAuth: true, allowedUserIds: [] }));
  const headers = { Authorization: `tma ${initData('q', 123)}` };

  for (const path of ['/api/invoices/recent', '/api/invoice/latest', '/api/products']) {
    assert.equal((await request(path, { headers })).status, 403, path);
  }
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/webapp')).status, 200);
});
