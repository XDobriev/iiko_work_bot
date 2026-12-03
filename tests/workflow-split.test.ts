import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const TEST_SPLIT_DB = './data/test_split.db';

function createTestRepo(): InvoicesRepository {
  if (fs.existsSync(TEST_SPLIT_DB)) {
    try { fs.unlinkSync(TEST_SPLIT_DB); } catch {}
  }
  const db = getDatabase(TEST_SPLIT_DB);
  return new InvoicesRepository(db);
}

test('InvoiceWorkflow splits mixed invoices into 2 iiko draft documents', async () => {
  const repo = createTestRepo();

  const iiko = new InMemoryIikoTransport();
  const created = () => iiko.drafts.map(d => d.data);

  const workflow = new InvoiceWorkflow({
    repo,
    iiko
  });

  const mixedData: InvoiceData = {
    date: '15.11.2026',
    supplier: 'Метро Кэш энд Керри',
    warehouse: 'kitchen',
    items: [
      { name: 'Сыр Гауда', qty: 2, price: 500, sum: 1000, warehouse: 'kitchen' },
      { name: 'Помидоры', qty: 5, price: 150, sum: 750, warehouse: 'kitchen' },
      { name: 'Перчатки нитриловые', qty: 3, price: 250, sum: 750, warehouse: 'household' },
      { name: 'Салфетки бумажные', qty: 10, price: 40, sum: 400, warehouse: 'household' }
    ]
  };

  const { invoiceId } = repo.saveInvoice(mixedData);

  const syncRes = await workflow.confirmAndSync(invoiceId);

  assert.strictEqual(syncRes.success, true);
  assert.strictEqual(syncRes.isSplit, true);
  assert.strictEqual(created().length, 2, 'Must create two iiko drafts');

  // Verify first invoice is Kitchen
  assert.strictEqual(created()[0].warehouse, 'kitchen');
  assert.strictEqual(created()[0].items.length, 2);
  assert.strictEqual(created()[0].items[0].name, 'Сыр Гауда');
  assert.strictEqual(created()[0].items[1].name, 'Помидоры');

  // Verify second invoice is Household
  assert.strictEqual(created()[1].warehouse, 'household');
  assert.strictEqual(created()[1].items.length, 2);
  assert.strictEqual(created()[1].items[0].name, 'Перчатки нитриловые');
  assert.strictEqual(created()[1].items[1].name, 'Салфетки бумажные');

  // Verify both document numbers returned
  assert.strictEqual(syncRes.documentNumbers?.kitchen, 'DOC-0001');
  assert.strictEqual(syncRes.documentNumbers?.household, 'DOC-0002');

  // Verify DB updated
  const updated = repo.getInvoice(invoiceId);
  assert.strictEqual(updated?.invoice.status, 'synced');
  assert.match(updated?.invoice.iiko_document_id || '', /DOC-0001/);
  assert.match(updated?.invoice.iiko_document_id || '', /DOC-0002/);
});

test('InvoiceWorkflow creates 1 document when invoice items belong to single category', async () => {
  const repo = createTestRepo();

  const iiko = new InMemoryIikoTransport();
  const created = () => iiko.drafts.map(d => d.data);

  const workflow = new InvoiceWorkflow({
    repo,
    iiko
  });

  const kitchenOnly: InvoiceData = {
    date: '15.11.2026',
    supplier: 'Овощи Базар',
    warehouse: 'kitchen',
    items: [
      { name: 'Огурцы', qty: 10, price: 100, sum: 1000, warehouse: 'kitchen' },
      { name: 'Томаты', qty: 5, price: 150, sum: 750, warehouse: 'kitchen' }
    ]
  };

  const { invoiceId } = repo.saveInvoice(kitchenOnly);
  const syncRes = await workflow.confirmAndSync(invoiceId);

  assert.strictEqual(syncRes.success, true);
  assert.strictEqual(syncRes.isSplit, false);
  assert.strictEqual(created().length, 1);
  assert.strictEqual(created()[0].warehouse, 'kitchen');
  assert.strictEqual(syncRes.documentNumber, 'DOC-0001');
});

test('toggleWarehouse switches single category invoice items and sends to toggled warehouse', async () => {
  const repo = createTestRepo();
  const iiko = new InMemoryIikoTransport();
  const created = () => iiko.drafts.map(d => d.data);

  const workflow = new InvoiceWorkflow({
    repo,
    iiko
  });

  const { invoiceId } = repo.saveInvoice({
    date: '15.11.2026',
    supplier: 'Овощи Базар',
    warehouse: 'kitchen',
    items: [
      { name: 'Огурцы', qty: 10, price: 100, sum: 1000, warehouse: 'kitchen' }
    ]
  });

  const toggleRes = workflow.toggleWarehouse(invoiceId);
  assert.strictEqual(toggleRes.success, true);
  assert.strictEqual(toggleRes.newWarehouse, 'household');

  const syncRes = await workflow.confirmAndSync(invoiceId);
  assert.strictEqual(syncRes.success, true);
  assert.strictEqual(created().length, 1);
  assert.strictEqual(
    created()[0].warehouse,
    'household',
    'Invoice sent to iiko must be household after toggle!'
  );
});

