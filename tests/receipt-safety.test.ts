import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import type { InvoiceData } from '../src/types/index.js';

function setup(t: import('node:test').TestContext) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'meat', name: 'Мясо', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const data: InvoiceData = {
    supplier: 'Ферма', date: '09.06.2026', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Мясо', qty: 5.3, unit: 'кг', price: 600, sum: 3200 }]
  };
  return { repo, workflow, iiko, data };
}

test('editing a supplier number keeps the handwritten amount until the line is corrected', t => {
  const { repo, workflow, data } = setup(t);
  const { invoiceId } = repo.saveInvoice(data, { recognitionSource: data });
  const edited = workflow.saveFromEditor(invoiceId, { version: repo.getInvoiceVersion(invoiceId)!,
    data: { ...data, supplier_invoice_number: '00071', items: [{ ...data.items[0], sum: 3180 }] } });
  assert.equal(edited.success, true);
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].sum, 3200);
});

test('an explicit total overrides the photo even when the unit price stays the same', t => {
  const { repo, workflow, data } = setup(t);
  const { invoiceId } = repo.saveInvoice(data, { recognitionSource: data });
  const save = (qty: number, sum: number) => workflow.saveFromEditor(invoiceId, {
    version: repo.getInvoiceVersion(invoiceId)!,
    data: { ...data, items: [{ ...data.items[0], qty, sum, amount_input: 'sum' }] }
  });
  assert.equal(save(0, 3180).success, false);
  assert.equal(save(5.3, 3180).success, true);
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].sum, 3180);
  assert.equal(save(24, 1240).success, true);
  const item = repo.getInvoiceData(invoiceId)!.items[0];
  assert.equal(item.price, 1240 / 24);
  assert.equal(item.sum, 1240);
  assert.doesNotMatch(repo.getInvoice(invoiceId)!.invoice.raw_json!, /amount_input/);
});

test('whole-ruble rounding on the receipt preserves the written sum in the draft', async t => {
  const { repo, workflow, data, iiko } = setup(t);
  Object.assign(data.items[0], { qty: 0.75, price: 70, sum: 52 });
  data.items.push({ name: 'Мясо', qty: 1.25, unit: 'кг', price: 85, sum: 106 });
  const { invoiceId } = repo.saveInvoice(data, { recognitionSource: data });
  const edited = workflow.saveFromEditor(invoiceId, { version: repo.getInvoiceVersion(invoiceId)!,
    data: { ...data, supplier_invoice_number: '74' } });
  assert.ok(edited.success);
  assert.deepEqual(repo.getInvoiceData(invoiceId)!.items.map(i => [i.price, i.sum]), [[70, 52], [85, 106]]);
  const result = await workflow.confirmAndSync(invoiceId, repo.getInvoiceVersion(invoiceId)!);
  assert.ok(result.success, result.message);
  assert.deepEqual(iiko.drafts[0].lines.map(i => [i.price, i.sum, i.source?.price]),
    [[52 / 0.75, 52, 52 / 0.75], [84.8, 106, 84.8]]);
});

test('only whole rubles within half a ruble can be treated as receipt rounding', async t => {
  const { repo, workflow, data, iiko } = setup(t);
  for (const [price, sum] of [[52.51, 52], [52.5, 52.49], [0, 52], [51.49, 52]]) {
    Object.assign(data.items[0], { qty: 1, price, sum });
    const { invoiceId } = repo.saveInvoice(data, { recognitionSource: data });
    const result = await workflow.confirmAndSync(invoiceId, repo.getInvoiceVersion(invoiceId)!);
    assert.equal(result.success, false);
    assert.match(result.message || '', /сумму строки/);
  }
  assert.equal(iiko.drafts.length, 0);
});

test('a conflicting handwritten amount cannot reach iiko before a correction', async t => {
  const { repo, workflow, data, iiko } = setup(t);
  const { invoiceId } = repo.saveInvoice(data, { recognitionSource: data });
  const result = await workflow.confirmAndSync(invoiceId, repo.getInvoiceVersion(invoiceId)!);
  assert.equal(result.success, false);
  assert.match(result.message || '', /сумм/i);
  assert.equal(iiko.drafts.length, 0);
});

test('same supplier, date and incoming number prevent a second draft across cards', async t => {
  const { repo, workflow, data, iiko } = setup(t);
  data.items[0].sum = 3180;
  data.supplier_invoice_number = '00071';
  const send = async (invoice: InvoiceData) => {
    const { invoiceId } = repo.saveInvoice(invoice);
    return workflow.confirmAndSync(invoiceId, repo.getInvoiceVersion(invoiceId)!);
  };
  assert.equal((await send(data)).success, true);
  assert.equal(iiko.drafts[0].data.supplier_invoice_number, '00071');
  const again = await send({ ...data, date: '2026-06-09' });
  assert.equal(again.success, false);
  assert.match(again.message || '', /00071/);
  assert.equal(iiko.drafts.length, 1);
  assert.equal((await send({ ...data, supplier_invoice_number: '71' })).success, true);
});

test('demo corrections are excluded from the next photo prompt', t => {
  const { repo, data } = setup(t);
  const { invoiceId } = repo.saveInvoice(data, { recognitionSource: { ...data, supplier: 'Ферма старая' } });
  repo.updateInvoiceStatus(invoiceId, 'synced', 'MOCK-1');
  assert.deepEqual(repo.getRecognitionCorrections(), []);
});

test('uncertain photo names require an explicit product even for a confident catalog hit', async t => {
  const { repo, iiko, data } = setup(t);
  iiko.setProducts([{ id: 'jam', name: '|Т| Варенье Белая черешня', unit: 'шт' }]);
  data.items = [{ name: 'Белая черешня', qty: 3, unit: 'шт', price: 800, sum: 2400, ocr_uncertain_fields: ['name'] }];
  const recognizer = { recognize: async () => structuredClone(data),
    recognizeVoice: async () => data, recognizeEdit: async () => ({ data, summary: '' }),
    recognizeVoiceEdit: async () => ({ data, summary: '' }) };
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer, photosDir: 'data/test-default/receipt-safety/photos' });
  const result = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('receipt') });
  assert.equal(result.data.items[0].iiko_product_id, undefined);
  const blocked = await workflow.confirmAndSync(result.invoiceId, result.version);
  assert.equal(blocked.success, false);
  assert.equal(iiko.drafts.length, 0);
  const edit = await workflow.editCatalogLine(result.invoiceId, 0, result.version!, { productId: 'jam', remember: false });
  assert.ok(edit.success);
  assert.ok((await workflow.confirmAndSync(result.invoiceId, repo.getInvoiceVersion(result.invoiceId)!)).success);
});

test('missing OCR price and sum do not turn an unreadable line into a free delivery', async t => {
  const { repo, workflow, data, iiko } = setup(t);
  Object.assign(data.items[0], { price: 0, sum: 0, ocr_uncertain_fields: ['price', 'sum'] });
  const { invoiceId } = repo.saveInvoice(data, { recognitionSource: data });
  const result = await workflow.confirmAndSync(invoiceId, repo.getInvoiceVersion(invoiceId)!);
  assert.equal(result.success, false);
  assert.match(result.message || '', /цен/i);
  assert.equal(iiko.drafts.length, 0);
});

test('the restaurant name on a supplier form is not learned as its own supplier', async t => {
  const { repo, data, iiko } = setup(t);
  data.supplier = 'Бейни';
  const recognizer = { recognize: async () => structuredClone(data),
    recognizeVoice: async () => data, recognizeEdit: async () => ({ data, summary: '' }),
    recognizeVoiceEdit: async () => ({ data, summary: '' }) };
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer, photosDir: 'data/test-default/receipt-safety/photos' });
  const { data: result } = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('receipt') });
  assert.equal(result.supplier, 'Не указан');
  assert.ok(result.ocr_uncertain_fields?.includes('supplier'));
});

test('demo and incomplete split documents cannot train supplier or item hints', t => {
  const { repo, data } = setup(t);
  for (const label of ['MOCK-3', '0968 (Хоз склад: ошибка)']) {
    const { invoiceId } = repo.saveInvoice(data, { recognitionSource: data });
    repo.updateInvoiceStatus(invoiceId, 'synced', label);
  }
  assert.deepEqual(repo.getKnownItemsWithUnits(), []);
  assert.deepEqual(repo.getKnownSuppliers(), []);
});

test('same-number uploads cannot bypass a pending review or a partial split', async t => {
  const { repo, workflow, data, iiko } = setup(t);
  data.items[0].sum = 3180;
  data.supplier_invoice_number = '00071';
  const first = repo.saveInvoice(data).invoiceId;
  const token = repo.reserveForIiko(first, repo.getInvoice(first)!.invoice.raw_json)!;
  const other = repo.saveInvoice(data).invoiceId;
  const retry = () => workflow.confirmAndSync(other, repo.getInvoiceVersion(other)!);
  assert.equal((await retry()).success, false);
  assert.equal(repo.recordIikoKitchenDraft(first, token, '0145'), true);
  assert.equal(repo.allowIikoRetry(first, token), true);
  assert.equal((await retry()).success, false);
  assert.equal(iiko.drafts.length, 0);
});

test('ambiguous day and date on unnumbered forms stay in OCR history, not in the draft number', async t => {
  const { repo, iiko, data } = setup(t);
  data.supplier = 'Не указан';
  data.ocr_uncertain_fields = ['supplier', 'items'];
  data.date = '04.12.2026';
  const recognizer = { recognize: async () => structuredClone(data),
    recognizeVoice: async () => data, recognizeEdit: async () => ({ data, summary: '' }),
    recognizeVoiceEdit: async () => ({ data, summary: '' }) };
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer, photosDir: 'data/test-default/receipt-safety/photos' });
  for (const number of ['041226', '4', '00004', '004-12/26']) {
    data.supplier_invoice_number = number;
    const result = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from(number) });
    assert.equal(repo.getRecognitionSource(result.invoiceId)?.supplier_invoice_number, number);
    if (number === '4' || number === '041226') {
      assert.equal(result.data.supplier_invoice_number, undefined);
      assert.ok(result.data.ocr_uncertain_fields?.includes('supplier_invoice_number'));
      const edited = workflow.saveFromEditor(result.invoiceId, { version: result.version,
        data: { ...result.data, supplier_invoice_number: number } });
      assert.ok(edited.success);
      assert.equal(repo.getInvoiceData(result.invoiceId)?.supplier_invoice_number, number);
    } else assert.equal(result.data.supplier_invoice_number, number);
  }
  data.supplier = 'Ферма';
  data.ocr_uncertain_fields = [];
  data.supplier_invoice_number = '4';
  const result = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('clearly numbered') });
  assert.equal(result.data.supplier_invoice_number, '4');
});
