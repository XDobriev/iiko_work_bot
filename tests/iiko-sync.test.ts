import test from 'node:test';
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { iikoConnector } from '../src/iiko/connection.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { IikoInvoiceSync } from '../src/iiko/invoice-sync.js';
import { InMemoryIikoTransport, InMemoryIikoTransportOptions, IikoDraft } from '../src/iiko/transport.js';
import { CatalogProduct } from '../src/iiko/matcher.js';
import { InvoiceData } from '../src/types/index.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';

function setup(products: CatalogProduct[], options: InMemoryIikoTransportOptions = {}) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const transport = new InMemoryIikoTransport({ products, ...options });
  return { repo, transport, sync: new IikoInvoiceSync(transport, repo) };
}

const mixed: InvoiceData = {
  date: '16.11.2026',
  supplier: 'Смешанный',
  warehouse: 'kitchen',
  items: [
    { name: 'Сыр', qty: 1, price: 300, sum: 300, unit: 'кг', warehouse: 'kitchen' },
    { name: 'Перчатки латексные', qty: 1, price: 200, sum: 200, unit: 'уп', warehouse: 'household' }
  ],
  total_written: 500,
  notes: 'утро'
};

const catalog: CatalogProduct[] = [
  { id: 'p1', name: 'Сыр', unit: 'кг' },
  { id: 'p2', name: 'Перчатки латексные', unit: 'уп' }
];

function tomatoes(): InvoiceData {
  return {
    date: '16.11.2026',
    supplier: 'Овощи',
    warehouse: 'kitchen',
    total_written: null,
    items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  };
}

test('rejected and empty invoices do not reach the iiko transport', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const transport = new InMemoryIikoTransport({ demo: true });
  const workflow = new InvoiceWorkflow({ repo, iiko: transport });
  const invoice: InvoiceData = {
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 10, sum: 10 }]
  };
  const rejected = repo.saveInvoice(invoice).invoiceId;
  const empty = repo.saveInvoice({ ...invoice, items: [] }).invoiceId;
  assert.equal(workflow.rejectInvoice(rejected).success, true);

  assert.match((await workflow.confirmAndSync(rejected)).message || '', /отклонена/);
  assert.match((await workflow.confirmAndSync(empty)).message || '', /нет позиций/);
  assert.equal((await workflow.applyHybridEdit(rejected, '1: 2 * 10')).success, false);
  assert.equal(repo.getInvoice(rejected)?.invoice.status, 'rejected');
  assert.equal(repo.getInvoice(empty)?.invoice.status, 'pending');
  assert.equal(transport.drafts.length, 0);
});

test('single-warehouse invoice: one draft, invoice marked synced, retry is idempotent', async () => {
  const { repo, transport, sync } = setup([{ id: 'p1', name: 'Томаты', unit: 'кг' }]);
  const { invoiceId } = repo.saveInvoice(tomatoes());

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, true, res.message);
  assert.equal(res.isSplit, false);
  assert.equal(transport.drafts.length, 1);
  assert.deepEqual(transport.drafts[0].lines, [{
    productId: 'p1', name: 'Томаты', qty: 1, price: 100, sum: 100,
    source: { qty: 1, price: 100, unit: 'кг', catalogUnit: 'кг' }
  }]);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, res.documentNumber);

  const again = await sync.sync(invoiceId);
  assert.equal(again.alreadySynced, true);
  assert.equal(transport.drafts.length, 1);
});

test('syncs are serialized: drafts are never created concurrently', async () => {
  let active = 0;
  let maxActive = 0;
  const { repo, sync } = setup([{ id: 'p1', name: 'Томаты', unit: 'кг' }], {
    beforeDraft: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(r => setTimeout(r, 20));
      active--;
    }
  });
  const ids = [1, 2, 3].map(() => repo.saveInvoice(tomatoes()).invoiceId);

  const results = await Promise.all(ids.map(id => sync.sync(id)));
  assert.ok(results.every(r => r.success));
  assert.equal(maxActive, 1);
});

test('a second sync of the same invoice while the first is in flight is refused', async () => {
  let release: () => void = () => {};
  const { repo, transport, sync } = setup([{ id: 'p1', name: 'Томаты', unit: 'кг' }], {
    beforeDraft: () => new Promise<void>(r => { release = r; })
  });
  const { invoiceId } = repo.saveInvoice(tomatoes());

  const first = sync.sync(invoiceId);
  assert.equal(sync.isInFlight(invoiceId), true);
  const second = await sync.sync(invoiceId);
  assert.equal(second.inProgress, true);

  await new Promise(r => setTimeout(r, 10));
  release();
  assert.equal((await first).success, true);
  assert.equal(transport.drafts.length, 1);
  assert.equal(sync.isInFlight(invoiceId), false);
});

test('unmatched nomenclature blocks the sync before any draft is created', async () => {
  const { repo, transport, sync } = setup([{ id: 'p1', name: 'Томаты свежие', unit: 'кг' }]);
  const { invoiceId } = repo.saveInvoice({
    ...tomatoes(),
    items: [{ name: 'Неизвестный экзотический фрукт xyz', qty: 1, price: 250, sum: 250 }]
  });

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, false);
  assert.match(res.message || '', /несопоставленные позиции/i);
  assert.deepEqual(res.unmatched, ['Неизвестный экзотический фрукт xyz']);
  assert.equal(transport.drafts.length, 0);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});

test('mixed invoice is split into kitchen then household drafts with aligned lines', async () => {
  const { repo, transport, sync } = setup(catalog);
  const { invoiceId } = repo.saveInvoice(mixed);

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, true, res.message);
  assert.equal(res.isSplit, true);
  assert.deepEqual(transport.drafts.map(d => d.data.warehouse), ['kitchen', 'household']);
  assert.deepEqual(transport.drafts.map(d => d.lines.map(l => l.productId)), [['p1'], ['p2']]);
  assert.deepEqual(transport.drafts.map(d => d.data.notes), ['утро [Склад Кухня]', 'утро [Хоз склад]']);
  assert.ok(transport.drafts.every(d => d.data.total_written === null));
  assert.equal(res.documentNumbers?.kitchen, 'DOC-0001');
  assert.equal(res.documentNumbers?.household, 'DOC-0002');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, res.documentNumber);
});

test('iiko draft converts known metric units without changing line amounts', async () => {
  const { repo, transport, sync } = setup([
    { id: 'salt', name: 'Соль', unit: 'кг' },
    { id: 'oil', name: 'Масло', unit: 'л' },
    { id: 'spice', name: 'Приправа', unit: 'г' }
  ]);
  const { invoiceId } = repo.saveInvoice({
    ...tomatoes(),
    items: [
      { name: 'Соль', qty: 375, unit: 'г', price: 0.5, sum: 187.5 },
      { name: 'Масло', qty: 250, unit: 'мл', price: 0.8, sum: 200 },
      { name: 'Приправа', qty: 0.125, unit: 'кг', price: 960, sum: 120 }
    ]
  });
  const result = await sync.sync(invoiceId);
  assert.equal(result.success, true);
  assert.deepEqual(transport.drafts[0].lines.map(line => [line.qty, line.price, line.sum]),
    [[0.375, 500, 187.5], [0.25, 800, 200], [125, 0.96, 120]]);
  assert.equal(result.unitWarnings?.length, 3);
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].qty, 375);
});

test('a known household failure can be retried without another kitchen draft', async () => {
  let householdAvailable = false;
  const { repo, transport, sync } = setup(catalog, {
    failDraft: (draft: IikoDraft) =>
      draft.data.warehouse === 'household' && !householdAvailable ? 'Хоз склад закрыт на инвентаризацию' : undefined
  });
  const { invoiceId } = repo.saveInvoice(mixed);

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, false);
  assert.equal(res.partial, true);
  assert.equal(res.isSplit, true);
  assert.equal(res.documentNumbers?.kitchen, 'DOC-0001');
  assert.match(res.message || '', /Накладная «Кухня» успешно создана в iiko/);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'confirmed');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_kitchen_document, 'DOC-0001');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, null);

  const workflow = new InvoiceWorkflow({ repo, iiko: transport });
  const editor = workflow.editorInvoice(invoiceId);
  assert.ok(editor?.householdOnly);
  assert.deepEqual(editor.data.items.map(item => item.name), ['Перчатки латексные']);
  const edited = { ...editor.data, items: [{ ...editor.data.items[0], qty: 2 }] };
  const missingVersion = workflow.saveFromEditor(invoiceId, { data: edited });
  assert.ok(!missingVersion.success);
  assert.equal(missingVersion.stale, true);
  const kitchen = repo.getInvoiceData(invoiceId)!.items[0];
  const invalid = workflow.saveFromEditor(invoiceId, {
    version: editor.version, data: { ...edited, items: [kitchen, ...edited.items] }
  });
  assert.equal(invalid.success, false);
  const changed = workflow.saveFromEditor(invoiceId, {
    version: editor.version, data: { ...edited, supplier: 'Не должен измениться', date: '01.01.2000' }
  });
  assert.ok(changed.success);
  assert.notEqual(changed.version, editor.version);
  assert.equal(changed.data?.items.length, 1);
  assert.deepEqual(repo.getInvoiceData(invoiceId)?.items[0], kitchen);
  assert.equal(repo.getInvoiceData(invoiceId)?.supplier, mixed.supplier);
  assert.equal(repo.getInvoiceData(invoiceId)?.date, mixed.date);
  assert.equal(workflow.saveFromEditor(invoiceId, { version: editor.version, data: edited }).success, false);

  householdAvailable = true;
  transport.setProducts(catalog.filter(product => product.id === 'p2'));
  const resumed = new IikoInvoiceSync(transport, repo);
  assert.equal((await resumed.sync(invoiceId, editor.version)).stale, true);
  const retry = await resumed.sync(invoiceId, changed.version);
  assert.equal(retry.success, true);
  assert.deepEqual(retry.documentNumbers, { kitchen: 'DOC-0001', household: 'DOC-0002' });
  assert.deepEqual(transport.drafts.map(draft => draft.data.warehouse), ['kitchen', 'household']);
  assert.equal(transport.drafts[1].lines[0].qty, 2);
  assert.equal(transport.drafts[1].lines[0].sum, 400);
});

test('split sync records the kitchen draft before the household request and keeps it after a thrown error', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const { invoiceId } = repo.saveInvoice(mixed);
  let recordedBeforeHousehold: string | null | undefined;
  const transport = new InMemoryIikoTransport({
    products: catalog,
    beforeDraft: draft => {
      if (draft.data.warehouse !== 'household') return;
      recordedBeforeHousehold = repo.getInvoice(invoiceId)?.invoice.iiko_kitchen_document;
      throw new Error('Connection interrupted');
    }
  });
  const first = await new IikoInvoiceSync(transport, repo).sync(invoiceId).catch(() => undefined);
  assert.equal(recordedBeforeHousehold, 'DOC-0001');
  assert.equal(first?.partial, true);
  assert.match(first?.message || '', /проверьте документы/i);

  const afterRestart = await new IikoInvoiceSync(transport, repo).sync(invoiceId);
  assert.equal(afterRestart.requiresReview, true);
  assert.equal(afterRestart.documentNumbers?.kitchen, 'DOC-0001');
  assert.ok(afterRestart.reviewToken);
  assert.equal(transport.drafts.length, 1);
  const workflow = new InvoiceWorkflow({ repo, iiko: transport });
  assert.equal(workflow.confirmIikoDraftFound(invoiceId, afterRestart.reviewToken, '0012'), true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, '🍽 Кухня: DOC-0001, 🏠 Хоз: 0012');
});

test('finding the kitchen draft after a lost response leaves only household to send', async () => {
  const { repo, transport } = setup(catalog);
  const { invoiceId } = repo.saveInvoice(mixed);
  const token = repo.reserveForIiko(invoiceId, repo.getInvoice(invoiceId)?.invoice.raw_json);
  assert.ok(token);
  const workflow = new InvoiceWorkflow({ repo, iiko: transport });
  assert.equal(workflow.confirmIikoDraftFound(invoiceId, token, '0007'), true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'confirmed');
  assert.equal(await workflow.confirmAndSync(invoiceId).then(result => result.success), true);
  assert.deepEqual(transport.drafts.map(draft => draft.data.warehouse), ['household']);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, '🍽 Кухня: 0007, 🏠 Хоз: DOC-0001');
});

test('kitchen failure leaves the invoice pending for a retry', async () => {
  const { repo, sync } = setup(catalog, { failDraft: () => 'iiko 500' });
  const { invoiceId } = repo.saveInvoice(mixed);

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, false);
  assert.match(res.message || '', /«Кухня».*iiko 500/);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});

test('confident matches are remembered as product mappings', async () => {
  const { repo, sync } = setup([{ id: 'p1', name: 'Томаты', unit: 'кг' }]);
  const { invoiceId } = repo.saveInvoice(tomatoes());
  await sync.sync(invoiceId);
  assert.equal(repo.findProductMapping('Томаты')?.iikoProductId, 'p1');
});

test('catalog does not present local mappings or scanned names as iiko products when offline', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  repo.saveProductMapping('Лук', 'Лук репчатый', 'onion');
  const sync = new IikoInvoiceSync({
    getProducts: async () => { throw new Error('offline'); },
    createDraft: async () => ({ success: true, documentNumber: 'X' })
  }, repo);

  const products = await sync.getProducts();
  assert.deepEqual(products, []);
});

test('omitted unit uses the product unit while an explicit package blocks both drafts until resolved', async () => {
  const { repo, sync, transport } = setup([catalog[0], { ...catalog[1], unit: 'шт' }]);
  const { invoiceId } = repo.saveInvoice(mixed);
  const result = await sync.sync(invoiceId);
  assert.equal(result.success, false);
  assert.match(result.message || '', /уп.*шт/);
  assert.equal(transport.drafts.length, 0);
  const single = repo.saveInvoice({ ...mixed, items: [{ ...mixed.items[0], unit: undefined }], total_written: 300 });
  assert.equal((await sync.sync(single.invoiceId)).success, true);
  assert.equal(transport.drafts[0].lines[0].source?.unit, 'кг');
});

test('demo transport marks results as mock', async () => {
  const { repo, sync } = setup([{ id: 'p1', name: 'Сыр Фета', unit: 'кг' }], { demo: true });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Молоко', warehouse: 'kitchen', total_written: 500,
    items: [{ name: 'Сыр Фета', qty: 2, price: 250, sum: 500, warehouse: 'kitchen' }]
  });
  const res = await sync.sync(invoiceId);
  assert.equal(res.success, true);
  assert.equal(res.isMock, true);
  assert.equal(res.documentNumber, 'MOCK-0001');
});

test('sync refuses to send when the iiko catalog is unavailable and does not touch mappings', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  repo.saveProductMapping('Лук', 'Лук репчатый', 'onion');
  const drafts: IikoDraft[] = [];
  const sync = new IikoInvoiceSync({
    getProducts: async () => { throw new Error('offline'); },
    createDraft: async (d) => { drafts.push(d); return { success: true, documentNumber: 'X' }; }
  }, repo);
  const { invoiceId } = repo.saveInvoice(tomatoes());

  const res = await sync.sync(invoiceId);

  assert.equal(res.success, false);
  assert.match(res.message || '', /Номенклатура iiko недоступна/);
  assert.equal(drafts.length, 0, 'no draft without the real catalog');
  assert.equal(repo.findProductMapping('Томаты'), null, 'no mapping saved from a local stand-in catalog');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});

test('without a catalog, stand-in ids from the local catalog are never sent to iiko', async () => {
  const { repo, transport, sync } = setup([]);
  const data = tomatoes();
  data.items[0].iiko_product_id = 'known-3';
  const { invoiceId } = repo.saveInvoice(data);

  await sync.sync(invoiceId);

  assert.equal(transport.drafts[0]?.lines[0].productId, undefined);
});

test('IikoClient.createDraft refuses a draft with lines missing a product instead of dropping them', async () => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const client = new IikoClient({ url: 'http://iiko.invalid', login: 'bot', password: 'secret' });
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => { calls.push(String(url)); throw new Error('network must not be used'); }) as any;
  try {
    const res = await client.createDraft({
      data: tomatoes(),
      lines: [
        { name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' },
        { name: 'Укроп', qty: 1, price: 50, sum: 50 }
      ]
    });
    assert.equal(res.success, false);
    assert.match(res.message || '', /Укроп/);
    assert.deepEqual(calls, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('iiko document comment always marks the bot and keeps recognized notes', async () => {
  const { draftComment } = await import('../src/iiko/client.js');
  assert.equal(draftComment(undefined), 'Создано iiko-bot из фото накладной');
  assert.equal(draftComment('утро [Склад Кухня]'), 'Создано iiko-bot. утро [Склад Кухня]');
});

test('items mapped to Хознужды append their recognized text to the iiko draft comment', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const drafts: IikoDraft[] = [];
  const sync = new IikoInvoiceSync({
    getProducts: async () => [
      { id: 'p-tom', name: 'Томаты', unit: 'кг', type: 'GOODS' },
      { id: 'p-hoz', name: '|Т| Хознужды', unit: 'шт', type: 'GOODS' }
    ],
    createDraft: async (d) => { drafts.push(d); return { success: true, documentNumber: `DOC-${drafts.length}` }; }
  }, repo);

  const { invoiceId } = repo.saveInvoice({
    date: '06.04.2026',
    supplier: 'ИП Смирнов',
    warehouse: 'kitchen',
    total_written: 1500,
    items: [
      { name: 'Томаты', qty: 2, price: 300, sum: 600, unit: 'кг', warehouse: 'kitchen', iiko_product_id: 'p-tom', iiko_product_name: 'Томаты' },
      { name: 'Губки металлические', qty: 3, price: 100, sum: 300, unit: 'шт', warehouse: 'household', iiko_product_id: 'p-hoz', iiko_product_name: '|Т| Хознужды' },
      { name: 'Тряпка микрофибра', qty: 2, price: 300, sum: 600, unit: 'шт', warehouse: 'household', iiko_product_id: 'p-hoz', iiko_product_name: '|Т| Хознужды' }
    ]
  });

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, true);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0].data.notes, '[Склад Кухня]');
  assert.equal(drafts[1].data.notes, 'Хознужды: Губки металлические, Тряпка микрофибра [Хоз склад]');
});

test('a sync refused because the catalog was down succeeds on retry once iiko is back', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  let down = true;
  const drafts: IikoDraft[] = [];
  const sync = new IikoInvoiceSync({
    getProducts: async () => {
      if (down) throw new Error('offline');
      return [{ id: 'p1', name: 'Томаты', unit: 'кг' }];
    },
    createDraft: async (d) => { drafts.push(d); return { success: true, documentNumber: 'DOC-1' }; }
  }, repo);
  const { invoiceId } = repo.saveInvoice(tomatoes());

  assert.equal((await sync.sync(invoiceId)).success, false);
  down = false;
  const retry = await sync.sync(invoiceId);
  assert.equal(retry.success, true);
  assert.equal(drafts[0].lines[0].productId, 'p1');
});

test('demo mode with an empty catalog still records the draft with every line (intended)', async () => {
  const { repo, transport, sync } = setup([], { demo: true });
  const { invoiceId } = repo.saveInvoice(mixed);
  const res = await sync.sync(invoiceId);
  assert.equal(res.success, true);
  assert.equal(transport.drafts.flatMap(d => d.lines).length, 2);
});

test('stand-in ids from the offline hint catalog are never remembered in mappings', () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  repo.saveProductMapping('Лучок', 'Лук репчатый', 'known-3');
  repo.saveProductMapping('Морковка', 'Морковь', 'map-7');
  assert.equal(repo.findProductMapping('Лучок')?.iikoProductId, undefined);
  assert.equal(repo.findProductMapping('Лучок')?.iikoProductName, 'Лук репчатый');
  assert.equal(repo.findProductMapping('Морковка')?.iikoProductId, undefined);
});

test('a stand-in id does not erase a real id remembered for the same product', () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  repo.saveProductMapping('Лучок', 'Лук репчатый', 'onion-real');
  repo.saveProductMapping('Лучок', 'Лук репчатый', 'known-3');
  assert.equal(repo.findProductMapping('Лучок')?.iikoProductId, 'onion-real');
  repo.saveProductMapping('Лучок', 'Лук зелёный', 'map-9');
  assert.equal(repo.findProductMapping('Лучок')?.iikoProductId, undefined, 'another product: the old id must not stick');
});

function mockIiko(t: any, overrides: Record<string, (body: any) => Response> = {}) {
  const writes: { path: string; body: any }[] = [];
  const replies = new Map<string, unknown>([
    ['GET /api/documents/suppliers/list', { data: { farm: { id: 'farm', name: 'Овощи' } } }],
    ['GET /api/documents/storage/list', { data: [{ id: 'kitchen-storage', name: 'Склад Кухня' }] }],
    ['GET /api/documents/conception/list', { data: {} }],
    ['POST /api/documents/product/ids', [{ id: 'p1', product: 'p1' }]],
    ['GET /api/stores/list', { stores: [{ id: 'store' }] }],
    ['POST /api/documents/create', { data: { id: 'draft-9', documentNumber: '0009' } }],
    ['POST /api/documents/save/draft-9', { error: false }],
    ['POST /api/documents/update_status/draft-9', { error: false }]
  ]);
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method === 'POST') writes.push({ path: url.pathname, body });
    if (key === 'POST /api/auth/login') return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
    if (overrides[key]) return overrides[key](body);
    assert.ok(replies.has(key), `unexpected ${key}`);
    return Response.json(replies.get(key));
  });
  return writes;
}

async function draftWithMock(t: any, overrides: Record<string, (body: any) => Response>, data = tomatoes()) {
  const { IikoClient } = await import('../src/iiko/client.js');
  const writes = mockIiko(t, overrides);
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const res = await client.createDraft({ data, lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }] });
  return { res, paths: writes.map(w => w.path), writes };
}

const networkDown = () => { throw new TypeError('fetch failed'); };
const invalidLines = () => Response.json({ error: true, errorMessage: 'Неверная единица измерения' }, { status: 422 });

test('IikoClient preserves the ISO date entered on the invoice', async t => {
  const { res, writes } = await draftWithMock(t, {}, { ...tomatoes(), date: '2025-02-05' });
  assert.equal(res.success, true);
  assert.equal(writes.find(write => write.path === '/api/documents/create')?.body.dateIncoming, '2025-02-05T09:00:00+03:00');
});

test('IikoClient asks for a correction when the invoice date is impossible', async t => {
  const { res, paths } = await draftWithMock(t, {}, { ...tomatoes(), date: '31.02.2026' });
  assert.equal(res.success, false);
  assert.match(res.message || '', /дат[ау].*31\.02\.2026/i);
  assert.ok(!paths.includes('/api/documents/create'));
});

test('IikoClient only creates drafts for an unambiguous exact supplier name', async t => {
  const { res, paths } = await draftWithMock(t, {
    'GET /api/documents/suppliers/list': () => Response.json({
      data: { farm: { id: 'farm', name: 'ООО Овощи Север' } }
    })
  }, { ...tomatoes(), supplier: 'Овощи' });
  assert.equal(res.success, false);
  assert.match(res.message || '', /полное название/);
  assert.ok(!paths.includes('/api/documents/create'));
});

test('IikoClient stops before creating a draft if the destination warehouse is missing', async t => {
  const { res, paths } = await draftWithMock(t, {
    'GET /api/documents/storage/list': () => Response.json({
      data: [{ id: 'household', name: 'Хоз склад' }]
    })
  });
  assert.equal(res.success, false);
  assert.match(res.message || '', /склад.*Кухня.*не найден/i);
  assert.ok(!paths.includes('/api/documents/create'));
});

test('IikoClient stops before creating a draft if the warehouse name is ambiguous', async t => {
  const { res, paths } = await draftWithMock(t, {
    'GET /api/documents/storage/list': () => Response.json({
      data: [
        { id: 'k1', name: 'Кухня Горячий цех' },
        { id: 'k2', name: 'Кухня Холодный цех' }
      ]
    })
  });
  assert.equal(res.success, false);
  assert.match(res.message || '', /несколько складов.*Кухня/i);
  assert.ok(!paths.includes('/api/documents/create'));
});

test('IikoClient stops before creating a draft if iiko omits a product template', async t => {
  const { res, paths } = await draftWithMock(t, {
    'POST /api/documents/product/ids': () => Response.json([])
  });
  assert.equal(res.success, false);
  assert.match(res.message || '', /Томаты/);
  assert.ok(!paths.includes('/api/documents/create'));
});

test('IikoClient.createDraft deletes the unfinished draft when saving the lines fails', async (t) => {
  const { res, paths, writes } = await draftWithMock(t, { 'POST /api/documents/save/draft-9': invalidLines });
  assert.equal(res.success, false);
  assert.deepEqual(paths, ['/api/auth/login', '/api/documents/product/ids', '/api/documents/create', '/api/documents/save/draft-9', '/api/documents/update_status/draft-9']);
  assert.deepEqual(writes.at(-1)!.body, { status: 'DELETED', type: 'INCOMING_INVOICE' });
  assert.equal(res.message, 'iiko (422): Неверная единица измерения. Незавершённый черновик №0009 в iiko удалён');
});

test('IikoClient.createDraft hides the API path and document id when iiko rejects the lines', async (t) => {
  const { res } = await draftWithMock(t, {
    'POST /api/documents/save/draft-9': invalidLines
  });
  assert.equal(res.success, false);
  assert.doesNotMatch(res.message || '', /draft-9|\/api\//);
  assert.equal(res.message, 'iiko (422): Неверная единица измерения. Незавершённый черновик №0009 в iiko удалён');
});

test('IikoClient.createDraft omits the number of a draft iiko created without one', async (t) => {
  const { res } = await draftWithMock(t, {
    'POST /api/documents/create': () => Response.json({ data: { id: 'draft-9', documentNumber: '' } }),
    'POST /api/documents/save/draft-9': invalidLines
  });
  assert.equal(res.message, 'iiko (422): Неверная единица измерения. Незавершённый черновик в iiko удалён');
});

test('IikoClient.createDraft reports a create answer without a document id in Russian', async (t) => {
  const { res, paths } = await draftWithMock(t, { 'POST /api/documents/create': () => Response.json({ data: null }) });
  assert.equal(res.success, false);
  assert.match(res.message || '', /^iiko не вернул номер созданного документа.*проверьте/is);
  assert.ok(!paths.some(p => p.includes('update_status')));
});

test('IikoClient.createDraft names the leftover draft by number when the cleanup also fails', async (t) => {
  const { res } = await draftWithMock(t, {
    'POST /api/documents/save/draft-9': invalidLines,
    'POST /api/documents/update_status/draft-9': networkDown
  });
  assert.equal(res.success, false);
  assert.match(res.message || '', /остался незавершённый черновик №0009/);
  assert.doesNotMatch(res.message || '', /\.\.|draft-9/);
});

test('IikoClient.createDraft does not try a cleanup when nothing was created', async (t) => {
  const { res, paths } = await draftWithMock(t, { 'POST /api/documents/product/ids': networkDown });
  assert.equal(res.success, false);
  assert.ok(!paths.includes('/api/documents/create'));
  assert.ok(!paths.some(p => p.includes('update_status')));
});

test('IikoClient asks staff to verify drafts if the create request loses its response', async t => {
  const { res, paths } = await draftWithMock(t, { 'POST /api/documents/create': networkDown });
  assert.equal(res.success, false);
  assert.match(res.message || '', /проверьте.*«Документы».*повтор/i);
  assert.equal(paths.filter(path => path === '/api/documents/create').length, 1);
  assert.ok(!paths.some(path => path.includes('update_status')));
});

test('a lost save response keeps the known draft for review without deleting or resending it', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const writes = mockIiko(t, {
    'GET /api/documents/product/short_list': () => Response.json([{ id: 'p1', name: 'Томаты', unit: 'кг' }]),
    'POST /api/documents/save/draft-9': networkDown
  });
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({
    repo, iiko: new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' })
  });
  const { invoiceId } = repo.saveInvoice(tomatoes());

  const result = await workflow.confirmAndSync(invoiceId);
  assert.equal(result.requiresReview, true);
  assert.equal(result.documentNumber, '0009');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'needs_review');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, '0009');
  assert.ok(!writes.some(write => write.path.includes('update_status')));

  assert.equal((await workflow.confirmAndSync(invoiceId)).requiresReview, true);
  assert.equal(writes.filter(write => write.path === '/api/documents/create').length, 1);
  assert.ok(result.reviewToken);
  assert.equal(workflow.confirmIikoDraftFound(invoiceId, result.reviewToken, '0009'), true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
});

test('a gateway response during save leaves the draft available for review', async t => {
  const { res, paths } = await draftWithMock(t, {
    'POST /api/documents/save/draft-9': () => new Response('<html>gateway timeout</html>', { status: 504 })
  });
  assert.equal(res.requiresReview, true);
  assert.equal(res.documentNumber, '0009');
  assert.doesNotMatch(res.message || '', /<html>|draft-9|\/api\//);
  assert.ok(!paths.some(path => path.includes('update_status')));
});

test('a lost create response survives a restart and requires explicit review before any retry', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  let attempts = 0;
  const writes = mockIiko(t, {
    'GET /api/documents/product/short_list': () => Response.json([{ id: 'p1', name: 'Томаты', unit: 'кг' }]),
    'POST /api/documents/create': () => {
      if (++attempts === 1) return networkDown();
      return Response.json({ data: { id: 'draft-9', documentNumber: '0009' } });
    }
  });
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const makeWorkflow = () => new InvoiceWorkflow({
    repo, iiko: new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' })
  });
  const { invoiceId } = repo.saveInvoice(tomatoes());
  const interrupted = await makeWorkflow().confirmAndSync(invoiceId);
  assert.equal(interrupted.requiresReview, true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'needs_review');

  const restarted = makeWorkflow();
  assert.equal((await restarted.confirmAndSync(invoiceId)).requiresReview, true);
  assert.equal(attempts, 1);
  assert.equal((await restarted.applyHybridEdit(invoiceId, '1: 2 * 50')).success, false);
  assert.equal(restarted.rejectInvoice(invoiceId).success, false);
  assert.ok(interrupted.reviewToken);
  assert.equal(restarted.allowIikoRetry(invoiceId, interrupted.reviewToken), true);
  assert.equal(attempts, 1);

  assert.equal((await restarted.confirmAndSync(invoiceId)).success, true);
  assert.equal(attempts, 2);
  assert.equal(writes.filter(write => write.path === '/api/documents/save/draft-9').length, 1);
});

test('older review confirmations cannot release a newer attempt', () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const { invoiceId } = repo.saveInvoice(tomatoes());
  const raw = repo.getInvoice(invoiceId)?.invoice.raw_json;
  const first = repo.reserveForIiko(invoiceId, raw);
  assert.ok(first);
  assert.equal(repo.allowIikoRetry(invoiceId, first), true);
  const next = repo.reserveForIiko(invoiceId, raw);
  assert.ok(next);
  assert.notEqual(next, first);
  assert.equal(repo.allowIikoRetry(invoiceId, first), false);
  assert.equal(repo.confirmIikoDraftFound(invoiceId, first, '0009'), false);
  assert.equal(repo.confirmIikoDraftFound(invoiceId, next, '0009'), true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, '0009');
});

test('another workflow updating lines while the catalog loads invalidates the outgoing draft', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const { invoiceId } = repo.saveInvoice(tomatoes());
  const products = [{ id: 'p1', name: 'Томаты', unit: 'кг' }];
  const transport = new InMemoryIikoTransport({ products });
  const editor = new InvoiceWorkflow({ repo, iiko: transport });
  const originalGetProducts = transport.getProducts.bind(transport);
  transport.getProducts = async () => {
    assert.equal(editor.applyTextEdit(invoiceId, '1: 2 * 100').success, true);
    return originalGetProducts();
  };
  const result = await new IikoInvoiceSync(transport, repo).sync(invoiceId);
  assert.equal(result.success, false);
  assert.equal(transport.drafts.length, 0);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].qty, 2);
});

test('IikoClient caps waiting for requests and explains an iiko timeout', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  let requestSignal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (_input: string, init?: RequestInit) => {
    requestSignal = init?.signal || undefined;
    throw new DOMException('Timed out', 'TimeoutError');
  });
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const res = await client.createDraft({
    data: tomatoes(), lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }]
  });
  assert.ok(requestSignal instanceof AbortSignal);
  assert.match(res.message || '', /iiko не ответил вовремя.*вход в iiko/);
});

test('split sync: a failed household save reports partial success without promising a retry', async (t) => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const writes: string[] = [];
  let created = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    if (init?.method === 'POST') writes.push(url.pathname);
    switch (key) {
      case 'POST /api/auth/login': return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
      case 'GET /api/documents/suppliers/list': return Response.json({ data: { s: { id: 's', name: 'Смешанный' } } });
      case 'GET /api/documents/storage/list': return Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }, { id: 'h', name: 'Хоз склад' }] });
      case 'GET /api/documents/product/short_list': return Response.json([{ id: 'p1', name: 'Сыр', unit: 'кг' }, { id: 'p2', name: 'Перчатки латексные', unit: 'уп' }]);
      case 'GET /api/documents/conception/list': return Response.json({ data: {} });
      case 'POST /api/documents/product/ids': return Response.json([{ id: 'p1', product: 'p1' }, { id: 'p2', product: 'p2' }]);
      case 'GET /api/stores/list': return Response.json({ stores: [{ id: 'store' }] });
      case 'POST /api/documents/create': created++; return Response.json({ data: { id: `d${created}`, documentNumber: `000${created}` } });
      case 'POST /api/documents/save/d1': return Response.json({ error: false });
      case 'POST /api/documents/save/d2': return invalidLines();
      case 'POST /api/documents/update_status/d2': return Response.json({ error: false });
    }
    throw new Error(`unexpected ${key}`);
  });
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const sync = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const { invoiceId } = repo.saveInvoice({ ...mixed, supplier: 'Смешанный' });

  const res = await sync.sync(invoiceId);

  assert.equal(res.partial, true);
  assert.ok(writes.includes('/api/documents/update_status/d2'), 'unfinished household draft removed');
  assert.doesNotMatch(res.message || '', /можно повторить|\.\./);
  assert.match(res.message || '', /Незавершённый черновик №0002 в iiko удалён/);
});

test('iiko retries handshake timeouts before handing a single socket to HTTP', () => {
  const options = { hostname: 'iiko.test', protocol: 'https:', port: '443' };
  const socket = new Socket();
  let attempts = 0;
  let delivered = 0;
  const connect = iikoConnector((target, callback) => {
    assert.equal(target, options);
    attempts++;
    callback(Object.assign(new Error(), { code: 'UND_ERR_CONNECT_TIMEOUT' }), null);
  }, (target, callback) => {
    assert.equal(target, options);
    assert.equal(attempts, 3);
    attempts++;
    callback(null, socket);
  });
  connect(options, (err, result) => {
    assert.equal(err, null);
    assert.equal(result, socket);
    delivered++;
  });
  socket.destroy();
  assert.equal(attempts, 4);
  assert.equal(delivered, 1);
});

test('iiko caps connection attempts and stops on certificate or DNS errors', () => {
  for (const [code, expected] of [['ETIMEDOUT', 4], ['CERT_HAS_EXPIRED', 1], ['ENOTFOUND', 1]] as const) {
    let attempts = 0;
    let reported = 0;
    const failure = Object.assign(new Error(), { code });
    const dial: import('undici').buildConnector.connector = (_target, callback) => {
      attempts++;
      callback(failure, null);
    };
    const connect = iikoConnector(dial, dial);
    connect({ hostname: 'iiko.test', protocol: 'https:', port: '443' }, (err, socket) => {
      assert.equal(err, failure);
      assert.equal(socket, null);
      reported++;
    });
    assert.equal(reported, 1);
    assert.equal(attempts, expected);
  }
});

test('IikoClient retries safe GET/login requests on transient network timeout without retrying create', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const counts: Record<string, number> = {};
  const connectTimeout = () =>
    new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    counts[key] = (counts[key] || 0) + 1;
    if (key === 'POST /api/auth/login') {
      if (counts[key] === 1) throw connectTimeout();
      return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=ok' } });
    }
    if (key === 'GET /api/documents/suppliers/list') {
      if (counts[key] === 1) throw connectTimeout();
      return Response.json({ data: { s1: { id: 's1', name: 'ИП Оздоев (Пчелка)' } } });
    }
    if (key === 'GET /api/documents/storage/list') {
      return Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] });
    }
    if (key === 'GET /api/documents/conception/list') {
      return Response.json({ data: {} });
    }
    if (key === 'POST /api/documents/product/ids') {
      return Response.json([{ id: 'p1', product: 'p1', unitName: 'кг' }]);
    }
    if (key === 'GET /api/stores/list') {
      return Response.json({ stores: [{ id: 'store' }] });
    }
    if (key === 'POST /api/documents/create') {
      throw connectTimeout();
    }
    throw new Error(`unexpected ${key}`);
  });

  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const suppliers = await client.getSuppliers(true);
  assert.equal(suppliers.length, 1);
  assert.equal(counts['POST /api/auth/login'], 2, 'login retried once after connect timeout');
  assert.equal(counts['GET /api/documents/suppliers/list'], 2, 'GET retried once after connect timeout');

  const draftRes = await client.createDraft({
    data: { ...tomatoes(), supplier: 'ИП Оздоев (Пчелка)' },
    lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }]
  });
  assert.equal(draftRes.success, false);
  assert.equal(draftRes.requiresReview, true);
  assert.equal(counts['POST /api/documents/create'], 1, 'document creation must never be retried automatically');
  assert.match(draftRes.message || '', /создание черновика, UND_ERR_CONNECT_TIMEOUT/);
  assert.doesNotMatch(draftRes.message || '', /\/api\/|secret|iiko\.test/);
});

test('IikoInvoiceSync hides raw fetch failed in catalog-unavailable error message', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const sync = new IikoInvoiceSync({
    getProducts: async () => { throw new TypeError('fetch failed'); },
    createDraft: async () => ({ success: true, documentNumber: 'DOC-1' })
  }, repo);
  const { invoiceId } = repo.saveInvoice(tomatoes());

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, false);
  assert.match(res.message || '', /Нет связи с iiko/);
  assert.doesNotMatch(res.message || '', /fetch failed/i);
});

test('IikoInvoiceSync stops on a non-convertible unit mismatch before creating a draft', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    switch (key) {
      case 'POST /api/auth/login': return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
      case 'GET /api/documents/suppliers/list': return Response.json({ data: { s: { id: 's', name: 'Овощи' } } });
      case 'GET /api/documents/storage/list': return Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] });
      case 'GET /api/documents/product/short_list': return Response.json([
        { id: 'oil-1', name: '|Т| Масло фритюрное', type: 'GOODS', isDeleted: false }
      ]);
      case 'GET /api/documents/conception/list': return Response.json({ data: {} });
      case 'POST /api/documents/product/ids': return Response.json([
        { id: 'oil-1', product: 'oil-1', unitName: 'л' }
      ]);
      case 'GET /api/stores/list': return Response.json({ stores: [{ id: 'store' }] });
    }
    throw new Error(`unexpected ${key}`);
  });
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const sync = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const { invoiceId } = repo.saveInvoice({
    date: '29.11.2026',
    supplier: 'Овощи',
    warehouse: 'kitchen',
    total_written: 3000,
    items: [{
      name: 'масло фри',
      qty: 3,
      unit: 'уп',
      price: 1000,
      sum: 3000,
      warehouse: 'kitchen',
      iiko_product_name: '|Т| Масло фритюрное',
      iiko_product_id: 'oil-1'
    }]
  });

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, false);
  assert.match(res.message || '', /расхождение единиц.*уп.*л/i);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});

test('an incomplete catalog cannot send gram quantities as kilograms', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  let unitRequests = 0;
  const writes = mockIiko(t, {
    'GET /api/documents/product/short_list': () => Response.json([{ id: 'p1', name: 'Томаты', type: 'GOODS' }]),
    'POST /api/documents/product/ids': () => ++unitRequests === 1
      ? invalidLines()
      : Response.json([{ id: 'p1', unitName: 'кг' }])
  });
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const sync = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const { invoiceId } = repo.saveInvoice({
    ...tomatoes(), items: [{ ...tomatoes().items[0], qty: 375, unit: 'г', price: 0.5, sum: 187.5 }]
  });
  const res = await sync.sync(invoiceId);
  assert.equal(res.success, true);
  assert.equal(unitRequests, 2);
  const [line] = writes.find(write => write.path === '/api/documents/save/draft-9')?.body.items || [];
  assert.deepEqual([line.amount, line.price, line.sum], [0.375, 500, 187.5]);
  assert.match(res.unitWarnings?.[0] || '', /375 г → 0\.375 кг/);
});

test('IikoClient deduplicates concurrent getProducts calls, respects clearProductsCache, and survives product/ids failure', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  let shortListCalls = 0;
  let releaseFirst!: () => void;
  const gate = new Promise<void>(resolve => { releaseFirst = resolve; });

  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const path = new URL(input).pathname;
    if (path === '/api/auth/login') {
      return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
    }
    if (path === '/api/documents/product/short_list') {
      shortListCalls++;
      if (shortListCalls === 1) await gate;
      return Response.json([
        { id: `p-${shortListCalls}`, name: '|Т| Товар', type: 'GOODS', isDeleted: false }
      ]);
    }
    if (path === '/api/documents/product/ids') {
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    }
    throw new Error(`unexpected ${path}`);
  });

  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const p1 = client.getProducts();
  const p2 = client.getProducts();
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(shortListCalls, 1, 'concurrent calls share one fetch');
  assert.equal(r1[0].id, 'p-1');
  assert.equal(r2[0].id, 'p-1');

  // Clearing cache invalidates cache and triggers a fresh fetch even without forceRefresh
  client.clearProductsCache();
  const r3 = await client.getProducts();
  assert.equal(shortListCalls, 2);
  assert.equal(r3[0].id, 'p-2');
});

test('IikoClient never retries POST /api/documents/save or permanent DNS errors (ENOTFOUND)', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const counts: Record<string, number> = {};
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    counts[key] = (counts[key] || 0) + 1;
    if (key === 'POST /api/auth/login') return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
    if (key === 'GET /api/documents/suppliers/list') {
      if (counts[key] === 1) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
      return Response.json({ data: { s: { id: 's', name: 'Овощи' } } });
    }
    if (key === 'GET /api/documents/storage/list') return Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] });
    if (key === 'GET /api/documents/conception/list') return Response.json({ data: {} });
    if (key === 'POST /api/documents/product/ids') return Response.json([{ id: 'p1', product: 'p1', unitName: 'кг' }]);
    if (key === 'GET /api/stores/list') return Response.json({ stores: [{ id: 'store' }] });
    if (key === 'POST /api/documents/create') return Response.json({ data: { id: 'd1', documentNumber: '0099' } });
    if (key === 'POST /api/documents/save/d1') {
      throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    }
    throw new Error(`unexpected ${key}`);
  });

  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  await assert.rejects(() => client.getSuppliers(true));
  assert.equal(counts['GET /api/documents/suppliers/list'], 1, 'ENOTFOUND must not be retried');

  const draftRes = await client.createDraft({
    data: tomatoes(),
    lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }]
  });
  assert.equal(draftRes.success, false);
  assert.equal(draftRes.requiresReview, true);
  assert.equal(counts['POST /api/documents/save/d1'], 1, 'save must never be retried automatically');
  assert.match(draftRes.message || '', /сохранение строк, UND_ERR_CONNECT_TIMEOUT/);
});

test('IikoInvoiceSync persists products and suppliers in SQLite, survives restarts offline, and keeps cache on failed refresh', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  let offline = false;
  let fetchCalls = 0;

  t.mock.method(globalThis, 'fetch', async (input: string) => {
    fetchCalls++;
    if (offline) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    const path = new URL(input).pathname;
    if (path === '/api/auth/login') return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
    if (path === '/api/documents/product/short_list') {
      return Response.json([{ id: 'p1', name: '|Т| Помидор', type: 'GOODS', isDeleted: false }]);
    }
    if (path === '/api/documents/product/ids') {
      return Response.json([{ id: 'p1', unitName: 'кг' }]);
    }
    if (path === '/api/documents/suppliers/list') {
      return Response.json({ data: { s1: { id: 's1', name: 'ИП Оздоев (Пчелка)' } } });
    }
    throw new Error(`unexpected ${path}`);
  });

  const firstSync = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const firstRefs = await firstSync.getReferences();
  assert.equal(firstRefs.products.length, 1);
  assert.equal(firstRefs.products[0].unit, 'кг');
  assert.equal(firstRefs.suppliers.length, 1);
  assert.equal(firstRefs.fromCache, false);

  // Simulate process restart with new IikoClient + offline network
  offline = true;
  const callsBeforeRestart = fetchCalls;
  const restartedSync = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const cachedRefs = await restartedSync.getReferences();
  assert.equal(cachedRefs.fromCache, true);
  assert.equal(fetchCalls, callsBeforeRestart, 'fresh SQLite cache must not hit network');
  assert.equal(cachedRefs.products[0].id, 'p1');
  assert.equal(cachedRefs.suppliers[0].name, 'ИП Оздоев (Пчелка)');

  // Forced refresh while offline must preserve the existing SQLite snapshot
  const failedRefresh = await restartedSync.getReferences({ forceRefresh: true });
  assert.equal(failedRefresh.products.length, 1);
  assert.equal(failedRefresh.suppliers.length, 1);
  assert.match(failedRefresh.refreshIssue ?? '', /iiko/);
  assert.equal((await restartedSync.getReferences()).refreshIssue, failedRefresh.refreshIssue);
});

test('IikoClient getProducts uses differential product/ids enrichment when knownUnits are provided', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const requestedIds: string[][] = [];

  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === '/api/auth/login') return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
    if (path === '/api/documents/product/short_list') {
      return Response.json([
        { id: 'old-1', name: '|Т| Сахар', type: 'GOODS', isDeleted: false, containers: [{ id: 'bag', name: 'Мешок', count: 25 }] },
        { id: 'new-2', name: '|Т| Соль', type: 'GOODS', isDeleted: false }
      ]);
    }
    if (path === '/api/documents/product/ids') {
      const ids = JSON.parse(String(init?.body || '[]')) as string[];
      requestedIds.push(ids);
      return Response.json(ids.map(id => ({ id, unitName: 'кг' })));
    }
    throw new Error(`unexpected ${path}`);
  });

  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const products = await client.getProducts({ knownUnits: new Map([['old-1', 'кг']]) });
  assert.deepEqual(requestedIds, [['new-2']], 'only newly added GOODS without cached unit must be fetched');
  assert.equal(products[0].containers?.[0].count, 25);
  assert.deepEqual(products.map(p => ({ id: p.id, unit: p.unit })), [
    { id: 'old-1', unit: 'кг' },
    { id: 'new-2', unit: 'кг' }
  ]);
});

test('IikoClient createDraft reuses cached references and refreshes once if a new supplier is missing from cache', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const counts: Record<string, number> = {};
  let supplierVersion = 1;

  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    counts[key] = (counts[key] || 0) + 1;
    switch (key) {
      case 'POST /api/auth/login': return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
      case 'GET /api/documents/suppliers/list':
        return Response.json({
          data: supplierVersion === 1
            ? { s1: { id: 's1', name: 'Овощи' } }
            : { s1: { id: 's1', name: 'Овощи' }, s2: { id: 's2', name: 'Новый поставщик' } }
        });
      case 'GET /api/documents/storage/list': return Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] });
      case 'GET /api/documents/conception/list': return Response.json({ data: { c1: { id: 'c1', code: 'no_concept' } } });
      case 'GET /api/stores/list': return Response.json({ stores: [{ id: 'store-1' }] });
      case 'POST /api/documents/product/ids': return Response.json([{ id: 'p1', product: 'p1', unitName: 'кг' }]);
      case 'POST /api/documents/create': return Response.json({ data: { id: 'd1', documentNumber: '0010' } });
      case 'POST /api/documents/save/d1': return Response.json({ error: false });
    }
    throw new Error(`unexpected ${key}`);
  });

  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const first = await client.createDraft({
    data: tomatoes(),
    lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }]
  });
  assert.equal(first.success, true);

  // Second draft with same supplier must reuse cached suppliers/storages/conception/store (0 extra GETs)
  const second = await client.createDraft({
    data: tomatoes(),
    lines: [{ name: 'Томаты', qty: 2, price: 100, sum: 200, productId: 'p1' }]
  });
  assert.equal(second.success, true);
  assert.equal(counts['GET /api/documents/suppliers/list'], 1);
  assert.equal(counts['GET /api/documents/storage/list'], 1);
  assert.equal(counts['GET /api/documents/conception/list'], 1);
  assert.equal(counts['GET /api/stores/list'], 1);

  // Third draft with a newly added supplier triggers one forceRefresh of suppliers and succeeds
  supplierVersion = 2;
  const third = await client.createDraft({
    data: { ...tomatoes(), supplier: 'Новый поставщик' },
    lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }]
  });
  assert.equal(third.success, true);
  assert.equal(counts['GET /api/documents/suppliers/list'], 2);
});

test('IikoInvoiceSync preserves known units and backdates SQLite TTL when product/ids fails during forceRefresh', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  let failProductIds = false;

  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const path = new URL(input).pathname;
    if (path === '/api/auth/login') return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
    if (path === '/api/documents/product/short_list') {
      return Response.json([{ id: 'p1', name: '|Т| Помидор', type: 'GOODS', isDeleted: false }]);
    }
    if (path === '/api/documents/product/ids') {
      if (failProductIds) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
      return Response.json([{ id: 'p1', unitName: 'кг' }]);
    }
    if (path === '/api/documents/suppliers/list') {
      return Response.json({ data: { s1: { id: 's1', name: 'Овощи' } } });
    }
    throw new Error(`unexpected ${path}`);
  });

  const sync = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const initial = await sync.getReferences();
  assert.equal(initial.products[0].unit, 'кг');

  // Force refresh while product/ids fails: must keep unit='кг' from fallbackUnits and mark refreshFailed
  failProductIds = true;
  const partial = await sync.getReferences({ forceRefresh: true });
  assert.equal(partial.products[0].unit, 'кг', 'existing unit must never be wiped on product/ids failure');
  assert.equal(partial.refreshFailed, true);

  const stored = repo.iikoReferences.get<Array<{ id: string; unit?: string }>>('products');
  assert.equal(stored?.data[0].unit, 'кг');
  const ageMs = Date.now() - Date.parse(stored!.updatedAt);
  assert.ok(ageMs > 5 * 60 * 60 * 1000, 'partial enrichment must backdate updatedAt for 5-min retry, not 6h');
});

test('IikoInvoiceSync hydrates static_meta/suppliers across restarts and refreshes differentially on unmatched item', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const counts: Record<string, number> = {};
  let catalogVersion = 1;

  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    counts[key] = (counts[key] || 0) + 1;
    switch (key) {
      case 'POST /api/auth/login': return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } });
      case 'GET /api/documents/suppliers/list':
        return Response.json({ data: { s1: { id: 's1', name: 'Овощи' } } });
      case 'GET /api/documents/storage/list':
        return Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] });
      case 'GET /api/documents/conception/list':
        return Response.json({ data: { c1: { id: 'c1', code: 'no_concept' } } });
      case 'GET /api/stores/list':
        return Response.json({ stores: [{ id: 'store-1' }] });
      case 'GET /api/documents/product/short_list':
        return Response.json(
          catalogVersion === 1
            ? [{ id: 'p1', name: 'Томаты', type: 'GOODS', isDeleted: false }]
            : [
                { id: 'p1', name: 'Томаты', type: 'GOODS', isDeleted: false },
                { id: 'p2', name: 'Кинза свежая', type: 'GOODS', isDeleted: false }
              ]
        );
      case 'POST /api/documents/product/ids': {
        const ids = JSON.parse(String(init?.body || '[]')) as string[];
        return Response.json(ids.map(id => ({ id, product: id, unitName: 'кг' })));
      }
      case 'POST /api/documents/create':
        return Response.json({ data: { id: `d-${counts[key]}`, documentNumber: `000${counts[key]}` } });
      case 'POST /api/documents/save/d-1':
      case 'POST /api/documents/save/d-2':
        return Response.json({ error: false });
    }
    throw new Error(`unexpected ${key}`);
  });

  // First sync populates SQLite cache (products, suppliers, static_meta)
  const sync1 = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const { invoiceId: id1 } = repo.saveInvoice(tomatoes());
  assert.equal((await sync1.sync(id1)).success, true);
  assert.equal(counts['GET /api/documents/suppliers/list'], 1);
  assert.equal(counts['GET /api/documents/storage/list'], 1);

  // Backdate products snapshot by 10 minutes (> 5m SYNC_STALE_RETRY_MS) and restart with a new IikoClient
  const prevProducts = repo.iikoReferences.get('products')!;
  repo.iikoReferences.save('products', prevProducts.data, new Date(Date.now() - 10 * 60 * 1000).toISOString());
  catalogVersion = 2;

  const sync2 = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const { invoiceId: id2 } = repo.saveInvoice({
    date: '29.11.2026',
    supplier: 'Овощи',
    warehouse: 'kitchen',
    total_written: 150,
    items: [{ name: 'Кинза свежая', qty: 1, unit: 'кг', price: 150, sum: 150, warehouse: 'kitchen' }]
  });
  const res2 = await sync2.sync(id2);
  assert.equal(res2.success, true, 'newly added product is picked up via differential refresh on unmatched item');
  assert.equal(counts['GET /api/documents/suppliers/list'], 1, 'hydrated suppliers reused across restart');
  assert.equal(counts['GET /api/documents/storage/list'], 1, 'hydrated storages reused across restart');
  assert.equal(counts['GET /api/documents/conception/list'], 1, 'hydrated conception reused across restart');
  assert.equal(counts['GET /api/stores/list'], 1, 'hydrated store reused across restart');
});

test('IikoInvoiceSync fails fast on suppliers when products fail and returns partial SQLite cache immediately', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const paths: string[] = [];

  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const path = new URL(input).pathname;
    paths.push(path);
    throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
  });

  const sync = new IikoInvoiceSync(new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }), repo);
  const empty = await sync.getReferences();
  assert.equal(empty.products.length, 0);
  assert.equal(empty.suppliers.length, 0);
  assert.equal(paths.filter(p => p === '/api/auth/login').length, 1, 'must not retry login a second time for suppliers after products failed');

  // Seed partial cache (only products present): getReferences() must return immediately without blocking
  repo.iikoReferences.save('products', [{ id: 'p1', name: '|Т| Сахар', unit: 'кг', type: 'GOODS' }]);
  const partial = await sync.getReferences();
  assert.equal(partial.fromCache, true);
  assert.equal(partial.products.length, 1);
  assert.equal(partial.suppliers.length, 0);
});
