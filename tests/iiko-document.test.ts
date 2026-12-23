import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IikoClient } from '../src/iiko/client.js';
import type { IikoDraft } from '../src/iiko/transport.js';

const draft: IikoDraft = {
  data: { date: '02.12.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 1100, supplier_invoice_number: '77',
    items: [{ name: 'Томаты', qty: 2, price: 550, sum: 1100, unit: 'кг' }] },
  lines: [{ name: 'Томаты', qty: 2, price: 550, sum: 1100, productId: 'p1' }]
};

const stored = () => ({
  id: 'd1', documentNumber: '0967', status: 'DRAFT', editable: true, comment: 'Создано iiko-bot из фото накладной',
  dateIncoming: '2026-12-02T09:00:00.000+03:00', conception: 'c-old', store: '140485', supplier: 'farm', storage: 'k',
  incomingDocumentNumber: null, invoice: null, dueDate: '2026-12-20', sum: 5200, sumWithoutNds: 5200,
  items: [{ id: 'row-1', product: 'p1', name: 'Томаты', amount: 10, price: 520, sum: 5200 }]
});

function server(t: TestContext, document: Record<string, unknown> = stored(), overrides: Record<string, () => Response> = {}) {
  const calls: Array<{ key: string; url: string; body?: any }> = [];
  const replies: Record<string, () => Response> = {
    'POST /api/auth/login': () => Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } }),
    'GET /api/documents/suppliers/list': () => Response.json({ data: { farm: { id: 'farm', name: 'Овощи' } } }),
    'GET /api/documents/storage/list': () => Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] }),
    'GET /api/documents/conception/list': () => Response.json({ data: {} }),
    'GET /api/stores/list': () => Response.json({ stores: [{ id: '140485' }] }),
    'POST /api/documents/product/ids': () => Response.json([{ id: 'p1', product: 'p1' }]),
    'GET /api/documents/get/d1': () => Response.json({ data: document }),
    'POST /api/documents/save/d1': () => Response.json({ error: false }),
    'GET /api/documents/list': () => Response.json({ data: { documents: [
      { id: 'sale', documentNumber: '0967', type: 'SALES_DOCUMENT', status: 'PROCESSED', comment: null },
      { id: 'old', documentNumber: '0967', type: 'INCOMING_INVOICE', status: 'DELETED', comment: 'Создано iiko-bot' },
      { id: 'd1', documentNumber: '0967', type: 'INCOMING_INVOICE', status: 'DRAFT', comment: 'Создано iiko-bot. [Склад Кухня]' },
      { id: 'hand', documentNumber: '0968', type: 'INCOMING_INVOICE', status: 'DRAFT', comment: 'вручную' }
    ] } }),
    ...overrides
  };
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    calls.push({ key, url: url.search, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const reply = replies[key];
    assert.ok(reply, `unexpected ${key}`);
    return reply();
  });
  return { calls, client: new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' }) };
}

test('a bot draft is found by number within 31 days of the invoice date', async t => {
  const { client, calls } = server(t);
  assert.equal(await client.findDraftId('0967', '2026-12-02'), 'd1');
  assert.equal(await client.findDraftId('0968', '2026-12-02'), undefined, 'a document without the bot mark is not ours');
  const list = calls.find(c => c.key === 'GET /api/documents/list')!;
  assert.equal(list.url, '?dateFrom=2026-11-01&dateTo=2027-01-02&store=140485');
});

test('bot documents around a date are listed without deleted and foreign ones', async t => {
  const { client, calls } = server(t);
  assert.deepEqual(await client.listBotDocuments('2026-12-02'), [{ id: 'd1', number: '0967' }]);
  assert.equal(calls.find(c => c.key === 'GET /api/documents/list')!.url, '?dateFrom=2026-12-01&dateTo=2026-12-03&store=140485');
});

test('a document is read with supplier and storage names', async t => {
  const { client } = server(t);
  assert.deepEqual(await client.getDocument('d1'), {
    id: 'd1', number: '0967', status: 'DRAFT', editable: true, date: '2026-12-02', supplierId: 'farm', supplierName: 'Овощи',
    supplierNumber: '', storageId: 'k', storageName: 'Склад Кухня',
    lines: [{ productId: 'p1', name: 'Томаты', qty: 10, price: 520, sum: 5200 }]
  });
});

test('a preview shows what would be written and writes nothing', async t => {
  const { client, calls } = server(t);
  const preview = await client.previewDraft(draft);
  assert.ok(preview.success);
  assert.deepEqual(preview.content, {
    date: '2026-12-02', supplierId: 'farm', supplierName: 'Овощи', supplierNumber: '77', storageId: 'k', storageName: 'Склад Кухня',
    lines: [{ productId: 'p1', name: 'Томаты', qty: 2, price: 550, sum: 1100 }]
  });
  assert.ok(calls.every(c => !/create|save/.test(c.key)));
});

test('an update saves the same document with the full new line list and keeps iiko fields', async t => {
  const { client, calls } = server(t);
  const result = await client.updateDraft('d1', draft);
  assert.equal(result.success, true);
  assert.equal(result.documentNumber, '0967');
  assert.ok(!calls.some(c => c.key === 'POST /api/documents/create'));
  const body = calls.find(c => c.key === 'POST /api/documents/save/d1')!.body;
  assert.equal(body.status, 'DRAFT');
  assert.equal(body.documentNumber, '0967');
  assert.equal(body.dateIncoming, '2026-12-02T09:00:00.000+03:00', 'an unchanged date keeps its time');
  assert.equal(body.conception, 'c-old');
  assert.equal(body.dueDate, '2026-12-20');
  assert.equal(body.incomingDocumentNumber, '77');
  assert.equal(body.sum, undefined, 'iiko computes totals from the lines');
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].amount, 2);
  assert.equal(body.items[0].id, null);
});

test('an update refreshes the iiko draft comment when notes are provided', async t => {
  const { client, calls } = server(t);
  const withNotes = { ...draft, data: { ...draft.data, notes: 'Хознужды: Губки' } };
  const result = await client.updateDraft('d1', withNotes);
  assert.equal(result.success, true);
  const body = calls.find(c => c.key === 'POST /api/documents/save/d1')!.body;
  assert.equal(body.comment, 'Создано iiko-bot. Хознужды: Губки');
});

test('a posted or deleted document is never saved', async t => {
  for (const status of ['PROCESSED', 'DELETED']) {
    const { client, calls } = server(t, { ...stored(), status });
    const result = await client.updateDraft('d1', draft);
    assert.equal(result.success, false);
    assert.match(result.message || '', /проведён или удалён/);
    assert.ok(!calls.some(c => c.key.startsWith('POST /api/documents/save')));
    t.mock.restoreAll();
  }
});

test('a lost save response asks for a check, a refusal does not', async t => {
  const lost = server(t, stored(), { 'POST /api/documents/save/d1': () => { throw new TypeError('fetch failed'); } });
  assert.equal((await lost.client.updateDraft('d1', draft)).requiresReview, true);
  t.mock.restoreAll();
  const refused = server(t, stored(), {
    'POST /api/documents/save/d1': () => Response.json({ error: true, errorMessage: 'период закрыт' }, { status: 422 })
  });
  const result = await refused.client.updateDraft('d1', draft);
  assert.equal(result.requiresReview, undefined);
  assert.match(result.message || '', /период закрыт/);
});
