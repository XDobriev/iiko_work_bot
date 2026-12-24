import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData, InvoiceItem } from '../src/types/index.js';

const line = (name: string, extra: Partial<InvoiceItem> = {}): InvoiceItem => ({ name, qty: 2, unit: 'кг', price: 100, sum: 200, ...extra });
const invoice = (items: InvoiceItem[], extra: Partial<InvoiceData> = {}): InvoiceData =>
  ({ date: '10.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items, ...extra });

function setup(t: TestContext) {
  const db = getDatabase(':memory:');
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-blank-'));
  t.after(() => { db.close(); fs.rmSync(photosDir, { recursive: true, force: true }); });
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'fillet', name: 'Филе', unit: 'кг' }, { id: 'cheese', name: 'Сыр', unit: 'кг' }] });
  Object.assign(iiko, { getSuppliers: async () => [{ id: 'farm', name: 'Ферма' }] });
  let next: InvoiceData;
  let edited: InvoiceData;
  const recognizer = {
    recognize: async () => structuredClone(next), recognizeVoice: async () => structuredClone(next),
    recognizeEdit: async () => ({ data: structuredClone(edited), summary: 'Готово' }),
    recognizeVoiceEdit: async () => ({ data: structuredClone(edited), summary: 'Готово' })
  };
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer, photosDir });
  return {
    repo, iiko, workflow,
    photo: (data: InvoiceData) => { next = data; return workflow.processPhotoInvoice({ photoBuffer: Buffer.from('photo') }); },
    aiAnswer: (data: InvoiceData) => { edited = data; }
  };
}

test('blank lines survive every kind of edit and undo', async t => {
  const { photo, workflow, repo, aiAnswer } = setup(t);
  const { invoiceId, version } = await photo(invoice([line('Филе'), line('Сыр')], { blank_items: ['Лук', 'Укроп'] }));
  const blank = () => repo.getInvoiceData(invoiceId)!.blank_items;
  assert.deepEqual(blank(), ['Лук', 'Укроп']);

  assert.ok(workflow.saveFromEditor(invoiceId, { version, data: invoice([line('Филе', { price: 110, sum: 220 }), line('Сыр')]) }).success);
  assert.deepEqual(blank(), ['Лук', 'Укроп']);
  aiAnswer(invoice([line('Филе', { price: 120, sum: 240 }), line('Сыр')]));
  assert.ok((await workflow.applyHybridEdit(invoiceId, 'сделай филе чуть дороже, как договаривались')).success);
  assert.deepEqual([repo.getInvoiceData(invoiceId)!.items[0].price, blank()], [120, ['Лук', 'Укроп']]);
  assert.ok(workflow.deleteItem(invoiceId, 1).success);
  assert.deepEqual(blank(), ['Лук', 'Укроп']);
  assert.ok(workflow.undoEdit(invoiceId).success);
  assert.deepEqual([repo.getInvoiceData(invoiceId)!.items.length, blank()], [2, ['Лук', 'Укроп']]);
});

test('merged sheets keep the blank lines of both', async t => {
  const { photo, workflow, repo } = setup(t);
  const first = await photo(invoice([line('Филе')], { blank_items: ['Лук'] }));
  const second = await photo(invoice([line('Сыр')], { blank_items: ['Лук', 'Укроп'] }));
  assert.ok(workflow.mergeInvoices(first.invoiceId, second.invoiceId).success);
  assert.deepEqual(repo.getInvoiceData(first.invoiceId)!.blank_items, ['Лук', 'Укроп']);
});

test('blank lines never reach iiko', async t => {
  const { photo, workflow, iiko } = setup(t);
  const { invoiceId, version } = await photo(invoice([line('Филе')], { blank_items: ['Лук'] }));
  const sent = await workflow.confirmAndSync(invoiceId, version);
  assert.ok(sent.success, sent.message);
  const document = await iiko.getDocument('doc-guid-1');
  assert.deepEqual(document.lines.map(l => l.name), ['Филе']);
  assert.doesNotMatch(JSON.stringify(document), /Лук/);
});

test('a possibly lost line does not switch off the memory of the readable ones', async t => {
  const { photo, repo } = setup(t);
  for (const date of ['01.12.2026', '02.12.2026']) {
    const { invoiceId } = repo.saveInvoice(
      invoice([line('Филе упаковка', { qty: 20, price: 260, sum: 5200, iiko_product_id: 'fillet', iiko_product_name: 'Филе' })], { date }),
      { recognitionSource: invoice([line('Филе упаковка', { unit: 'шт', price: 2600, sum: 5200 })], { date, ocr_uncertain_fields: ['items'] }) });
    repo.updateInvoiceStatus(invoiceId, 'synced', String(100 + invoiceId));
  }
  const { data } = await photo(invoice([line('Филе упаковка', { unit: 'шт', price: 2600, sum: 5200 })], { ocr_uncertain_fields: ['items'] }));
  assert.deepEqual([data.items[0].iiko_product_id, data.items[0].qty, data.items[0].unit], ['fillet', 20, 'кг']);
});
