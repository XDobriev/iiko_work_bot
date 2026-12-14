import test from 'node:test';
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { iikoConnector, iikoDispatcher } from '../src/iiko/connection.js';
import { Agent, ProxyAgent, getGlobalDispatcher } from 'undici';
import type { buildConnector } from 'undici';

const target = { hostname: 'iiko.test', protocol: 'https:', port: '443' };

test('only iiko gets a CONNECT dispatcher, direct connections remain the default', async () => {
  const global = getGlobalDispatcher();
  const direct = iikoDispatcher();
  const proxy = iikoDispatcher('https://iiko:local-token@proxy.test:8443', 'https://restaurant.test');
  try {
    assert.ok(direct instanceof Agent);
    assert.ok(proxy instanceof ProxyAgent);
    assert.equal(getGlobalDispatcher(), global);
  } finally {
    await Promise.all([direct.destroy(), proxy.destroy()]);
  }
});

test('an unsafe proxy fails closed without echoing credentials', () => {
  assert.throws(() => iikoDispatcher(undefined, 'https://restaurant.test', 'invalid'), /IIKO_HTTPS_PROXY/);
  assert.throws(() => iikoDispatcher('https://iiko:local-token@proxy.test', 'https://restaurant.test', 'invalid'), /IIKO_HTTPS_PROXY/);
  for (const [url, destination] of [
    ['http://iiko:local-token@proxy.test', 'https://restaurant.test'],
    ['https://proxy.test', 'https://restaurant.test'],
    ['https://iiko:local-token@proxy.test/path', 'https://restaurant.test'],
    ['https://iiko:local-token@proxy.test', 'http://restaurant.test'],
    ['local-token', 'https://restaurant.test']
  ]) {
    assert.throws(() => iikoDispatcher(url, destination), { message: 'Проверьте IIKO_HTTPS_PROXY и HTTPS-адрес iiko.' });
  }
});

test('a stalled TCP attempt does not hold a working connection behind a timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = new Socket();
  const ready = new Socket();
  t.after(() => { slow.destroy(); ready.destroy(); });
  let first: buildConnector.Callback | undefined;
  const dial = (_: buildConnector.Options, cb: buildConnector.Callback) => {
    if (!first) { first = cb; return slow; }
    cb(null, ready);
    return ready;
  };
  const handedOff: Socket[] = [];
  iikoConnector(dial, dial)(target, (err, socket) => {
    assert.ifError(err);
    handedOff.push(socket!);
  });
  t.mock.timers.tick(1000);
  assert.equal(handedOff.length, 1);
  assert.equal(handedOff[0], ready);
  assert.equal(slow.destroyed, true);
  first!(null, slow);
  t.mock.timers.tick(30000);
  assert.equal(handedOff.length, 1);
  assert.equal(ready.destroyed, false);
});

test('TCP black hole reports one failure in time for safe read recovery', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opened: Socket[] = [];
  const dial = (_: buildConnector.Options, cb: buildConnector.Callback) => {
    const socket = new Socket();
    opened.push(socket);
    socket.on('error', err => cb(err, null));
    return socket;
  };
  const failures: string[] = [];
  iikoConnector(dial, dial)(target, (err, _socket) => { failures.push((err as NodeJS.ErrnoException)?.code || 'unexpected'); });
  for (let i = 0; i < 45; i++) t.mock.timers.tick(100);
  assert.deepEqual(failures, ['UND_ERR_CONNECT_TIMEOUT']);
  assert.ok(opened.length <= 4 && opened.every(socket => socket.destroyed));
});
