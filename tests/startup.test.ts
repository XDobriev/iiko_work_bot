import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { Api, Bot } from 'grammy';
import { config } from '../src/config.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { GeminiAutopilot, rankModels, type AutopilotPlan } from '../src/gemini/model-selection.js';

test('Telegram starts while Gemini is warming up and stays available if the Mini App port is occupied', async t => {
  const blocker = http.createServer().listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => { blocker.close(() => resolve()); }));
  await once(blocker, 'listening');
  const address = blocker.address();
  assert.ok(address && typeof address !== 'string');

  const gemini = { ...config.gemini };
  const webapp = { ...config.webapp };
  const backup = { ...config.backup };
  const host = process.env.HOST;
  const onInterrupt = process.listeners('SIGINT');
  const onTerminate = process.listeners('SIGTERM');
  t.after(() => {
    Object.assign(config.gemini, gemini);
    Object.assign(config.webapp, webapp);
    Object.assign(config.backup, backup);
    if (host === undefined) delete process.env.HOST;
    else process.env.HOST = host;
    for (const listener of process.listeners('SIGINT')) {
      if (!onInterrupt.includes(listener)) process.off('SIGINT', listener);
    }
    for (const listener of process.listeners('SIGTERM')) {
      if (!onTerminate.includes(listener)) process.off('SIGTERM', listener);
    }
  });
  process.env.HOST = '127.0.0.1';
  Object.assign(config.webapp, { enabled: true, port: address.port });
  config.backup.enabled = false;
  config.gemini.apiKey = 'test-fixture';

  let finishWarmup!: (plan: AutopilotPlan) => void;
  t.mock.method(GeminiAutopilot.getInstance(), 'refresh', () =>
    new Promise<AutopilotPlan>(resolve => { finishWarmup = resolve; })
  );
  const pendingInvoices = t.mock.method(InvoicesRepository.prototype, 'getPendingTelegramInvoiceInputs');
  t.mock.method(Api.prototype, 'setMyCommands', async () => true);
  const polling = t.mock.method(Bot.prototype, 'start', async (options?: Parameters<Bot['start']>[0]) => {
    await options?.onStart?.({ username: 'test_bot' } as Bot['botInfo']);
  });

  const startup = await import('../src/index.js');
  assert.ok(startup);
  try {
    await setImmediate();
    assert.equal(polling.mock.callCount(), 1);
    assert.equal(pendingInvoices.mock.callCount(), 1);
    assert.equal(config.webapp.enabled, false);
  } finally {
    finishWarmup(rankModels([], config.gemini));
  }
});
