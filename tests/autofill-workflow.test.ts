import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { webAppFetch } from './helpers/webapp-request.js';
import type { CatalogProduct } from '../src/iiko/matcher.js';
import type { InvoiceData, InvoiceItem } from '../src/types/index.js';

const OZDOEV = 'ИП Оздоев (Пчелка)';
const FARM = 'Ферма';
const bucket = { id: 'bucket', name: 'Ведро', count: 2.5 };
const catalog: CatalogProduct[] = [
  { id: 'cream', name: 'Сметана', unit: 'кг', containers: [bucket] },
  { id: 'rice', name: 'Рис 20 кг', unit: 'кг' },
  { id: 'milk', name: 'Молоко', unit: 'л' },
  { id: 'fillet', name: 'Филе', unit: 'кг' },
  { id: 'thigh', name: 'Бедро', unit: 'кг' }
];

const line = (name: string, extra: Partial<InvoiceItem> = {}): InvoiceItem =>
  ({ name, qty: 2, unit: 'шт', price: 380, sum: 760, ...extra });
const invoice = (supplier: string, items: InvoiceItem[], extra: Partial<InvoiceData> = {}): InvoiceData =>
  ({ date: '10.12.2026', supplier, warehouse: 'kitchen', total_written: null, items, ...extra });

function setup(t: import('node:test').TestContext, products = catalog) {
  const db = getDatabase(':memory:');
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-autofill-'));
  t.after(() => { db.close(); fs.rmSync(photosDir, { recursive: true, force: true }); });
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products });
  Object.assign(iiko, { getSuppliers: async () => [OZDOEV, FARM, 'Food Line'].map(name => ({ id: name, name })) });
  let next: InvoiceData;
  let edited: InvoiceData | undefined;
  const recognizer = {
    recognize: async () => structuredClone(next), recognizeVoice: async () => structuredClone(next),
    recognizeEdit: async (data: InvoiceData) => ({ data: edited ?? data, summary: 'Поставщик изменён' }),
    recognizeVoiceEdit: async (data: InvoiceData) => ({ data: edited ?? data, summary: 'Поставщик изменён' })
  };
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer, photosDir });
  return {
    repo, iiko, workflow,
    photo: (data: InvoiceData) => { next = data; return workflow.processPhotoInvoice({ photoBuffer: Buffer.from('photo') }); },
    aiEdit: (data: InvoiceData) => { edited = data; },
    /** A sent invoice: what the photo said and what the user approved. */
    sent(recognized: InvoiceData, approved: InvoiceData) {
      const { invoiceId } = repo.saveInvoice(approved, { recognitionSource: recognized });
      repo.updateInvoiceStatus(invoiceId, 'synced', String(100 + invoiceId));
    }
  };
}

const approvedFillet = (supplier: string, date: string, factor = 10) => [
  invoice(supplier, [line('Филе упаковка', { qty: 1, price: 5200, sum: 5200 })], { date }),
  invoice(supplier, [line('Филе упаковка', { qty: factor, unit: 'кг', price: 5200 / factor, sum: 5200,
    iiko_product_id: 'fillet', iiko_product_name: 'Филе' })], { date })
] as const;

test('a misread supplier is filled from the directory together with the remembered package, both marked', async t => {
  const { photo, sent, repo } = setup(t);
  sent(...approvedFillet(OZDOEV, '01.12.2026'));
  const { data, invoiceId, cardText } = await photo(invoice('ИП Озодов', [line('Филе упаковка', { qty: 1, price: 5200, sum: 5200 })]));
  assert.equal(data.supplier, OZDOEV);
  assert.deepEqual(data.supplier_guess, { name: OZDOEV, recognized: 'ИП Озодов', source: 'similar' });
  const [item] = repo.getInvoiceData(invoiceId)!.items;
  assert.deepEqual([item.qty, item.unit, item.price, item.sum, item.package_conversion?.guess], [10, 'кг', 520, 5200, 'history']);
  assert.match(cardText, /Поставщик подставлен, проверьте: на фото «ИП Озодов»/);
  assert.match(cardText, /№1: подставлено 1 шт = 10 кг, проверьте/);
});

test('the only container and the weight in the name fill units, unknown volume stays as on paper', async t => {
  const { photo } = setup(t);
  const { data } = await photo(invoice(FARM, [line('Сметана'), line('Рис 20 кг'), line('Молоко', { qty: 12, price: 125, sum: 1500 })]));
  assert.deepEqual(data.items.map(i => [i.qty, i.unit, i.sum, i.package_conversion?.guess, i.package_conversion?.containerId]), [
    [5, 'кг', 760, 'container', 'bucket'], [40, 'кг', 760, 'name', undefined], [12, 'шт', 1500, undefined, undefined]
  ]);
  assert.equal(data.supplier_guess, undefined);
});

test('conflicting confirmed packages are never replaced by a guess', async t => {
  const { photo, sent } = setup(t);
  const seen = (date: string, factor: number) => sent(
    invoice(FARM, [line('Сметана')], { date }),
    invoice(FARM, [line('Сметана', { qty: 2 * factor, unit: 'кг', price: 380 / factor, iiko_product_id: 'cream', iiko_product_name: 'Сметана' })], { date }));
  seen('01.12.2026', 2);
  seen('02.12.2026', 4);
  const { data } = await photo(invoice(FARM, [line('Сметана')]));
  assert.deepEqual([data.items[0].qty, data.items[0].unit, data.items[0].package_conversion], [2, 'шт', undefined]);
});

test('uncertain quantity is not converted and a missing unit is taken from iiko for review', async t => {
  const { photo } = setup(t);
  const { data } = await photo(invoice(FARM, [
    line('Сметана', { ocr_uncertain_fields: ['qty'] }),
    line('Филе', { unit: undefined, ocr_uncertain_fields: ['unit'] })
  ]));
  assert.deepEqual([data.items[0].qty, data.items[0].unit], [2, 'шт']);
  assert.deepEqual([data.items[1].unit, data.items[1].ocr_uncertain_fields], ['кг', ['unit']]);
});

test('an accepted guess teaches, an untouched one does not', async t => {
  const { photo, repo, workflow } = setup(t);
  const send = async (supplier: string, accept: boolean) => {
    const { invoiceId, data, version } = await photo(invoice(supplier, [line('Рис 20 кг')]));
    const next = structuredClone(data);
    if (accept) {
      delete next.supplier_guess;
      Object.assign(next.items[0].package_conversion!, { manual: true, guess: undefined });
    }
    const saved = workflow.saveFromEditor(invoiceId, { version, data: next, mappings: [] });
    assert.ok(saved.success);
    const result = await workflow.confirmAndSync(invoiceId, saved.version);
    assert.ok(result.success, result.message);
    return invoiceId;
  };
  const untouched = await send('ИП Озодов', false);
  assert.ok(repo.getInvoiceData(untouched)!.supplier_guess);
  assert.deepEqual(repo.getConfirmedSuppliers(), []);
  assert.deepEqual(repo.getRecognitionCorrections().filter(c => c.field === 'supplier'), []);
  const accepted = await send('ИП Озодов', true);
  assert.equal(repo.getInvoiceData(accepted)!.supplier_guess, undefined);
  assert.deepEqual(repo.getConfirmedSuppliers().map(s => [s.recognized, s.approved]), [['ИП Озодов', OZDOEV]]);
  const { data } = await photo(invoice('ИП Озодов', [line('Рис 20 кг')]));
  assert.equal(data.supplier_guess?.source, 'correction');
  assert.equal(data.items[0].package_conversion?.guess, 'history');
});

test('choosing a supplier in the form fills its products and packages, keeps manual edits, survives saving', async t => {
  const { photo, sent, workflow, repo } = setup(t);
  sent(...approvedFillet(FARM, '01.12.2026'));
  const first = await photo(invoice('Неизвестный', [
    line('Филе упаковка', { price: 5200, sum: 10400 }), line('Рис 20 кг'), line('Молоко'), line('Сметана')
  ], { ocr_uncertain_fields: ['supplier'] }));
  assert.equal(first.data.items[0].iiko_product_id, undefined);
  const form = structuredClone(first.data);
  form.supplier = FARM;
  Object.assign(form.items[1], { iiko_product_id: 'thigh', iiko_product_name: 'Бедро' });
  form.items[1].package_conversion = undefined;
  Object.assign(form.items[1], { qty: 7, unit: 'кг', price: 10, sum: 70 });
  form.items[2].warehouse = 'household';
  Object.assign(form.items[3].package_conversion!, { manual: true, guess: undefined });

  const handler = createWebAppRequestHandler(workflow, { requireAuth: false });
  const api = webAppFetch(handler);
  const post = async (url: string, body: unknown) => {
    const res = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
  const url = `/api/invoice/${first.invoiceId}/prefill`;
  const before = repo.getInvoice(first.invoiceId)!.invoice.raw_json;
  const filled = await post(url, { version: first.version, data: form });
  assert.equal(filled.status, 200, filled.body.message);
  assert.equal(repo.getInvoice(first.invoiceId)!.invoice.raw_json, before, 'nothing is saved');
  const check = (data: InvoiceData) => {
    assert.equal(data.supplier, FARM);
    assert.deepEqual(data.items.map(i => [i.iiko_product_id, i.qty, i.unit, i.warehouse || 'kitchen', i.package_conversion?.guess]), [
      ['fillet', 20, 'кг', 'kitchen', 'history'], ['thigh', 7, 'кг', 'kitchen', undefined],
      ['milk', 2, 'шт', 'household', undefined], ['cream', 5, 'кг', 'kitchen', undefined]
    ]);
    assert.equal(data.items[3].package_conversion?.manual, true);
    assert.equal(data.items[0].sum, 10400);
  };
  check(filled.body.data);
  const saved = await post(`/api/invoice/${first.invoiceId}`, { version: first.version, data: filled.body.data, mappings: [] });
  assert.equal(saved.status, 200, saved.body.message);
  check(repo.getInvoiceData(first.invoiceId)!);
  assert.doesNotMatch(repo.getInvoice(first.invoiceId)!.invoice.raw_json!, /rules_supplier/);
  assert.equal((await post(url, { version: first.version, data: form })).status, 409, 'an outdated form is refused');
  assert.equal((await post('/api/invoice/999/prefill', { version: first.version, data: form })).status, 404);
});

test('switching the supplier again drops the rules of the supplier chosen before', async t => {
  const { photo, sent, workflow } = setup(t);
  sent(...approvedFillet(FARM, '01.12.2026'));
  const { invoiceId, version, data } = await photo(invoice('Неизвестный', [line('Филе упаковка', { qty: 1, price: 5200, sum: 5200 })]));
  const farm = await workflow.prefillEditor(invoiceId, { version, data: { ...data, supplier: FARM } });
  assert.ok(farm.success);
  assert.equal(farm.data.items[0].iiko_product_id, 'fillet');
  const other = await workflow.prefillEditor(invoiceId, { version, data: { ...farm.data, supplier: 'Food Line' } });
  assert.ok(other.success);
  const [item] = other.data.items;
  assert.deepEqual([item.iiko_product_id, item.qty, item.unit, item.price, item.package_conversion], [undefined, 1, 'шт', 5200, undefined]);
});

test('choosing a product fills only its own line', async t => {
  const { photo, workflow } = setup(t);
  const { invoiceId, version, data } = await photo(invoice(FARM, [line('Крупа белая 5 кг'), line('Сметана')]));
  assert.equal(data.items[0].iiko_product_id, undefined);
  const form = structuredClone(data);
  Object.assign(form.items[0], { iiko_product_id: 'rice', iiko_product_name: 'Рис 20 кг' });
  form.items[1] = line('Сметана', { iiko_product_id: 'cream', iiko_product_name: 'Сметана' });
  const filled = await workflow.prefillEditor(invoiceId, { version, data: form, index: 0 });
  assert.ok(filled.success);
  assert.deepEqual(filled.data.items.map(i => [i.iiko_product_id, i.qty, i.unit]), [['rice', 10, 'кг'], ['cream', 2, 'шт']]);
  assert.equal((await workflow.prefillEditor(invoiceId, { version, data: form, index: 9 })).success, false);
});

test('an unavailable catalog leaves the form alone', async t => {
  const { photo, workflow, iiko } = setup(t);
  const { invoiceId, version, data } = await photo(invoice(FARM, [line('Сметана')]));
  iiko.setProducts([]);
  const filled = await workflow.prefillEditor(invoiceId, { version, data: { ...data, supplier: 'Food Line' } });
  assert.equal(filled.success, false);
});

test('naming a supplier in chat fills the lines in one undoable edit and confirms a guess', async t => {
  const { photo, sent, workflow, repo, aiEdit } = setup(t);
  sent(...approvedFillet(FARM, '01.12.2026'));
  const source = [line('Филе упаковка', { qty: 1, price: 5200, sum: 5200 })];
  const { invoiceId } = await photo(invoice('Неизвестный', source));
  const edit = await workflow.applyHybridEdit(invoiceId, 'поставщик: ферма');
  assert.ok(edit.success, edit.message);
  assert.deepEqual([edit.data!.supplier, edit.data!.items[0].qty, edit.data!.items[0].unit], [FARM, 10, 'кг']);
  assert.ok(workflow.undoEdit(invoiceId).success);
  assert.deepEqual([repo.getInvoiceData(invoiceId)!.supplier, repo.getInvoiceData(invoiceId)!.items[0].qty], ['Неизвестный', 1]);

  const guessed = await photo(invoice('ИП Озодов', [line('Рис 20 кг')]));
  assert.ok(repo.getInvoiceData(guessed.invoiceId)!.supplier_guess);
  // The model returns plain fields only; the marks must not disappear with an unrelated edit.
  aiEdit(invoice(OZDOEV, [line('Рис 20 кг', { qty: 40, unit: 'кг', price: 19, sum: 760 })], { notes: 'срочно' }));
  assert.ok((await workflow.applyHybridEdit(guessed.invoiceId, 'добавь пометку что накладная срочная пожалуйста')).success);
  const kept = repo.getInvoiceData(guessed.invoiceId)!;
  assert.ok(kept.supplier_guess);
  assert.equal(kept.items[0].package_conversion?.guess, 'name');
  assert.ok((await workflow.applyHybridEdit(guessed.invoiceId, `поставщик: ${OZDOEV}`)).success);
  assert.equal(repo.getInvoiceData(guessed.invoiceId)!.supplier_guess, undefined);
});

const creamSent = (date: string, extra: Partial<InvoiceItem> = {}) => [
  invoice(FARM, [line('Сметана', { unit: 'ведро' })], { date }),
  invoice(FARM, [line('Сметана', { qty: 5, unit: 'кг', price: 152, iiko_product_id: 'cream', iiko_product_name: 'Сметана', ...extra })], { date })
] as const;
const packed = (item: InvoiceItem) => [item.qty, item.unit, item.sum, item.package_conversion?.unitsPerPackage, item.package_conversion?.guess];
const plainCatalog = [{ id: 'cream', name: 'Сметана', unit: 'кг' }, { id: 'thigh', name: 'Бедро', unit: 'кг' }];

test('two deliveries are enough to fill the bucket without review, under any name of the product', async t => {
  const { photo, sent, repo } = setup(t, plainCatalog);
  sent(...creamSent('01.12.2026'));
  repo.saveProductMapping('Сметана фермерская', 'Сметана', 'cream');
  const once = await photo(invoice(FARM, [line('Сметана фермерская', { unit: 'бан' })]));
  assert.deepEqual(packed(once.data.items[0]), [5, 'кг', 760, 2.5, 'history']);
  sent(...creamSent('05.12.2026'));
  const twice = await photo(invoice(FARM, [line('Сметана фермерская', { unit: 'бан' })]));
  assert.deepEqual(packed(twice.data.items[0]), [5, 'кг', 760, 2.5, undefined]);
  assert.doesNotMatch(twice.cardText, /подставлено/);
});

test('an unusual price per kilo keeps the package but asks to check it', async t => {
  const { photo, sent } = setup(t, plainCatalog);
  sent(...creamSent('01.12.2026'));
  sent(...creamSent('05.12.2026'));
  const { data, cardText } = await photo(invoice(FARM, [line('Сметана', { unit: 'ведро', price: 1500, sum: 3000 })]));
  assert.deepEqual(packed(data.items[0]), [5, 'кг', 3000, 2.5, 'price']);
  assert.match(cardText, /№1: подставлено 1 ведро = 2,5 кг, проверьте \(цена за кг не похожа на прошлую\)/);
});

test('packages that fit the price equally well are offered, not guessed', async t => {
  const { photo, sent, repo, workflow } = setup(t);
  sent(...creamSent('01.12.2026'));
  sent(...creamSent('05.12.2026', { qty: 4, price: 190 }));
  const { invoiceId, data, cardText } = await photo(invoice(FARM, [line('Сметана', { unit: 'ведро' })]));
  assert.deepEqual(packed(data.items[0]), [2, 'ведро', 760, undefined, undefined]);
  assert.match(cardText, /№1: у поставщика были разные фасовки: 2 кг или 2,5 кг\. Ответьте «фасовка 1: 2 кг»/);
  assert.deepEqual(repo.getInvoiceData(invoiceId)!.items[0].package_options?.units, [2, 2.5]);
  const picked = await workflow.editCatalogLine(invoiceId, 0, repo.getInvoiceVersion(invoiceId)!, { unitsPerPackage: 2.5, targetUnit: 'кг', remember: false });
  assert.ok(picked.success, picked.message);
  const [item] = repo.getInvoiceData(invoiceId)!.items;
  assert.deepEqual([...packed(item), item.package_options], [5, 'кг', 760, 2.5, undefined, undefined]);
});

test('the weight on the paper wins over the remembered package', async t => {
  const { photo, sent, repo } = setup(t, plainCatalog);
  sent(...creamSent('01.12.2026'));
  sent(...creamSent('05.12.2026'));
  repo.saveProductMapping('Сметана 5 кг', 'Сметана', 'cream');
  const { data } = await photo(invoice(FARM, [line('Сметана 5 кг', { unit: 'ведро' })]));
  assert.deepEqual(packed(data.items[0]), [10, 'кг', 760, 5, 'name']);
});

test('a marked package sent unchanged twice is no longer questioned', async t => {
  const { photo, workflow } = setup(t);
  const deliver = async (date: string) => {
    const { invoiceId, version, data } = await photo(invoice(FARM, [line('Сметана', { unit: 'ведро' })], { date }));
    assert.ok((await workflow.confirmAndSync(invoiceId, version)).success);
    return data.items[0].package_conversion?.guess;
  };
  assert.deepEqual([await deliver('01.12.2026'), await deliver('05.12.2026'), await deliver('09.12.2026')], ['container', 'history', undefined]);
});

test('forgetting a package covers every name of the product', async t => {
  const { photo, sent, repo, workflow } = setup(t, plainCatalog);
  sent(...creamSent('01.12.2026'));
  sent(...creamSent('05.12.2026'));
  repo.saveProductMapping('Сметана фермерская', 'Сметана', 'cream');
  const first = await photo(invoice(FARM, [line('Сметана', { unit: 'ведро' })]));
  assert.match(await workflow.describeSupplierRule(first.invoiceId, 0, first.version!), /1 ведро = 2,5 кг\. Проверено дат: 2/);
  const forgotten = await workflow.editCatalogLine(first.invoiceId, 0, first.version!, { forget: true, packageOnly: true });
  assert.ok(forgotten.success, forgotten.message);
  const { data } = await photo(invoice(FARM, [line('Сметана фермерская', { unit: 'бан' })]));
  assert.deepEqual(packed(data.items[0]), [2, 'бан', 760, undefined, undefined]);
});

test('choosing the product in the chat applies the remembered package', async t => {
  const { photo, sent, repo, workflow } = setup(t, plainCatalog);
  sent(...creamSent('01.12.2026'));
  sent(...creamSent('05.12.2026'));
  const { invoiceId, version } = await photo(invoice(FARM, [line('Смтн', { unit: 'ведро' })]));
  const chosen = await workflow.editCatalogLine(invoiceId, 0, version!, { productId: 'cream', remember: false });
  assert.ok(chosen.success, chosen.message);
  assert.deepEqual(packed(repo.getInvoiceData(invoiceId)!.items[0]), [5, 'кг', 760, 2.5, undefined]);
});

/** What the photo said about one line and what the user approved. */
const taught = (supplier: string, date: string, paper: InvoiceItem, approved: Partial<InvoiceItem>) =>
  [invoice(supplier, [paper], { date }), invoice(supplier, [{ ...paper, ...approved }], { date })] as const;
const both = ['01.12.2026', '05.12.2026'];

test('pieces are never multiplied by the box this supplier also brings', async t => {
  const { photo, sent } = setup(t, [{ id: 'cola', name: 'Кола', unit: 'шт' }]);
  for (const date of both) sent(...taught(FARM, date, line('Кола', { unit: 'ящ', price: 600, sum: 1200 }),
    { qty: 24, unit: 'шт', price: 50, iiko_product_id: 'cola', iiko_product_name: 'Кола' }));
  const { data } = await photo(invoice(FARM, [line('Кола', { qty: 24, price: 50, sum: 1200 }), line('Кола', { unit: 'ящ', price: 600, sum: 1200 })]));
  assert.deepEqual(data.items.map(packed), [[24, 'шт', 1200, undefined, undefined], [24, 'шт', 1200, 12, undefined]]);
});

test('a box approved for this line beats the size of one piece in its name', async t => {
  const { photo, sent } = setup(t, [{ id: 'cream05', name: 'Сливки', unit: 'л' }]);
  const paper = line('Сливки 0,5 л', { unit: 'ящ', price: 1200, sum: 2400 });
  for (const date of both) sent(...taught(FARM, date, paper, { qty: 12, unit: 'л', price: 200, iiko_product_id: 'cream05', iiko_product_name: 'Сливки' }));
  const { data } = await photo(invoice(FARM, [paper]));
  assert.deepEqual(packed(data.items[0]), [12, 'л', 2400, 6, undefined]);
});

test('goods of a different weight every time are left for the user without a list of old weights', async t => {
  const { photo, sent } = setup(t, [{ id: 'fish', name: 'Рыба', unit: 'кг' }]);
  for (const [index, weight] of [4, 5, 6, 8].entries()) sent(...taught(FARM, `0${index + 1}.12.2026`, line('Рыба', { qty: 1, price: weight * 500, sum: weight * 500 }),
    { qty: weight, unit: 'кг', price: 500, iiko_product_id: 'fish', iiko_product_name: 'Рыба' }));
  const { data, cardText } = await photo(invoice(FARM, [line('Рыба', { qty: 1, price: 2800, sum: 2800 })]));
  assert.deepEqual([...packed(data.items[0]), data.items[0].package_options], [1, 'шт', 2800, undefined, undefined, undefined]);
  assert.match(cardText, /Сколько кг в одной шт\?/);
});

test('a package forgotten for one name before the product reset existed stays forgotten', async t => {
  const { photo, sent, repo } = setup(t, plainCatalog);
  sent(...creamSent('01.12.2026'));
  sent(...creamSent('05.12.2026'));
  const last = repo.getRecentInvoices(1)[0].id;
  const db = (repo as unknown as { db: import('node:sqlite').DatabaseSync }).db;
  db.prepare("INSERT INTO supplier_learning_resets VALUES ('ферма', 'сметана', 'ведро', 0, ?)").run(last);
  const { data } = await photo(invoice(FARM, [line('Сметана', { unit: 'бан' })]));
  assert.deepEqual(packed(data.items[0]), [2, 'бан', 760, undefined, undefined]);
});

test('forgetting works on the product the line is bound to now', async t => {
  const { photo, sent, workflow, repo } = setup(t, [{ id: 'salmon', name: 'Семга', unit: 'кг' }, { id: 'trout', name: 'Форель', unit: 'кг' }]);
  for (const date of both) {
    sent(...taught(FARM, date, line('Рыба красная'), { qty: 10, unit: 'кг', price: 76, iiko_product_id: 'salmon', iiko_product_name: 'Семга' }));
    sent(...taught(FARM, date, line('Форель'), { qty: 14, unit: 'кг', price: 760 / 14, iiko_product_id: 'trout', iiko_product_name: 'Форель' }));
  }
  const { invoiceId, version } = await photo(invoice(FARM, [line('Рыба красная')]));
  const bound = await workflow.editCatalogLine(invoiceId, 0, version!, { productId: 'trout', remember: false });
  assert.ok(bound.success, bound.message);
  const now = () => repo.getInvoiceVersion(invoiceId)!;
  assert.match(await workflow.describeSupplierRule(invoiceId, 0, now()), /1 шт = 7 кг/);
  assert.ok((await workflow.editCatalogLine(invoiceId, 0, now(), { forget: true, packageOnly: true })).success);
  const { data } = await photo(invoice(FARM, [line('Форель'), line('Рыба красная')]));
  assert.deepEqual(data.items.map(packed), [[2, 'шт', 760, undefined, undefined], [10, 'кг', 760, 5, undefined]]);
});

test('a box of gloves does not switch off the approved glove rule', async t => {
  const { photo, sent } = setup(t, [{ id: 'glove', name: '|Т| Перчатки черные', unit: 'шт' }]);
  sent(...taught(OZDOEV, '01.12.2026', line('Перчатки черные', { qty: 1, unit: 'кор', price: 3000, sum: 3000 }),
    { qty: 10, unit: 'шт', price: 300, iiko_product_id: 'glove', iiko_product_name: '|Т| Перчатки черные', warehouse: 'household' }));
  const { data } = await photo(invoice(OZDOEV, [line('Перчатки L', { unit: 'уп', price: 300, sum: 600 })]));
  assert.deepEqual([data.items[0].iiko_product_id, data.items[0].qty, data.items[0].unit, data.items[0].warehouse], ['glove', 2, 'шт', 'household']);
});

test('the last price of another package is not used with an explicitly saved one', async t => {
  const { photo, sent, workflow } = setup(t, plainCatalog);
  sent(...creamSent('01.12.2026'));
  const first = await photo(invoice(FARM, [line('Сметана', { unit: 'ведро', price: 1400, sum: 2800 })]));
  const saved = await workflow.editCatalogLine(first.invoiceId, 0, first.version!, { unitsPerPackage: 10, targetUnit: 'кг', remember: true });
  assert.ok(saved.success, saved.message);
  const { data } = await photo(invoice(FARM, [line('Сметана', { unit: 'ведро', price: 0, sum: 0, ocr_uncertain_fields: ['price', 'sum'] })]));
  assert.deepEqual([data.items[0].price, data.items[0].sum, data.items[0].qty], [0, 0, 2]);
});
