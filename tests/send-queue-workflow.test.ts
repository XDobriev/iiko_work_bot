import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const kitchen: InvoiceData = {
  date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
  items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
};
const mixed: InvoiceData = {
  ...kitchen, total_written: 300,
  items: [...kitchen.items, { name: 'Перчатки латексные', qty: 1, price: 200, sum: 200, unit: 'уп', warehouse: 'household' }]
};

function setup(data: InvoiceData = kitchen, failing = (_warehouse?: string) => true) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const state = { now: 1_000_000, online: false };
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }, { id: 'p2', name: 'Перчатки латексные', unit: 'уп' }],
    failDraft: draft => !state.online && failing(draft.data.warehouse)
      ? { message: 'Нет связи с iiko', retryable: true } : undefined
  });
  const make = () => new InvoiceWorkflow({ repo, iiko, now: () => state.now });
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  return { repo, iiko, state, make, workflow: make(), invoiceId };
}

test('an unreachable iiko queues the invoice and it is sent when the link returns', async () => {
  const { repo, iiko, state, workflow, invoiceId } = setup();
  const result = await workflow.confirmAndSync(invoiceId);
  assert.equal(result.queued, true);
  assert.equal(workflow.editorInvoice(invoiceId)?.queued, true);

  state.online = true;
  state.now += 30_000;
  await workflow.sendQueue.runDue();
  assert.equal(iiko.drafts.length, 1);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
  assert.equal(workflow.sendQueue.has(invoiceId), false);
});

test('an edit or a rejection takes the invoice out of the queue', async () => {
  for (const change of ['edit', 'reject'] as const) {
    const { iiko, state, workflow, invoiceId } = setup();
    await workflow.confirmAndSync(invoiceId);
    if (change === 'edit') workflow.toggleWarehouse(invoiceId); else workflow.rejectInvoice(invoiceId);
    state.online = true;
    state.now += 30_000;
    await workflow.sendQueue.runDue();
    assert.equal(iiko.drafts.length, 0, change);
  }
});

test('a manual press while queued sends at once', async () => {
  const { iiko, state, workflow, invoiceId } = setup();
  await workflow.confirmAndSync(invoiceId);
  state.online = true;
  assert.equal((await workflow.confirmAndSync(invoiceId)).success, true);
  assert.equal(iiko.drafts.length, 1);
  assert.equal(workflow.sendQueue.has(invoiceId), false);
});

test('a press from an outdated card does not drop the queued version', async () => {
  const { workflow, invoiceId } = setup();
  await workflow.confirmAndSync(invoiceId);
  assert.equal((await workflow.confirmAndSync(invoiceId, '0000000000000000')).stale, true);
  assert.equal(workflow.sendQueue.has(invoiceId), true);
});

test('a mixed invoice repeats only the household part, also after a restart', async () => {
  const { repo, iiko, state, workflow, make, invoiceId } = setup(mixed, warehouse => warehouse === 'household');
  const first = await workflow.confirmAndSync(invoiceId);
  assert.equal(first.queued, true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'confirmed');

  state.online = true;
  state.now += 30_000;
  await make().sendQueue.runDue();
  assert.deepEqual(iiko.drafts.map(d => d.data.warehouse), ['kitchen', 'household']);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
});
