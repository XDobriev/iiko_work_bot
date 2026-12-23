import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { webAppFetch } from './helpers/webapp-request.js';
import { InvoiceData } from '../src/types/index.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';

test('only an authorized complete review of the current invoice version can create an iiko draft', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'onion', name: 'Лук', unit: 'кг' }, { id: 'glove', name: 'Перчатки', unit: 'уп' }]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const data: InvoiceData = {
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 2, price: 90, sum: 180, unit: 'кг' }]
  };
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  const botToken = 'test-confirm-token';
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const auth = (id: number) => {
    const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) });
    params.set('hash', createHmac('sha256', secret).update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
    return `tma ${params}`;
  };
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken, allowedUserIds: [123] }));
  const endpoint = `/api/invoice/${invoiceId}/confirm`;
  const version = workflow.editorInvoice(invoiceId)!.version;
  const send = (authorization: string | null, reviewedItems: number[], reviewedVersion = version) => request(endpoint, {
    method: 'POST', headers: authorization ? { Authorization: authorization } : {},
    body: JSON.stringify({ version: reviewedVersion, reviewedItems })
  });
  assert.equal((await send(null, [0])).status, 401);
  assert.equal((await send(auth(456), [0])).status, 403);
  assert.equal((await send(auth(123), [])).status, 400);
  const stale = await send(auth(123), [0], '0123456789abcdef');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { stale?: boolean }).stale, true);
  assert.equal(iiko.drafts.length, 0);

  const confirmed = await send(auth(123), [0]);
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json() as { documentNumber: string }).documentNumber, 'DOC-0001');
  const repeated = await send(auth(123), [0]);
  assert.equal((await repeated.json() as { alreadySynced?: boolean }).alreadySynced, true);
  assert.equal(iiko.drafts.length, 1);

  const { invoiceId: mixed } = repo.saveInvoice({
    ...data, items: [data.items[0], { name: 'Перчатки', qty: 1, price: 99, sum: 99, unit: 'уп', warehouse: 'household' }]
  }, { userId: 123, chatId: 123 });
  const mixedVersion = workflow.editorInvoice(mixed)!.version;
  const confirmMixed = () => request(`/api/invoice/${mixed}/confirm`, {
    method: 'POST', headers: { Authorization: auth(123) }, body: JSON.stringify({ version: mixedVersion, reviewedItems: [0, 1] })
  });
  assert.equal((await confirmMixed()).status, 200);
  const repeatedMixed = await confirmMixed();
  assert.equal(repeatedMixed.status, 200);
  assert.equal((await repeatedMixed.json() as { alreadySynced?: boolean }).alreadySynced, true);
  assert.equal(iiko.drafts.length, 3);
});

test('Mini App loads the invoice without waiting for iiko and authenticates access to its Telegram photo', async t => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo });
  const data: InvoiceData = { date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', items: [], total_written: null };
  const { invoiceId } = repo.saveInvoice(data, { photoFileId: 'original-telegram-photo' });
  t.mock.method(workflow, 'editorReferences', async () => { throw new Error('test iiko unavailable'); });

  const botToken = 'test-photo-token';
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 123 }) });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  const headers = { Authorization: `tma ${params}` };
  const downloadInvoicePhoto = t.mock.fn(async (fileId: string) => {
    assert.equal(fileId, 'original-telegram-photo');
    return Buffer.from('original');
  });
  const request = webAppFetch(createWebAppRequestHandler(workflow, {
    botToken, requireAuth: true, allowedUserIds: [123], downloadInvoicePhoto
  }));
  const url = `/api/invoice/${invoiceId}`;

  assert.equal((await request(`${url}/photo`)).status, 401);
  assert.equal(downloadInvoicePhoto.mock.callCount(), 0);
  const invoice = await request(`${url}?includeReferences=0`, { headers });
  assert.equal(invoice.status, 200);
  assert.equal((await invoice.json() as { hasPhoto: boolean }).hasPhoto, true);
  const photo = await request(`${url}/photo`, { headers });
  assert.equal(photo.headers.get('content-type'), 'image/jpeg');
  assert.equal(photo.headers.get('cache-control'), 'no-store');
  assert.equal(await photo.text(), 'original');
});

test('Mini App preserves UTF-8 text across HTTP chunks and rejects oversized saves', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo });
  const data: InvoiceData = {
    date: '08.12.2026', supplier: 'Фермеры', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 90, sum: 90 }]
  };
  const { invoiceId } = repo.saveInvoice(data);
  const request = webAppFetch(createWebAppRequestHandler(workflow));
  const path = `/api/invoice/${invoiceId}`;
  const edited = { ...data, supplier: 'Чистая ферма' };
  const utf8 = Buffer.from(JSON.stringify(edited), 'utf8');
  const cut = utf8.indexOf(Buffer.from('Ч', 'utf8')) + 1;
  assert.ok(cut > 1);
  const saved = await request(path, { method: 'POST', body: [utf8.subarray(0, cut), utf8.subarray(cut)] });
  assert.equal(saved.status, 200);
  assert.equal(repo.getInvoiceData(invoiceId)?.supplier, 'Чистая ферма');

  const tooLarge = await request(path, { method: 'POST', body: Buffer.alloc(5 * 1024 * 1024 + 1, 0x20) });
  assert.equal(tooLarge.status, 413);
  assert.equal(repo.getInvoiceData(invoiceId)?.supplier, 'Чистая ферма');

  const invalidTotal = await request(path, {
    method: 'POST',
    body: JSON.stringify({ ...edited, items: [{ name: 'Лук', qty: 1e200, price: 1e200, sum: 0 }] })
  });
  assert.equal(invalidTotal.status, 400);
  assert.equal(repo.getInvoiceData(invoiceId)?.items[0].sum, 90);
});

test('Mini App returns an HTTP error when the invoice cannot be loaded and still serves subsequent requests', async t => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo });
  t.mock.method(workflow, 'editorView', async () => { throw new Error('test data source unavailable'); });
  const request = webAppFetch(createWebAppRequestHandler(workflow));

  const failed = await request('/api/invoice/latest');
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /test data source unavailable/);
  assert.equal((await request('/health')).status, 200);
});

test('WebApp Server: end-to-end API, static serving, and CORS', async () => {
  // Use in-memory SQLite database initialized with full schema
  const memDb = getDatabase(':memory:');

  const repo = new InvoicesRepository(memDb);
  const workflow = new InvoiceWorkflow({ repo });

  // Create test invoice
  const initialData: InvoiceData = {
    date: '14.11.2026',
    supplier: 'ООО Мясокомбинат',
    warehouse: 'kitchen',
    items: [
      { name: 'Говядина вырезка', qty: 5, price: 900, sum: 4500, unit: 'кг' },
      { name: 'Телятина', qty: 3, price: 750, sum: 2250, unit: 'кг' }
    ],
    total_written: 6750
  };

  const { invoiceId } = repo.saveInvoice(initialData);

  // Pass requests through the same HTTP handler used by the server.
  const updates: Array<{ invoiceId: number; cardText: string }> = [];

  const request = webAppFetch(createWebAppRequestHandler(workflow, {
    onInvoiceUpdated: (invId, cardText) => {
      updates.push({ invoiceId: invId, cardText });
    }
  }));

  // 1. Health Check
  const healthRes = await request(`/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json() as { status: string };
  assert.equal(healthJson.status, 'ok');

  // 2. CORS Preflight
  const corsRes = await request(`/api/invoice/${invoiceId}`, { method: 'OPTIONS' });
  assert.equal(corsRes.status, 204);
  assert.equal(corsRes.headers.get('access-control-allow-origin'), '*');

  // 3. Static WebApp HTML
  const htmlRes = await request(`/webapp`);
  assert.equal(htmlRes.status, 200);
  const htmlText = await htmlRes.text();
  assert.ok(htmlText.includes('telegram-web-app.js'), 'HTML should contain telegram-web-app script');
  assert.ok(htmlText.includes('Редактор накладной'), 'HTML should contain editor title');
  assert.ok(htmlText.includes('disableVerticalSwipes'), 'HTML should configure disableVerticalSwipes');
  assert.ok(htmlText.includes('iiko-matcher-box'), 'HTML should contain iiko matcher UI box');
  assert.ok(htmlText.includes('id="cabinet-view"'), 'HTML should include personal cabinet view');
  assert.ok(htmlText.includes('id="photo-rotate-left"') && htmlText.includes('id="photo-rotate-right"'), 'HTML should include photo rotate buttons');
  assert.ok(htmlText.includes('autocomplete-list'), 'HTML should include custom scrollable autocomplete list');
  assert.equal(/<input[^>]*\blist=/i.test(htmlText), false, 'HTML inputs must not use native datalist attribute (breaks Android WebView)');

  // 4. GET /api/invoice/latest
  const latestRes = await request(`/api/invoice/latest`);
  assert.equal(latestRes.status, 200);
  const latestJson = await latestRes.json() as { success: boolean; invoiceId: number; data: InvoiceData };
  assert.equal(latestJson.success, true);
  assert.equal(latestJson.invoiceId, invoiceId);

  // 5. GET /api/invoices/recent
  const recentRes = await request(`/api/invoices/recent?limit=50`);
  assert.equal(recentRes.status, 200);
  const recentJson = await recentRes.json() as {
    success: boolean;
    recognitionQueueCount: number;
    invoices: Array<{ id: number; itemsCount: number; hasPhoto: boolean }>;
  };
  assert.equal(recentJson.success, true);
  assert.equal(typeof recentJson.recognitionQueueCount, 'number');
  const foundRecent = recentJson.invoices.find(inv => inv.id === invoiceId);
  assert.ok(foundRecent);
  assert.equal(foundRecent.itemsCount, 2);
  assert.equal(foundRecent.hasPhoto, false);

  // 6. GET /api/invoice/:id
  const invRes = await request(`/api/invoice/${invoiceId}`);
  assert.equal(invRes.status, 200);
  const invJson = await invRes.json() as {
    success: boolean;
    data: InvoiceData;
    knownItems: string[];
    recentInvoices: Array<{ id: number }>;
    catalogProducts: any[];
    matcherAnalysis: any;
  };
  assert.equal(invJson.success, true);
  assert.equal(invJson.data.supplier, 'ООО Мясокомбинат');
  assert.equal(invJson.data.items.length, 2);
  assert.ok(Array.isArray(invJson.recentInvoices));
  assert.ok(Array.isArray(invJson.catalogProducts));
  assert.ok(invJson.matcherAnalysis);
  assert.ok(Array.isArray(invJson.matcherAnalysis.items));

  // 6.1. GET /api/match-item
  const matchItemRes = await request(`/api/match-item?name=Говядина`);
  assert.equal(matchItemRes.status, 200);
  const matchItemJson = await matchItemRes.json() as { success: boolean; analysis: any };
  assert.equal(matchItemJson.success, true);
  assert.ok(matchItemJson.analysis);
  assert.ok(matchItemJson.analysis.status);

  // 7. POST /api/invoice/:id (Edit via WebApp)
  const updatedData: InvoiceData = {
    date: '14.11.2026',
    supplier: 'ООО Мясокомбинат Люкс',
    warehouse: 'household',
    items: [
      { name: 'Говядина вырезка', qty: 6, price: 950, sum: 5700, unit: 'кг' },
      { name: 'Специи', qty: 2, price: 150, sum: 300, unit: 'уп' }
    ],
    total_written: 6000
  };

  const editRes = await request(`/api/invoice/${invoiceId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data: updatedData,
      mappings: [
        { rawName: 'Говядина вырезка', iikoProductName: 'Говядина (вырезка охл)', iikoProductId: 'iiko-gov-01' }
      ]
    })
  });

  assert.equal(editRes.status, 200);
  const editJson = await editRes.json() as { success: boolean; data: InvoiceData };
  assert.equal(editJson.success, true);
  assert.equal(editJson.data.warehouse, 'household');
  assert.equal(editJson.data.items.length, 2);

  // Verify onInvoiceUpdated callback was fired!
  assert.equal(updates[0]?.invoiceId, invoiceId);
  assert.match(updates[0]?.cardText || '', /Хоз склад/);

  // Verify persisted in SQLite
  const verifyDomain = repo.getInvoice(invoiceId);
  assert.ok(verifyDomain);
  assert.equal(verifyDomain.data.supplier, 'ООО Мясокомбинат Люкс');
  assert.equal(verifyDomain.data.warehouse, 'household');
  assert.equal(verifyDomain.invoice.total_calculated, 6000);

  // Verify mapping was saved
  const mapping = repo.findProductMapping('Говядина вырезка');
  assert.ok(mapping);
  assert.equal(mapping.iikoProductName, 'Говядина (вырезка охл)');

  // 8. GET /api/products
  const prodRes = await request(`/api/products`);
  assert.equal(prodRes.status, 200);
  const prodJson = await prodRes.json() as { success: boolean; mappings: Array<{ raw_name: string }> };
  assert.equal(prodJson.success, true);
  assert.ok(prodJson.mappings.some(m => m.raw_name === 'Говядина вырезка'));

  // 9. POST /api/mapping
  const mapRes = await request(`/api/mapping`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rawName: 'Кинза свежая',
      iikoProductName: 'Кинза зелень',
      iikoProductId: 'iiko-kinza-12'
    })
  });
  assert.equal(mapRes.status, 200);
  const verifyKinza = repo.findProductMapping('Кинза свежая');
  assert.ok(verifyKinza);
  assert.equal(verifyKinza.iikoProductName, 'Кинза зелень');
});

test('Mini App P1-P3 APIs: reject, reprocess with rotated photo, merge, mappings CRUD, batch sent check, and UI markers', async t => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpPhotosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-bot-webapp-test-'));
  t.after(() => fs.rmSync(tmpPhotosDir, { recursive: true, force: true }));
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    suppliers: ['ООО Ферма'],
    products: [
      { id: 'p-1', name: 'Говядина', unit: 'кг', type: 'GOODS' },
      { id: 'p-2', name: 'Транспортный расход', type: 'SERVICE' }
    ]
  });
  let reprocessCalls = 0;
  let lastReprocessTask: string | undefined;
  const recognizer = {
    recognize: async (_buf: Buffer, opts?: { task?: string }) => {
      reprocessCalls++;
      lastReprocessTask = opts?.task;
      return {
        date: '16.11.2026',
        supplier: 'ООО Ферма',
        warehouse: 'kitchen' as const,
        total_written: 1200,
        notes: 'Перераспознано',
        items: [{ name: 'Говядина', qty: 2, price: 600, sum: 1200, unit: 'кг', warehouse: 'kitchen' as const }]
      };
    },
    recognizeVoice: async () => { throw new Error('unused'); },
    recognizeEdit: async () => { throw new Error('unused'); },
    recognizeVoiceEdit: async () => { throw new Error('unused'); }
  };
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer, photosDir: tmpPhotosDir });
  const rejectedIds: number[] = [];
  const updatedIds: number[] = [];
  const botToken = 'test-p1-p3-token';
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const auth = (id: number) => {
    const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) });
    params.set('hash', createHmac('sha256', secret).update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
    return `tma ${params}`;
  };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: auth(123) };
  const request = webAppFetch(createWebAppRequestHandler(workflow, {
    botToken,
    allowedUserIds: [123],
    requireAuth: false,
    onInvoiceRejected: (id) => { rejectedIds.push(id); },
    onInvoiceUpdated: (id) => { updatedIds.push(id); }
  }));

  // 1. HTML includes all new P1-P3 controls
  const html = await (await request('/webapp')).text();
  for (const marker of [
    'id="duplicate-warning"',
    'id="notes-input"',
    'id="readiness-checklist"',
    'id="inline-save-btn"',
    'id="btn-next-work"',
    'id="btn-reject-invoice"',
    'id="photo-reprocess"',
    'id="photo-sheets"',
    'id="btn-merge-toggle"',
    'id="btn-check-sent-batch"',
    'data-filter="mappings"'
  ]) {
    assert.ok(html.includes(marker), `HTML must include ${marker}`);
  }

  // 2. Create two pending invoices and verify unmatchedCount in /api/invoices/recent
  const first = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Не указан', warehouse: 'kitchen', total_written: 600, notes: 'Оплата наличными',
    items: [{ name: 'Неизвестный товар', qty: 1, price: 600, sum: 600, unit: 'кг', warehouse: 'kitchen' }]
  }).invoiceId;
  const second = repo.saveInvoice({
    date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'household', total_written: 500,
    items: [{ name: 'Транспортный расход', qty: 1, price: 500, sum: 500, unit: 'шт', iiko_product_id: 'p-2', iiko_product_name: 'Транспортный расход' }]
  }).invoiceId;

  // Strict auth is enforced on sensitive endpoints even when requireAuth: false
  assert.equal((await request(`/api/invoice/${first}/reject`, { method: 'POST' })).status, 401);
  assert.equal((await request(`/api/invoice/${first}/reprocess`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await request(`/api/invoice/${first}/merge`, { method: 'POST', body: JSON.stringify({ sourceInvoiceId: second }) })).status, 401);
  assert.equal((await request('/api/mappings', { method: 'DELETE', body: JSON.stringify({ rawName: 'x' }) })).status, 401);
  assert.equal((await request('/api/invoices/check-sent', { method: 'POST', body: JSON.stringify({ invoiceIds: [first] }) })).status, 401);
  assert.equal((await request(`/api/invoice/${first}/reject`, { method: 'POST', headers: { Authorization: auth(999) } })).status, 403);

  const recentJson = await (await request('/api/invoices/recent')).json() as {
    invoices: Array<{ id: number; unmatchedCount: number }>;
  };
  assert.equal(recentJson.invoices.find(i => i.id === first)?.unmatchedCount, 1);
  assert.equal(recentJson.invoices.find(i => i.id === second)?.unmatchedCount, 0);

  // Notes appear in Telegram card formatter
  const cardText = workflow.getInvoiceCard(first)?.cardText || '';
  assert.match(cardText, /💬 Оплата наличными/);

  // 3a. Reprocess rejects invalid image bytes before overwriting anything, then succeeds with valid JPEG & preserves supplier rule
  const badReprocess = await request(`/api/invoice/${first}/reprocess`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ imageBase64: Buffer.from('not-an-image').toString('base64') })
  });
  assert.equal(badReprocess.status, 409);
  assert.equal(reprocessCalls, 0);

  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
  const currentVersion = workflow.editorInvoice(first)!.version;
  const reprocessRes = await request(`/api/invoice/${first}/reprocess`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ version: currentVersion, imageBase64: `data:image/jpeg;base64,${fakeJpeg}` })
  });
  assert.equal(reprocessRes.status, 200);
  assert.equal(reprocessCalls, 1);
  assert.equal(lastReprocessTask, 'complex');
  assert.equal(repo.getInvoice(first)?.data.items[0].name, 'Говядина');

  // 3b. Merge second invoice into first (stale version refused, valid version atomic & preserves source warehouse)
  const staleMerge = await request(`/api/invoice/${first}/merge`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ sourceInvoiceId: second, version: '0000000000000000' })
  });
  assert.equal(staleMerge.status, 409);

  const firstVersion = workflow.editorInvoice(first)!.version;
  const mergeRes = await request(`/api/invoice/${first}/merge`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ sourceInvoiceId: second, version: firstVersion })
  });
  assert.equal(mergeRes.status, 200);
  const mergedTarget = repo.getInvoice(first);
  const mergedSource = repo.getInvoice(second);
  assert.equal(mergedTarget?.data.items.length, 2);
  assert.equal(mergedTarget?.data.items[1].warehouse, 'household', 'source item keeps its own warehouse');
  assert.equal(mergedTarget?.data.total_written, 1700);
  assert.equal(mergedSource?.invoice.status, 'rejected');
  assert.equal(repo.hasSnapshot(first), false, 'merge clears target undo snapshot so Undo cannot drop merged lines');
  assert.ok(updatedIds.includes(first));
  assert.ok(rejectedIds.includes(second));

  // 4. A merged invoice cannot be recognized again: that would drop the lines of the other sheet
  const mergedReprocess = await request(`/api/invoice/${first}/reprocess`, { method: 'POST', headers: authHeaders, body: '{}' });
  assert.equal(mergedReprocess.status, 409);
  assert.equal(repo.getInvoice(first)?.data.items.length, 2);

  // 5. Reject a third invoice from Mini App
  const third = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Дубль', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }]
  }).invoiceId;
  const rejectRes = await request(`/api/invoice/${third}/reject`, { method: 'POST', headers: authHeaders });
  assert.equal(rejectRes.status, 200);
  assert.equal(repo.getInvoice(third)?.invoice.status, 'rejected');
  assert.ok(rejectedIds.includes(third));

  // 6. Mappings & supplier rules GET and DELETE
  workflow.saveProductMapping('говяд', 'Говядина', 'p-1');
  db.prepare(`
    INSERT INTO supplier_item_rules (supplier, item, source_unit, product_id, units_per_package, target_unit)
    VALUES ('ооо ферма', 'говяд', 'уп', 'p-1', 2, 'кг')
  `).run();
  const listMapRes = await request('/api/mappings');
  assert.equal(listMapRes.status, 200);
  const listMapJson = await listMapRes.json() as {
    mappings: Array<{ raw_name: string }>;
    supplierRules: Array<{ supplier: string; item: string }>;
  };
  assert.ok(listMapJson.mappings.some(m => m.raw_name === 'говяд'));
  assert.ok(listMapJson.supplierRules.some(r => r.item === 'говяд'));

  const delMapRes = await request('/api/mappings', {
    method: 'DELETE',
    headers: authHeaders,
    body: JSON.stringify({ kind: 'product_mapping', rawName: 'говяд' })
  });
  assert.equal(delMapRes.status, 200);
  assert.equal(repo.findProductMapping('говяд'), null);

  const delRuleRes = await request('/api/mappings', {
    method: 'DELETE',
    headers: authHeaders,
    body: JSON.stringify({ kind: 'supplier_rule', supplier: 'ооо ферма', item: 'говяд', sourceUnit: 'уп' })
  });
  assert.equal(delRuleRes.status, 200);
  assert.equal(repo.getAllSupplierRules().length, 0);

  // 7. Batch sent status check
  const syncRes = await workflow.confirmAndSync(first);
  assert.equal(syncRes.success, true);
  const batchRes = await request('/api/invoices/check-sent', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ invoiceIds: [first] })
  });
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json() as { success: boolean; results: Record<string, { success: boolean; canEdit: boolean }> };
  assert.equal(batchJson.success, true);
  assert.equal(batchJson.results[String(first)]?.success, true);
  assert.equal(batchJson.results[String(first)]?.canEdit, true);
});
