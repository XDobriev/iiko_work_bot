import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { IikoRelay } from '../src/iiko/relay.js';

const key = 'b'.repeat(64);
const digest = createHash('sha256').update(key).digest('hex');

test('relay rejects invalid settings, other destinations and plaintext', () => {
  assert.throws(() => new IikoRelay('invalid'), /IIKO_RELAY_SHA256/);
  const relay = new IikoRelay(digest);
  for (const [hostname, port, protocol] of [
    ['other.test', '443', 'https:'], ['beyni.iikoweb.ru', '80', 'https:'], ['beyni.iikoweb.ru', '443', 'http:']
  ]) {
    let rejected = false;
    relay.connect({ hostname, port, protocol }, err => { rejected = !!err; });
    assert.ok(rejected);
  }
});

test('only an authorized VPS receives the TLS handshake, with no plaintext HTTP request', async t => {
  const relay = new IikoRelay(digest);
  const server = createServer();
  relay.attach(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/iiko-connect';
  const refused = new WebSocket(url, { headers: { authorization: 'Bearer ' + 'c'.repeat(64) } });
  const [err] = await once(refused, 'error');
  assert.match(err.message, /403/);
  const peer = new WebSocket(url, { headers: { authorization: 'Bearer ' + key } });
  t.after(() => peer.terminate());
  await once(peer, 'open');
  const message = once(peer, 'message');
  const result = new Promise<unknown>(resolve => {
    relay.connect({ hostname: 'beyni.iikoweb.ru', port: '443', protocol: 'https:' }, e => resolve(e));
  });
  const [frame] = await message;
  assert.equal(frame[0], 22);
  assert.ok(frame.includes('beyni.iikoweb.ru'));
  assert.ok(!frame.includes('POST '));
  peer.terminate();
  assert.ok(await result);
});
