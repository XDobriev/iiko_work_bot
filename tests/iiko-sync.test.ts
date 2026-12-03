import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { IikoInvoiceSync } from '../src/iiko/invoice-sync.js';
import { InMemoryIikoTransport, InMemoryIikoTransportOptions, IikoDraft } from '../src/iiko/transport.js';
import { CatalogProduct } from '../src/iiko/matcher.js';
import { InvoiceData } from '../src/types/index.js';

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
    { name: 'Сыр', qty: 1, price: 300, sum: 300, warehouse: 'kitchen' },
    { name: 'Перчатки латексные', qty: 1, price: 200, sum: 200, warehouse: 'household' }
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

test('single-warehouse invoice: one draft, invoice marked synced, retry is idempotent', async () => {
  const { repo, transport, sync } = setup([{ id: 'p1', name: 'Томаты', unit: 'кг' }]);
  const { invoiceId } = repo.saveInvoice(tomatoes());

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, true, res.message);
  assert.equal(res.isSplit, false);
  assert.equal(transport.drafts.length, 1);
  assert.deepEqual(transport.drafts[0].lines, [{ productId: 'p1', name: 'Томаты', qty: 1, price: 100, sum: 100 }]);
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

test('household failure after kitchen success is recorded as partial and not retried', async () => {
  const { repo, transport, sync } = setup(catalog, {
    failDraft: (draft: IikoDraft) =>
      draft.data.warehouse === 'household' ? 'Хоз склад закрыт на инвентаризацию' : undefined
  });
  const { invoiceId } = repo.saveInvoice(mixed);

  const res = await sync.sync(invoiceId);
  assert.equal(res.success, false);
  assert.equal(res.partial, true);
  assert.equal(res.isSplit, true);
  assert.equal(res.documentNumbers?.kitchen, 'DOC-0001');
  assert.match(res.message || '', /Накладная «Кухня» успешно создана в iiko/);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
  assert.equal(repo.getInvoice(invoiceId)?.invoice.iiko_document_id, '🍽 Кухня: DOC-0001 (Хоз склад: ошибка)');

  const retry = await sync.sync(invoiceId);
  assert.equal(retry.alreadySynced, true);
  assert.equal(transport.drafts.length, 1, 'kitchen draft must not be duplicated');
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

test('catalog falls back to local mappings when iiko is unavailable', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  repo.saveProductMapping('Лук', 'Лук репчатый', 'onion');
  const sync = new IikoInvoiceSync({
    getProducts: async () => { throw new Error('offline'); },
    createDraft: async () => ({ success: true, documentNumber: 'X' })
  }, repo);

  const products = await sync.getProducts();
  assert.deepEqual(products.map(p => p.id), ['onion']);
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

async function draftWithMock(t: any, overrides: Record<string, (body: any) => Response>) {
  const { IikoClient } = await import('../src/iiko/client.js');
  const writes = mockIiko(t, overrides);
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const res = await client.createDraft({ data: tomatoes(), lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }] });
  return { res, paths: writes.map(w => w.path), writes };
}

const networkDown = () => { throw new TypeError('fetch failed'); };

test('IikoClient.createDraft deletes the unfinished draft when saving the lines fails', async (t) => {
  const { res, paths, writes } = await draftWithMock(t, { 'POST /api/documents/save/draft-9': networkDown });
  assert.equal(res.success, false);
  assert.deepEqual(paths, ['/api/auth/login', '/api/documents/product/ids', '/api/documents/create', '/api/documents/save/draft-9', '/api/documents/update_status/draft-9']);
  assert.deepEqual(writes.at(-1)!.body, { status: 'DELETED', type: 'INCOMING_INVOICE' });
  assert.equal(res.message, 'Нет связи с iiko. Незавершённый черновик №0009 в iiko удалён');
});

test('IikoClient.createDraft hides the API path and document id when iiko rejects the lines', async (t) => {
  const { res } = await draftWithMock(t, {
    'POST /api/documents/save/draft-9': () => Response.json({ error: true, errorMessage: 'Неверная единица измерения' }, { status: 500 })
  });
  assert.equal(res.success, false);
  assert.doesNotMatch(res.message || '', /draft-9|\/api\//);
  assert.equal(res.message, 'iiko (500): Неверная единица измерения. Незавершённый черновик №0009 в iiko удалён');
});

test('IikoClient.createDraft omits the number of a draft iiko created without one', async (t) => {
  const { res } = await draftWithMock(t, {
    'POST /api/documents/create': () => Response.json({ data: { id: 'draft-9', documentNumber: '' } }),
    'POST /api/documents/save/draft-9': () => { throw new TypeError('fetch failed'); }
  });
  assert.equal(res.message, 'Нет связи с iiko. Незавершённый черновик в iiko удалён');
});

test('IikoClient.createDraft reports a create answer without a document id in Russian', async (t) => {
  const { res, paths } = await draftWithMock(t, { 'POST /api/documents/create': () => Response.json({ data: null }) });
  assert.equal(res.success, false);
  assert.equal(res.message, 'iiko не вернул номер созданного документа');
  assert.ok(!paths.some(p => p.includes('update_status')));
});

test('IikoClient.createDraft names the leftover draft by number when the cleanup also fails', async (t) => {
  const { res } = await draftWithMock(t, {
    'POST /api/documents/save/draft-9': networkDown,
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
      case 'POST /api/documents/save/d2': throw new TypeError('fetch failed');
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
