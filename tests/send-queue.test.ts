import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { invoiceVersion } from '../src/workflow/invoice-version.js';
import { SendQueue, SendQueueEvent } from '../src/workflow/send-queue.js';
import type { SyncInvoiceResult } from '../src/iiko/invoice-sync.js';

const offline: SyncInvoiceResult = { success: false, retryable: true, message: 'Нет связи с iiko' };

function harness(t: TestContext, results: SyncInvoiceResult[]) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг' }]
  }, { userId: 123, chatId: 123 });
  const state = { now: 1_000_000, busy: false, sent: 0 };
  const events: SendQueueEvent[] = [];
  const queue = new SendQueue(repo, async () => { state.sent++; return results.shift() ?? offline; },
    () => state.busy, () => state.now);
  queue.start(event => { events.push(event); });
  t.after(() => queue.stop());
  queue.add(invoiceId, invoiceVersion(repo.getInvoice(invoiceId)!.invoice.raw_json));
  return { repo, queue, invoiceId, state, events };
}

test('retries follow 30s, 1m, 2m, 5m and then every 10 minutes', async t => {
  const { repo, queue, invoiceId, state } = harness(t, []);
  for (const delay of [30_000, 60_000, 120_000, 300_000, 600_000, 600_000]) {
    const entry = repo.queuedSends.get(invoiceId)!;
    assert.equal(entry.nextAttemptAt - state.now, delay);
    state.now = entry.nextAttemptAt - 1;
    const before = state.sent;
    await queue.runDue();
    assert.equal(state.sent, before, 'too early');
    state.now = entry.nextAttemptAt;
    await queue.runDue();
    assert.equal(state.sent, before + 1);
  }
});

test('the job expires after two hours and says so once', async t => {
  const { repo, queue, invoiceId, state, events } = harness(t, []);
  const queuedAt = state.now;
  while (repo.queuedSends.get(invoiceId)) {
    state.now = repo.queuedSends.get(invoiceId)!.nextAttemptAt;
    await queue.runDue();
  }
  assert.ok(state.now - queuedAt <= 2 * 60 * 60 * 1000);
  assert.deepEqual(events.map(e => e.kind), ['expired']);
});

test('a job found after a long downtime expires without an attempt', async t => {
  const { queue, state, events } = harness(t, []);
  state.now += 3 * 60 * 60 * 1000;
  await queue.runDue();
  assert.equal(state.sent, 0);
  assert.deepEqual(events.map(e => e.kind), ['expired']);
});

test('success and a final refusal both remove the job and report the result', async t => {
  for (const result of [{ success: true, documentNumber: '0001' }, { success: false, message: 'Неизвестный поставщик' }]) {
    const { queue, invoiceId, state, events } = harness(t, [result]);
    state.now += 30_000;
    await queue.runDue();
    assert.equal(queue.has(invoiceId), false);
    assert.equal(events[0].kind, 'result');
  }
});

test('an attempt interrupted by a restart asks for a check instead of resending', async t => {
  const { repo, queue, invoiceId, state, events } = harness(t, []);
  repo.reserveForIiko(invoiceId, repo.getInvoice(invoiceId)!.invoice.raw_json);
  state.now += 30_000;
  await queue.runDue();
  assert.equal(state.sent, 0);
  assert.equal(queue.has(invoiceId), false);
  assert.equal(events[0].kind, 'interrupted');
});

test('a running attempt is neither repeated nor cancellable', async t => {
  const { queue, invoiceId, state } = harness(t, []);
  state.busy = true;
  state.now += 30_000;
  await queue.runDue();
  assert.equal(state.sent, 0);
  assert.equal(queue.cancel(invoiceId), false);
  state.busy = false;
  assert.equal(queue.cancel(invoiceId), true);
});

test('an unexpected send error keeps the job for the next attempt', async t => {
  const { repo, invoiceId, state } = harness(t, []);
  const queue = new SendQueue(repo, async () => { throw new Error('disk'); }, () => false, () => state.now);
  state.now += 30_000;
  await queue.runDue();
  assert.equal(repo.queuedSends.get(invoiceId)?.attempts, 2);
});
