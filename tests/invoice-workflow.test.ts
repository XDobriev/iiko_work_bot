import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InvoiceData } from '../src/types/index.js';
import type { InvoiceRecognizer, RecognizerOptions } from '../src/gemini/recognizer.js';
import { IikoClient } from '../src/iiko/client.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';

const TEST_DB_PATH = './data/test_workflow.db';
const TEST_PHOTOS_DIR = './data/test_workflow_photos';

class MockRecognizer implements InvoiceRecognizer {
  readonly photoOptions: RecognizerOptions[] = [];

  constructor(private mockData: InvoiceData) {}

  async recognizeEdit(): Promise<{ data: InvoiceData; summary: string }> {
    throw new Error('not used');
  }

  async recognizeVoiceEdit(): Promise<{ data: InvoiceData; summary: string }> {
    throw new Error('not used');
  }

  async recognize(_photo: Buffer, options?: RecognizerOptions): Promise<InvoiceData> {
    if (options) this.photoOptions.push(options);
    return JSON.parse(JSON.stringify(this.mockData));
  }

  async recognizeVoice(): Promise<InvoiceData> {
    return JSON.parse(JSON.stringify(this.mockData));
  }
}

test('one mixed photo yields two drafts, reuses approved sizes and container, checks prices and stale tara', async t => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-mixed-test-'));
  t.after(() => { db.close(); fs.rmSync(photosDir, { recursive: true, force: true }); });
  const supplier = 'ИП Оздоев (Пчелка)';
  const containers = [{ id: 'case', name: 'ящ-6 шт', count: 5.4 }, { id: 'small', name: 'упаковка-900 гр', count: 0.9 }];
  const products = [
    { id: 'kefir', name: '|Т| Кефир', unit: 'л', containers },
    { id: 'glove', name: '|Т| Перчатки черные', unit: 'шт' },
    { id: 'foil', name: '|Т| Фольга', unit: 'шт' }
  ];
  const iiko = new InMemoryIikoTransport({ products });
  Object.assign(iiko, { getSuppliers: async () => [{ name: supplier }, { name: 'Другой' }] });
  const source: InvoiceData = {
    date: '01.12.2026', supplier, warehouse: 'kitchen', total_written: 2532,
    items: [
      { name: 'Кефир', qty: 2, price: 96, sum: 192, unit: 'шт', warehouse: 'kitchen' },
      { name: 'Перчатки M', qty: 2, price: 220, sum: 440, unit: 'уп' },
      { name: 'Перчатки L', qty: 2, price: 220, sum: 440, unit: 'уп' },
      { name: 'Фольга', qty: 2, price: 730, sum: 1460, unit: 'шт', warehouse: 'household' }
    ]
  };
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer: new MockRecognizer(source), photosDir });
  const photo = () => workflow.processPhotoInvoice({ photoBuffer: Buffer.from(source.date) });
  const first = await photo();
  assert.match(first.cardText, /№1: в iiko учёт в л.*Тара: ящ-6 шт · 5,4 л.*упаковка-900 гр · 0,9 л/s);
  assert.equal(first.data.items[0].qty, 2);
  assert.equal(first.data.items[0].package_conversion, undefined);
  assert.deepEqual(first.data.items.slice(1, 3).map(i => [i.iiko_product_id, i.unit, i.qty, i.warehouse]),
    [['glove', 'шт', 2, 'household'], ['glove', 'шт', 2, 'household']]);
  const edit = await workflow.editCatalogLine(first.invoiceId, 0, first.version!,
    { containerId: 'small', count: 0.9, unit: 'л', remember: false });
  assert.equal(edit.success, true, edit.message);
  const card = workflow.getInvoiceCard(first.invoiceId)!.cardText;
  assert.match(card, /тара iiko «упаковка-900 гр» · 2 шт × 0,9 л = 1,8 л/);
  assert.doesNotMatch(card, /ящ-6 шт/);
  const sent = await workflow.confirmAndSync(first.invoiceId, repo.getInvoiceVersion(first.invoiceId)!);
  assert.equal(sent.success, true, sent.message);
  assert.deepEqual(iiko.drafts.map(d => [d.data.warehouse, d.lines.reduce((a,l) => a + l.sum, 0)]),
    [['kitchen', 192], ['household', 2340]]);
  assert.equal(iiko.drafts[0].lines[0].qty, 1.8);
  source.date = '03.12.2026';
  Object.assign(source.items[0], { price: 0, sum: 0, ocr_uncertain_fields: ['price','sum'] });
  const second = await photo();
  const bottle = second.data.items[0];
  assert.deepEqual([bottle.package_conversion?.containerId, bottle.qty, bottle.unit, bottle.sum, bottle.supplier_price?.filled],
    ['small', 1.8, 'л', 192, true]);
  assert.match(second.cardText, /проверьте подставленную цену/);
  Object.assign(source.items[0], { qty: 6, price: 96, sum: 192, ocr_uncertain_fields: [] });
  const ambiguous = await photo();
  assert.equal(ambiguous.data.items[0].qty, 2);
  assert.equal(ambiguous.data.items[0].supplier_price?.calculatedQty, true);
  assert.deepEqual(ambiguous.data.items[0].ocr_uncertain_fields, ['qty']);
  Object.assign(source.items[0], { qty: 2, price: 101, sum: 202, ocr_uncertain_fields: [] });
  source.date = '04.12.2026';
  const changed = await photo();
  assert.equal(changed.data.items[0].sum, 202);
  assert.equal(changed.data.items[0].supplier_price?.price, 96);
  containers[1].count = 1;
  assert.equal((await workflow.confirmAndSync(changed.invoiceId, changed.version)).success, false);
  assert.equal(iiko.drafts.length, 2);
  assert.equal((await photo()).data.items[0].package_conversion, undefined);
  source.supplier = 'Другой';
  const other = await photo();
  assert.equal(other.data.items[1].iiko_product_id, undefined);
  assert.equal(other.data.items[0].supplier_price, undefined);
});

test('cached container hints follow the exact product on the Telegram card without changing the invoice', t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new IikoClient() });
  const product = { id: 'cream', name: 'Сметана', unit: 'кг',
    containers: [{ id: 'bucket', name: 'Ведро <А> & Б', count: 2.5 }] };
  repo.iikoReferences.save('products', [product, { ...product, id: 'other', containers: [] }]);
  const { invoiceId } = repo.saveInvoice({ date: '01.12.2026', supplier: 'Ферма', warehouse: 'kitchen',
    total_written: 760, items: [{ name: 'Сметана', iiko_product_id: product.id, iiko_product_name: product.name,
      qty: 2, price: 380, sum: 760, unit: 'шт' }] });
  const before = repo.getInvoiceData(invoiceId)!;
  const card = workflow.getInvoiceCard(invoiceId)!;
  assert.match(card.cardText, /№1: в iiko учёт в кг.*Тара: Ведро &lt;А&gt; &amp; Б · 2,5 кг/s);
  assert.deepEqual(repo.getInvoiceData(invoiceId), before);
  const saved = workflow.saveFromEditor(invoiceId, { version: repo.getInvoiceVersion(invoiceId)!,
    data: { ...before, items: [{ ...before.items[0], iiko_product_id: 'other' }] } });
  assert.equal(saved.success, true);
  assert.doesNotMatch(saved.cardText!, /Ведро/);
  assert.doesNotMatch(workflow.getInvoiceCard(invoiceId)!.cardText, /Ведро/);
});

test('only approved photo corrections are offered to Gemini for the next invoice', async t => {
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-recognition-test-'));
  t.after(() => fs.rmSync(photosDir, { recursive: true, force: true }));
  const data: InvoiceData = {
    date: '08.12.2026', supplier: 'Зелённая ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Луд репч', unit: 'кг', qty: 2, price: 90, sum: 180 }]
  };
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук репчатый', unit: 'кг' }] });
  const first = new InvoiceWorkflow({ repo, iiko, recognizer: new MockRecognizer(data), photosDir });
  const photo = await first.processPhotoInvoice({ photoBuffer: Buffer.from('original') });
  const edited = first.saveFromEditor(photo.invoiceId, {
    version: photo.version,
    data: { ...photo.data, supplier: 'Зелёная ферма', items: [{ ...photo.data.items[0], name: 'Лук репчатый' }] }
  });
  assert.equal(edited.success, true);
  assert.deepEqual(repo.getRecognitionCorrections(), []);
  assert.deepEqual(repo.getKnownItemsWithUnits(), []);
  assert.equal((await first.confirmAndSync(photo.invoiceId, edited.version)).success, true);

  const nextRecognizer = new MockRecognizer(data);
  const next = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko, recognizer: nextRecognizer, photosDir });
  await next.processPhotoInvoice({ photoBuffer: Buffer.from('next invoice') });
  assert.deepEqual(nextRecognizer.photoOptions[0].knownSuppliers, ['Зелёная ферма']);
  assert.deepEqual(nextRecognizer.photoOptions[0].knownItemsWithUnits, [{ name: 'Лук репчатый', unit: 'кг' }]);
  assert.deepEqual(nextRecognizer.photoOptions[0].recognitionCorrections, [
    { field: 'supplier', recognized: 'Зелённая ферма', approved: 'Зелёная ферма' },
    { field: 'item', recognized: 'Луд репч · кг', approved: 'Лук репчатый · кг', supplier: 'Зелёная ферма' }
  ]);
});

test('photo intake uses canonical iiko suppliers and leaves unverified product names as recognized', async () => {
  const data: InvoiceData = {
    date: '08.12.2026', supplier: 'ООО «Ферма»', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук от фермера', qty: 1, price: 90, sum: 90 }]
  };
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const transport = new InMemoryIikoTransport();
  const workflow = new InvoiceWorkflow({ repo, iiko: transport, recognizer: new MockRecognizer(data) });
  Object.assign(transport, { getSuppliers: async () => [{ id: 'farm', name: 'ООО Ферма' }] });
  repo.saveInvoice(data);

  const result = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('original') });
  assert.equal(result.data.supplier, 'ООО Ферма');
  assert.equal(result.data.items[0].iiko_product_name, undefined);
  const references = await workflow.editorReferences();
  assert.deepEqual(references.suppliers, ['ООО Ферма']);
  assert.deepEqual(references.catalogProducts, []);
  assert.ok(references.knownItems.includes(data.items[0].name));
});

test('printed chicken breast line keeps its source text and displays the actual iiko product', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-catalog-test-'));
  t.after(() => fs.rmSync(photosDir, { recursive: true, force: true }));
  const name = 'Филе кур. грудки ОХЛАЖДЕННОЕ';
  const data: InvoiceData = {
    date: '02.12.2026', supplier: 'Fast Food Market', warehouse: 'kitchen', total_written: 5200,
    items: [{ name, qty: 1, unit: 'шт', price: 5200, sum: 5200 }]
  };
  const iiko = new InMemoryIikoTransport({ products: [
    { id: 'chicken-fillet', name: '|Т| Куриное филе', unit: 'кг' },
    { id: 'fish-fillet', name: '|Т| Тунец филе', unit: 'кг' }
  ] });
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko, recognizer: new MockRecognizer(data), photosDir });

  const result = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('original') });
  assert.equal(result.data.items[0].name, name);
  assert.equal(result.data.items[0].unit, 'шт');
  assert.equal(result.data.items[0].iiko_product_id, 'chicken-fillet');
  assert.match(result.cardText, /↳ iiko: Куриное филе/);
  assert.match(workflow.getInvoiceCard(result.invoiceId)?.cardText || '', /↳ iiko: Куриное филе/);

  const analysis = await workflow.matchItem(name, 'шт');
  assert.equal(analysis.match?.unitMismatch, true);
  assert.equal(analysis.match?.product.unit, 'кг');
  assert.notEqual((await workflow.matchItem('Филе кур. грудки замороженное')).status, 'matched');
});

test('a configured supplier package converts the matched photo line without changing the amount or source', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-package-test-'));
  t.after(() => fs.rmSync(photosDir, { recursive: true, force: true }));
  const data: InvoiceData = {
    date: '02.12.2026', supplier: 'Fast-Food Market', warehouse: 'kitchen', total_written: 5200,
    items: [{ name: 'Филе кур. грудки охлажденное', qty: 1, unit: 'шт', price: 5200, sum: 5200 }]
  };
  const previous = config.iiko.packageRules;
  t.after(() => { config.iiko.packageRules = previous; });
  config.iiko.packageRules = [{
    supplier: 'Fast Food Market', item: data.items[0].name, product: '|Т| Куриное филе',
    sourceUnit: 'шт', unitsPerPackage: 10, targetUnit: 'кг'
  }];
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'chicken-fillet', name: '|Т| Куриное филе', unit: 'кг' }] });
  Object.assign(iiko, { getSuppliers: async () => [{ id: 'fast-food', name: 'Fast Food Market' }, { id: 'other', name: 'Другой поставщик' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer: new MockRecognizer(data), photosDir });

  const invoice = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('original') });
  const { qty, unit, price, sum, iiko_product_id: productId } = invoice.data.items[0];
  assert.deepEqual({ qty, unit, price, sum, productId }, { qty: 10, unit: 'кг', price: 520, sum: 5200, productId: 'chicken-fillet' });
  assert.match(workflow.getInvoiceCard(invoice.invoiceId)?.cardText || '', /1 шт × 10 кг = 10 кг/);
  const source = db.prepare('SELECT recognition_source FROM invoices WHERE id = ?').get(invoice.invoiceId);
  assert.equal(JSON.parse(String(source?.recognition_source)).items[0].qty, 1);
  assert.equal((await workflow.confirmAndSync(invoice.invoiceId, invoice.version)).success, true);
  assert.equal(iiko.drafts[0].lines[0].productId, 'chicken-fillet');
  assert.equal(iiko.drafts[0].lines[0].qty, 10);
  assert.equal(iiko.drafts[0].lines[0].price, 520);
  assert.equal(iiko.drafts[0].lines[0].sum, 5200);

  const other = new InvoiceWorkflow({ repo, iiko, recognizer: new MockRecognizer({ ...data, supplier: 'Другой поставщик' }), photosDir });
  const otherInvoice = await other.processPhotoInvoice({ photoBuffer: Buffer.from('other invoice') });
  assert.equal(otherInvoice.data.items[0].qty, 1);
  assert.equal(otherInvoice.data.items[0].unit, 'шт');

  const uncertain = new InvoiceWorkflow({ repo, iiko, recognizer: new MockRecognizer({ ...data, items: [
    { ...data.items[0], ocr_uncertain_fields: ['qty'] }
  ] }), photosDir });
  const unclearInvoice = await uncertain.processPhotoInvoice({ photoBuffer: Buffer.from('uncertain invoice') });
  assert.equal(unclearInvoice.data.items[0].package_conversion, undefined);
});

test('six checked lines split into two drafts, keeping the supplier reference separate from both iiko numbers', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const supplier = 'ИП Оздоев (Пчелка)';
  const iiko = new InMemoryIikoTransport({ products: [
    { id: 'cream', name: 'Сметана', unit: 'кг', containers: [{ id: 'bucket', name: 'Ведро', count: 2.5 }] },
    { id: 'milk', name: 'Молоко', unit: 'л' },
    { id: 'kefir', name: 'Кефир', unit: 'л' },
    { id: 'foil', name: 'Фольга', unit: 'шт' },
    { id: 'glove', name: 'Перчатки черные', unit: 'шт' }
  ] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '01.12.2026', supplier, warehouse: 'kitchen', total_written: 5292,
    items: [
      { name: 'Фольга', qty: 2, price: 730, sum: 1460, unit: 'шт', warehouse: 'household' },
      ...['M', 'L'].map(size => ({ name: 'Перчатки ' + size, iiko_product_id: 'glove', iiko_product_name: 'Перчатки черные',
        qty: 2, price: 220, sum: 440, unit: 'шт', warehouse: 'household' as const })),
      { name: 'Сметана', iiko_product_id: 'cream', qty: 5, price: 152, sum: 760, unit: 'кг', warehouse: 'kitchen',
        package_conversion: { supplier, productId: 'cream', sourceQty: 2, sourceUnit: 'ведро',
          unitsPerPackage: 2.5, targetUnit: 'кг', containerId: 'bucket' } },
      { name: 'Молоко', qty: 16, price: 125, sum: 2000, unit: 'л', warehouse: 'kitchen' },
      { name: 'Кефир', qty: 2, price: 96, sum: 192, unit: 'л', warehouse: 'kitchen' }
    ]
  });
  assert.equal(repo.getInvoiceData(invoiceId)?.supplier_invoice_number, undefined);
  const oldVersion = repo.getInvoiceVersion(invoiceId)!;
  const edit = workflow.applyTextEdit(invoiceId, 'Номер накладной: № 00А-7/1');
  assert.match(edit.cardText || '', /00А-7\/1/);
  assert.equal((await workflow.confirmAndSync(invoiceId, oldVersion)).stale, true);
  const result = await workflow.confirmAndSync(invoiceId, repo.getInvoiceVersion(invoiceId)!);
  assert.equal(result.success, true, result.message);
  assert.deepEqual(result.documentNumbers, { kitchen: 'DOC-0001', household: 'DOC-0002' });
  assert.deepEqual(iiko.drafts.map(d => [d.data.warehouse, d.data.supplier_invoice_number,
    d.lines.map(l => l.productId), d.lines.reduce((a, l) => a + l.sum, 0)]), [
    ['kitchen', '00А-7/1', ['cream', 'milk', 'kefir'], 2952],
    ['household', '00А-7/1', ['foil', 'glove', 'glove'], 2340]
  ]);
});

test('approved photo corrections teach supplier packaging without a remember command', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-learning-test-'));
  t.after(() => fs.rmSync(photosDir, { recursive: true, force: true }));
  const supplier = 'Fast Food Market';
  const name = 'Филе кур. грудки охлажденное';
  const source: InvoiceData = {
    date: '04.12.2026', supplier, warehouse: 'kitchen', total_written: 5200,
    items: [{ name, qty: 1, unit: 'шт', price: 5200, sum: 5200 }]
  };
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'chicken-fillet', name: '|Т| Куриное филе', unit: 'кг' }] });
  Object.assign(iiko, { getSuppliers: async () => [{ id: 'ffm', name: supplier }, { id: 'other', name: 'Другой поставщик' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer: new MockRecognizer(source), photosDir });

  function record(date: string, factor: number, status: 'pending' | 'synced' = 'synced', saveConversion = false) {
    const data: InvoiceData = { ...source, date, items: [{
      name, qty: factor, unit: 'кг', price: 5200 / factor, sum: 5200, iiko_product_id: 'chicken-fillet',
      ...(saveConversion ? { package_conversion: { supplier, productId: 'chicken-fillet', sourceQty: 1,
        sourceUnit: 'шт', unitsPerPackage: factor, targetUnit: 'кг' as const } } : {})
    }] };
    const { invoiceId } = repo.saveInvoice(data, { recognitionSource: { ...source, date } });
    if (status === 'synced') repo.updateInvoiceStatus(invoiceId, 'synced', String(100 + invoiceId));
  }

  record('01.12.2026', 10);
  record('01.12.2026', 10); // Repeated copy on the same date does not raise confidence.
  record('02.12.2026', 20, 'pending');
  record('02.12.2026', 10, 'synced', true); // A result the bot filled in is not new evidence.
  const suggestion = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('one independent example') });
  assert.equal(suggestion.data.items[0].iiko_product_id, 'chicken-fillet');
  assert.deepEqual([suggestion.data.items[0].qty, suggestion.data.items[0].unit, suggestion.data.items[0].sum], [10, 'кг', 5200]);
  assert.equal(suggestion.data.items[0].package_conversion?.guess, 'history');
  assert.match(workflow.getInvoiceCard(suggestion.invoiceId)?.cardText || '', /№1: подставлено 1 шт = 10 кг, проверьте/);

  record('03.12.2026', 10);
  const filled = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('two independent dates') });
  assert.deepEqual([filled.data.items[0].qty, filled.data.items[0].unit, filled.data.items[0].price], [10, 'кг', 520]);
  assert.equal(filled.data.items[0].package_conversion?.guess, undefined);
  const other = new InvoiceWorkflow({ repo, iiko, recognizer: new MockRecognizer({ ...source, supplier: 'Другой поставщик' }), photosDir });
  assert.equal((await other.processPhotoInvoice({ photoBuffer: Buffer.from('different supplier') })).data.items[0].qty, 1);

  record('05.12.2026', 8);
  const conflict = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('conflicting confirmed weight') });
  assert.equal(conflict.data.items[0].qty, 1);
  assert.equal(conflict.data.items[0].package_conversion, undefined);
  const reset = await workflow.editCatalogLine(filled.invoiceId, 0, filled.version!, { forget: true });
  assert.equal(reset.success, true);
  const after = await workflow.processPhotoInvoice({ photoBuffer: Buffer.from('after reset') });
  assert.equal(after.data.items[0].qty, 1);
  assert.equal(after.data.items[0].package_conversion, undefined);
});

test('the legacy filename fallback cannot attach an archived photo to a voice invoice', t => {
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-archive-test-'));
  t.after(() => fs.rmSync(photosDir, { recursive: true, force: true }));
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, photosDir, iiko: new InMemoryIikoTransport({ demo: true }) });
  const data: InvoiceData = { date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', items: [], total_written: null };
  const voice = repo.saveInvoice(data).invoiceId;
  const photo = repo.saveInvoice(data, { photoFileId: 'legacy-photo' }).invoiceId;
  fs.writeFileSync(path.join(photosDir, `${voice}.jpg`), 'leftover');
  fs.writeFileSync(path.join(photosDir, `${photo}.jpg`), 'original');

  assert.equal(workflow.getPhotoPath(voice), null);
  assert.equal(workflow.getInvoiceCard(voice)?.hasPhoto, false);
  assert.equal(workflow.getPhotoPath(photo), path.join(photosDir, `${photo}.jpg`));
});

function setupWorkflow(mockData: InvoiceData): { workflow: InvoiceWorkflow; repo: InvoicesRepository } {
  if (fs.existsSync(TEST_DB_PATH)) {
    try { fs.unlinkSync(TEST_DB_PATH); } catch {}
  }
  if (fs.existsSync(TEST_PHOTOS_DIR)) {
    try { fs.rmSync(TEST_PHOTOS_DIR, { recursive: true, force: true }); } catch {}
  }

  const db = getDatabase(TEST_DB_PATH);
  const repo = new InvoicesRepository(db);
  const recognizer = new MockRecognizer(mockData);
  const workflow = new InvoiceWorkflow({
    repo,
    recognizer,
    iiko: new InMemoryIikoTransport({ demo: true }),
    photosDir: TEST_PHOTOS_DIR
  });

  return { workflow, repo };
}

test('InvoiceWorkflow full lifecycle: photo -> edit -> toggle warehouse -> delete -> sync', async () => {
  const initialInvoice: InvoiceData = {
    date: '20.11.2026',
    supplier: 'Бойня',
    warehouse: 'kitchen',
    items: [
      { name: 'Говядина', qty: 10, price: 600, sum: 6000, unit: 'кг' },
      { name: 'Баранина', qty: 5, price: 700, sum: 3500, unit: 'кг' }
    ],
    total_written: 9500
  };

  const { workflow, repo } = setupWorkflow(initialInvoice);

  // 1. Process Photo Invoice
  const photoBuffer = Buffer.from('fake-photo-data');
  const photoRes = await workflow.processPhotoInvoice({
    photoBuffer,
    userId: 999,
    messageId: 101,
    photoFileId: 'telegram-file-id-101'
  });

  assert.ok(photoRes.invoiceId > 0);
  assert.strictEqual(photoRes.data.supplier, 'Бойня');
  assert.strictEqual(photoRes.hasPhoto, true);
  assert.match(photoRes.cardText, /Накладная #/);
  assert.match(photoRes.cardText, /Бойня/);

  const savedPhotoPath = workflow.getPhotoPath(photoRes.invoiceId);
  assert.ok(savedPhotoPath);
  assert.strictEqual(fs.existsSync(savedPhotoPath), true);

  // Verify local_photo_path is persisted in DB record
  const initialDomain = repo.getInvoice(photoRes.invoiceId);
  assert.strictEqual(initialDomain?.invoice.local_photo_path, savedPhotoPath);

  // 2. Toggle Warehouse
  const whRes = workflow.toggleWarehouse(photoRes.invoiceId);
  assert.strictEqual(whRes.success, true);
  assert.strictEqual(whRes.newWarehouse, 'household');
  assert.match(whRes.cardText || '', /Хоз склад/);

  // Toggle back to kitchen
  const whRes2 = workflow.toggleWarehouse(photoRes.invoiceId);
  assert.strictEqual(whRes2.success, true);
  assert.strictEqual(whRes2.newWarehouse, 'kitchen');
  assert.match(whRes2.cardText || '', /Склад Кухня/);

  // 3. Apply Text Edit: line 1 quantity & price
  const editRes1 = workflow.applyTextEdit(photoRes.invoiceId, '1: 15 * 620');
  assert.strictEqual(editRes1.success, true);
  assert.strictEqual(editRes1.data?.items[0].qty, 15);
  assert.strictEqual(editRes1.data?.items[0].price, 620);
  assert.strictEqual(editRes1.data?.items[0].sum, 9300);

  // 4. Apply Text Edit: add new item
  const editRes2 = workflow.applyTextEdit(photoRes.invoiceId, '+ Кинза 2 * 150');
  assert.strictEqual(editRes2.success, true);
  assert.strictEqual(editRes2.data?.items.length, 3);
  assert.strictEqual(editRes2.data?.items[2].name, 'Кинза');

  // 5. Delete item by index (delete item 1, which is Баранина)
  const delRes = workflow.deleteItem(photoRes.invoiceId, 1);
  assert.strictEqual(delRes.success, true);
  assert.strictEqual(delRes.removedItem?.name, 'Баранина');
  assert.strictEqual(delRes.data?.items.length, 2);
  assert.strictEqual(delRes.data?.items[0].name, 'Говядина');
  assert.strictEqual(delRes.data?.items[1].name, 'Кинза');

  // 6. Confirm and sync with iiko (Mock mode)
  const syncRes = await workflow.confirmAndSync(photoRes.invoiceId);
  assert.strictEqual(syncRes.success, true);
  assert.strictEqual(syncRes.isMock, true);
  assert.ok(syncRes.documentNumber?.startsWith('MOCK-'));

  // Status in DB must now be 'synced'
  const domain = repo.getInvoice(photoRes.invoiceId);
  assert.strictEqual(domain?.invoice.status, 'synced');
  assert.strictEqual(domain?.invoice.iiko_document_id, syncRes.documentNumber);

  // Repeated sync attempt must be blocked
  const resync = await workflow.confirmAndSync(photoRes.invoiceId);
  assert.strictEqual(resync.success, false);
  assert.strictEqual(resync.alreadySynced, true);
});

test('recognized and corrected invoice creates one iiko draft in the selected warehouse', async t => {
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-test-draft-'));
  const db = getDatabase(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(photosDir, { recursive: true, force: true });
  });
  const repo = new InvoicesRepository(db);
  const iikoUrl = 'http://iiko.test';
  const iikoClient = new IikoClient({ url: iikoUrl, login: 'test', password: 'test' });

  const iikoRequests: Array<{ method: string; pathname: string; body: unknown }> = [];
  const replies = new Map<string, unknown>([
    ['GET /api/documents/suppliers/list', { data: { farm: { id: 'farm', name: 'Ферма' } } }],
    ['GET /api/documents/storage/list', { data: [
      { id: 'kitchen-storage', name: 'Склад Кухня' },
      { id: 'household-storage', name: 'Хоз склад' }
    ] }],
    ['GET /api/documents/product/short_list', [{ id: 'onion', name: 'Лук', unit: 'кг' }]],
    ['GET /api/documents/conception/list', { data: {} }],
    ['POST /api/documents/product/ids', [{ id: 'onion', product: 'onion' }]],
    ['GET /api/stores/list', { stores: [{ id: 'store' }] }],
    ['POST /api/documents/create', { data: { id: 'draft-1', documentNumber: '0001' } }],
    ['POST /api/documents/save/draft-1', { success: true }]
  ]);
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, iikoUrl);
    const method = init?.method ?? 'GET';
    const pathname = url.pathname;
    iikoRequests.push({ method, pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${pathname}`;
    if (key === 'POST /api/auth/login') {
      return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=test-session' } });
    }
    assert.equal(new Headers(init?.headers).get('Cookie'), 'PHPSESSID=test-session');
    assert.ok(replies.has(key), `Unexpected iiko request: ${key}`);
    return Response.json(replies.get(key));
  });

  const workflow = new InvoiceWorkflow({
    repo, photosDir, iiko: iikoClient,
    recognizer: new MockRecognizer({
      date: '20.11.2026', supplier: 'Ферма', supplier_invoice_number: '0029514', warehouse: 'kitchen',
      total_written: null,
      items: [{ name: 'Лук', qty: 2, price: 50, sum: 100, unit: 'кг' }]
    })
  });
  const photo = Buffer.from('synthetic invoice image');
  const { invoiceId, localPhotoPath } = await workflow.processPhotoInvoice({ photoBuffer: photo });
  assert.ok(localPhotoPath);
  assert.deepEqual(fs.readFileSync(localPhotoPath), photo);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
  assert.equal(repo.getInvoice(invoiceId)?.data.items[0].iiko_product_id, 'onion');

  assert.equal(workflow.applyTextEdit(invoiceId, '1: 3 * 60').success, true);
  assert.equal(workflow.toggleWarehouse(invoiceId).newWarehouse, 'household');
  const edited = repo.getInvoice(invoiceId)?.data.items[0];
  assert.deepEqual([edited?.qty, edited?.price, edited?.sum, edited?.warehouse], [3, 60, 180, 'household']);

  const synced = await workflow.confirmAndSync(invoiceId);
  assert.equal(synced.success, true, synced.message);
  assert.equal(synced.documentNumber, '0001');
  assert.ok(typeof synced.durationMs === 'number' && synced.durationMs >= 0);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, '0001');

  const repeated = await workflow.confirmAndSync(invoiceId);
  assert.equal(repeated.alreadySynced, true);
  const writes = iikoRequests.filter(request => request.method === 'POST');
  assert.deepEqual(writes.map(request => request.pathname), [
    '/api/auth/login', '/api/documents/product/ids', '/api/documents/create', '/api/documents/save/draft-1'
  ]);
  const header = writes[2].body as Record<string, unknown>;
  assert.equal(header.status, 'DRAFT');
  assert.equal(header.type, 'INCOMING_INVOICE');
  assert.equal(header.supplier, 'farm');
  assert.equal(header.storage, 'household-storage');
  assert.equal(header.incomingDocumentNumber, '0029514');
  assert.equal(header.documentNumber, '');
  const saved = writes[3].body as { status: string; documentNumber: string; incomingDocumentNumber: string; items: Array<Record<string, unknown>> };
  assert.equal(saved.incomingDocumentNumber, '0029514');
  assert.equal(saved.documentNumber, '0001');
  assert.equal(saved.status, 'DRAFT');
  assert.equal(saved.items.length, 1);
  const { product, amount, price, sum, storage } = saved.items[0];
  assert.deepEqual({ product, amount, price, sum, storage }, {
    product: 'onion', amount: 3, price: 60, sum: 180, storage: 'household-storage'
  });
});

test('InvoiceWorkflow supports voice recognition and rejection', async () => {
  const initialInvoice: InvoiceData = {
    date: '21.11.2026',
    supplier: 'Овощная База',
    warehouse: 'kitchen',
    total_written: null,
    items: [
      { name: 'Помидоры', qty: 20, price: 150, sum: 3000, unit: 'кг' }
    ]
  };

  const { workflow, repo } = setupWorkflow(initialInvoice);

  // Process voice
  const voiceRes = await workflow.processVoiceInvoice({
    audioBuffer: Buffer.from('fake-audio-ogg'),
    mimeType: 'audio/ogg',
    userId: 888
  });

  assert.ok(voiceRes.invoiceId > 0);
  assert.strictEqual(voiceRes.hasPhoto, false);
  assert.match(voiceRes.cardText, /Голосовая накладная/);

  // Reject invoice
  const rejectRes = workflow.rejectInvoice(voiceRes.invoiceId);
  assert.strictEqual(rejectRes.success, true);

  const domain = repo.getInvoice(voiceRes.invoiceId);
  assert.strictEqual(domain?.invoice.status, 'rejected');
});

test('InvoiceWorkflow persists and restores edit sessions across restarts via SQLite', async () => {
  const initialInvoice: InvoiceData = {
    date: '22.11.2026',
    supplier: 'Ферма',
    warehouse: 'kitchen',
    total_written: null,
    items: [{ name: 'Молоко', qty: 10, price: 80, sum: 800 }]
  };

  const { workflow, repo } = setupWorkflow(initialInvoice);
  const { invoiceId } = repo.saveInvoice(initialInvoice);

  const userId = 777123;
  workflow.editSessions.save(userId, {
    invoiceId,
    cardMessageId: 4400,
    chatId: -100123456,
    editPromptMessageId: 4401
  });

  // Verify stored session in initial workflow
  const session1 = workflow.editSessions.get(userId);
  assert.ok(session1);
  assert.equal(session1.invoiceId, invoiceId);
  assert.equal(session1.cardMessageId, 4400);
  assert.equal(session1.chatId, -100123456);
  assert.equal(session1.editPromptMessageId, 4401);

  // Simulate process restart: instantiate a completely new InvoiceWorkflow instance with the same database
  const restartedWorkflow = new InvoiceWorkflow({
    repo,
    photosDir: TEST_PHOTOS_DIR
  });

  // Session must survive process restart
  const restoredSession = restartedWorkflow.editSessions.get(userId);
  assert.ok(restoredSession);
  assert.equal(restoredSession.invoiceId, invoiceId);
  assert.equal(restoredSession.cardMessageId, 4400);

  // Apply edit through restarted workflow using the restored session
  const editRes = restartedWorkflow.applyTextEdit(restoredSession.invoiceId, '1: 15 * 85');
  assert.equal(editRes.success, true);
  assert.equal(editRes.data?.items[0].qty, 15);
  assert.equal(editRes.data?.items[0].price, 85);

  // Delete session
  const deleted = restartedWorkflow.editSessions.delete(userId);
  assert.equal(deleted, true);
  assert.equal(restartedWorkflow.editSessions.get(userId), null);
});
