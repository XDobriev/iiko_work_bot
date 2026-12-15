import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { invoiceVersion } from '../src/workflow/invoice-version.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const tomatoes = (): InvoiceData => ({
  date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
  items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
});

function queued() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice(tomatoes(), { userId: 123, chatId: 123 });
  const version = invoiceVersion(repo.getInvoice(invoiceId)!.invoice.raw_json);
  repo.queuedSends.add({ invoiceId, version, attempts: 1, queuedAt: 10, nextAttemptAt: 20 });
  return { repo, workflow, invoiceId, version };
}

test('a queued send is stored, listed and marked in the work list', () => {
  const { repo, invoiceId, version } = queued();
  assert.deepEqual(repo.queuedSends.get(invoiceId), { invoiceId, version, attempts: 1, queuedAt: 10, nextAttemptAt: 20 });
  assert.equal(repo.queuedSends.list().length, 1);
  assert.equal(repo.getInvoiceWorkList(123, 8, 0).invoices[0].queued, true);
  assert.equal(repo.queuedSends.remove(invoiceId), true);
  assert.equal(repo.getInvoiceWorkList(123, 8, 0).invoices[0].queued, false);
});

test('a card message update keeps the queue, an edit drops it', () => {
  const { repo, workflow, invoiceId } = queued();
  workflow.updateInvoiceTelegramMessage(invoiceId, 123, 55);
  assert.ok(repo.queuedSends.get(invoiceId));
  assert.equal(workflow.toggleWarehouse(invoiceId).success, true);
  assert.equal(repo.queuedSends.get(invoiceId), undefined);
});

test('rejecting or syncing an invoice drops the queue entry', () => {
  for (const status of ['rejected', 'synced'] as const) {
    const { repo, invoiceId } = queued();
    repo.updateInvoiceStatus(invoiceId, status);
    assert.equal(repo.queuedSends.get(invoiceId), undefined, status);
  }
});
