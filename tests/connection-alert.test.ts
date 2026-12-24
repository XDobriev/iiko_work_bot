import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IikoConnectionAlert } from '../src/bot/connection-alert.js';
import { IikoClient } from '../src/iiko/client.js';

const MINUTE = 60_000;

function setup() {
  const state = { at: 0, up: true, telegramUp: true, sent: [] as string[], timers: [] as Array<{ fn: () => void; ms: number }> };
  const alert = new IikoConnectionAlert({
    check: async () => { if (!state.up) throw new TypeError('fetch failed'); },
    send: async text => {
      if (!state.telegramUp) throw new Error('Telegram недоступен');
      state.sent.push(text);
    },
    log: () => {},
    now: () => state.at,
    setTimer: (fn, ms) => state.timers.push({ fn, ms }),
    clearTimer: () => {}
  });
  const at = async (minutes: number) => { state.at = minutes * MINUTE; await alert.runOnce(); };
  return { state, alert, at };
}

test('the admin is told once when iiko has been unreachable for ten minutes', async () => {
  const { state, at } = setup();
  await at(0);
  state.up = false;
  for (const minute of [2, 4, 11]) await at(minute);
  assert.deepEqual(state.sent, []);
  await at(12);
  assert.equal(state.sent.length, 1);
  assert.match(state.sent[0], /Нет связи с iiko/);
  assert.match(state.sent[0], /10 мин/);
  await at(14);
  await at(60);
  assert.equal(state.sent.length, 1);
});

test('the admin is told when the connection is back and how long it was missing', async () => {
  const { state, at } = setup();
  state.up = false;
  await at(0);
  await at(10);
  state.up = true;
  await at(85);
  assert.equal(state.sent.length, 2);
  assert.match(state.sent[1], /Связь с iiko восстановлена/);
  assert.match(state.sent[1], /1 ч 25 мин/);
  await at(87);
  assert.equal(state.sent.length, 2);
});

test('a short break sends nothing and does not count towards the next one', async () => {
  const { state, at } = setup();
  state.up = false;
  await at(0);
  await at(8);
  state.up = true;
  await at(9);
  state.up = false;
  await at(10);
  await at(18);
  assert.deepEqual(state.sent, []);
});

test('a message Telegram did not take is sent at the next check', async () => {
  const { state, at } = setup();
  state.up = false;
  await at(0);
  state.telegramUp = false;
  await at(10);
  state.telegramUp = true;
  await at(12);
  assert.equal(state.sent.length, 1);
  state.up = true;
  state.telegramUp = false;
  await at(14);
  state.telegramUp = true;
  await at(16);
  assert.equal(state.sent.length, 2);
  assert.match(state.sent[1], /14 мин/);
});

test('checks repeat until stopped', async () => {
  const { state, alert } = setup();
  const settle = () => new Promise(resolve => setImmediate(resolve));
  alert.start();
  assert.equal(state.timers.length, 1);
  state.timers[0].fn();
  await settle();
  assert.equal(state.timers.length, 2);
  assert.equal(state.timers[1].ms, 2 * MINUTE);
  alert.stop();
  state.timers[1].fn();
  await settle();
  assert.equal(state.timers.length, 2);
});

test('the connection check asks iiko for a page without logging in', async t => {
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const calls: string[] = [];
  let status = 302;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    calls.push(`${init?.method} ${new URL(input).pathname} ${init?.redirect}`);
    return new Response(null, { status });
  });
  await client.checkConnection();
  assert.deepEqual(calls, ['GET / manual']);

  status = 502;
  await assert.rejects(client.checkConnection(), /502/);
});

test('the connection check fails when iiko cannot be reached', async t => {
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(client.checkConnection(), /fetch failed/);
});
