import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { showDraftCheck } from '../src/bot/card-delivery.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler, type WebAppServerOptions } from '../src/webapp/server.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData } from '../src/types/index.js';
import { webAppFetch } from './helpers/webapp-request.js';

const botToken = 'webapp-scenarios';
const onion = { name: 'Лук', qty: 2, price: 100, sum: 200, unit: 'кг', warehouse: 'kitchen' as const, iiko_product_id: 'onion', iiko_product_name: 'Лук' };
const gloves = { name: 'Перчатки', qty: 1, price: 50, sum: 50, unit: 'уп', warehouse: 'household' as const, iiko_product_id: 'gloves', iiko_product_name: 'Перчатки' };

function initData(ageSeconds = 0): string {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - ageSeconds), user: JSON.stringify({ id: 123 }) });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  return params.toString();
}

function setup(t: TestContext, options: WebAppServerOptions = {}) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const state = { lose: undefined as 'stored' | 'nothing' | undefined };
  const iiko: InMemoryIikoTransport = new InMemoryIikoTransport({
    suppliers: ['Ферма'],
    products: [{ id: 'onion', name: 'Лук', unit: 'кг', type: 'GOODS' }, { id: 'gloves', name: 'Перчатки', unit: 'уп', type: 'GOODS' }],
    failDraft: draft => {
      if (!state.lose) return undefined;
      if (state.lose === 'stored') iiko.documents.set('lost', { id: 'lost', number: '0961', status: 'DRAFT', editable: true, ...iiko.contentOf(draft) });
      return { message: 'Нет связи с iiko', requiresReview: true };
    }
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const save = (overrides: Partial<InvoiceData> = {}) => repo.saveInvoice({
    date: '23.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items: [onion], ...overrides
  }, { chatId: 123, userId: 123, cardMessageId: 50 }).invoiceId;
  const lose = async (kind: 'stored' | 'nothing', overrides: Partial<InvoiceData> = {}) => {
    const id = save(overrides);
    state.lose = kind;
    assert.equal((await workflow.confirmAndSync(id)).requiresReview, true);
    state.lose = undefined;
    return id;
  };
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken, requireAuth: true, allowedUserIds: [123], ...options }));
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `tma ${initData()}`, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    return { status: response.status, etag: response.headers.get('etag'), size: text.length, json: text ? JSON.parse(text) : undefined };
  };
  return { repo, iiko, workflow, save, lose, call, request };
}

test('an unchanged invoice list is not sent again', async t => {
  const { save, workflow, call } = setup(t);
  const id = save();
  const first = await call('/api/invoices/recent?limit=200');
  assert.equal(first.status, 200);
  assert.ok(first.etag);
  const same = await call('/api/invoices/recent?limit=200', undefined, { 'If-None-Match': first.etag! });
  assert.deepEqual([same.status, same.size], [304, 0]);
  workflow.rejectInvoice(id);
  const changed = await call('/api/invoices/recent?limit=200', undefined, { 'If-None-Match': first.etag! });
  assert.deepEqual([changed.status, changed.json.invoices[0].status], [200, 'rejected']);
});

test('the invoice list carries the supplier number and the items to search by', async t => {
  const { save, call } = setup(t);
  save({ supplier_invoice_number: 'УТ-7788', items: [onion, gloves] });
  const { invoices } = (await call('/api/invoices/recent')).json;
  assert.equal(invoices[0].supplierNumber, 'УТ-7788');
  assert.match(invoices[0].itemNames, /Лук.*Перчатки/);
});

test('a save returns the price comparison of the saved data', async t => {
  const { repo, workflow, save, call } = setup(t);
  await workflow.confirmAndSync(save({ date: '01.12.2026' }));
  const id = save({ items: [{ ...onion, price: 1000, sum: 2000 }] });
  const opened = (await call(`/api/invoice/${id}?includeReferences=0`)).json;
  assert.equal(opened.comparison.priceComparisons[0].isAnomaly, true);
  const saved = await call(`/api/invoice/${id}`, { version: opened.version, data: { ...opened.data, items: [onion] } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.comparison.priceComparisons[0].trend, 'same');
  assert.equal(repo.getInvoiceData(id)!.items[0].price, 100);
});

test('an expired window is reported in Russian and marked as expired', async t => {
  const { save, call } = setup(t);
  const id = save();
  const answer = await call(`/api/invoice/${id}`, { data: {} }, { Authorization: `tma ${initData(90_000)}` });
  assert.deepEqual([answer.status, answer.json.expired], [401, true]);
  assert.match(answer.json.message, /больше суток/);
  const forged = await call(`/api/invoice/${id}`, undefined, { Authorization: `tma auth_date=${Math.floor(Date.now() / 1000)}&hash=00` });
  assert.deepEqual([forged.status, forged.json.expired], [401, undefined]);
});

test('an unconfirmed send is found in iiko and linked from the Mini App', async t => {
  const shown: number[] = [];
  const { workflow, lose, call } = setup(t, { onDraftCheck: id => { shown.push(id); } });
  const id = await lose('stored');
  const opened = (await call(`/api/invoice/${id}?includeReferences=0`)).json;
  assert.equal(opened.review.warehouse, 'kitchen');
  const { token } = opened.review;

  const found = await call(`/api/invoice/${id}/draft-check`, { action: 'find', token });
  assert.deepEqual([found.status, found.json.outcome.status, found.json.outcome.document.number], [200, 'found', '0961']);
  assert.equal((await call(`/api/invoice/${id}?includeReferences=0`)).json.review.outcome.status, 'found');

  const linked = await call(`/api/invoice/${id}/draft-check`, { action: 'link', token, number: '0961' });
  assert.deepEqual([linked.status, linked.json.success], [200, true]);
  const { invoice } = workflow.getInvoiceCard(id)!.domain;
  assert.deepEqual([invoice.status, invoice.iiko_document_id], ['synced', '0961']);
  assert.deepEqual(shown, [id, id]);
});

test('an invoice without a draft in iiko returns to work only by an explicit answer', async t => {
  const { workflow, lose, call } = setup(t);
  const id = await lose('nothing');
  const { token } = (await call(`/api/invoice/${id}?includeReferences=0`)).json.review;
  assert.equal((await call(`/api/invoice/${id}/draft-check`, { action: 'find', token })).json.outcome.status, 'none');
  const link = await call(`/api/invoice/${id}/draft-check`, { action: 'link', token, number: '0961' });
  assert.equal(link.status, 409);
  assert.equal(workflow.getInvoiceCard(id)!.domain.invoice.status, 'needs_review');

  assert.equal((await call(`/api/invoice/${id}/draft-check`, { action: 'absent', token })).status, 200);
  assert.equal(workflow.getInvoiceCard(id)!.domain.invoice.status, 'pending');
  const late = await call(`/api/invoice/${id}/draft-check`, { action: 'absent', token });
  assert.deepEqual([late.status, late.json.stale], [409, true]);
});

test('checking a draft needs a signed in employee and a known action', async t => {
  const { lose, call, request } = setup(t);
  const id = await lose('nothing');
  const { token } = (await call(`/api/invoice/${id}?includeReferences=0`)).json.review;
  assert.equal((await request(`/api/invoice/${id}/draft-check`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await call(`/api/invoice/${id}/draft-check`, { action: 'other', token })).status, 400);
  assert.equal((await call(`/api/invoice/999/draft-check`, { action: 'find', token })).status, 409);
});

test('the chat card follows a draft check made in the Mini App', async t => {
  const { workflow, lose } = setup(t);
  const sent: Array<{ method: string; text: string }> = [];
  const bot = { api: {
    editMessageText: async (_chat: number, _id: number, text: string) => { sent.push({ method: 'edit', text }); },
    sendMessage: async (_chat: number, text: string) => { sent.push({ method: 'send', text }); return { message_id: 51 }; }
  } } as any;
  const id = await lose('stored');
  const search = (await workflow.draftSearch.run(id))!;
  await showDraftCheck(bot, workflow, id);
  assert.match(sent.at(-1)!.text, /Нашёл черновик/);
  assert.equal(await workflow.linkFoundDraft(id, search.token, '0961'), true);
  await showDraftCheck(bot, workflow, id);
  assert.match(sent.at(-1)!.text, /Создано в iiko.*0961/s);

  const absent = await lose('nothing');
  workflow.allowIikoRetry(absent, workflow.getInvoiceCard(absent)!.domain.invoice.iiko_attempt_token!);
  await showDraftCheck(bot, workflow, absent);
  assert.equal(sent.at(-1)!.method, 'edit');
  assert.doesNotMatch(sent.at(-1)!.text, /Нашёл|Создано/);
});
