import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { IikoClient } from '../src/iiko/client.js';
import { IikoInvoiceSync } from '../src/iiko/invoice-sync.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const tomatoes = (): InvoiceData => ({
  date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
  items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
});
const networkDown = () => { throw new TypeError('fetch failed'); };

async function draftWith(t: any, overrides: Record<string, () => Response>) {
  const paths: string[] = [];
  const replies = new Map<string, () => Response>([
    ['POST /api/auth/login', () => Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } })],
    ['GET /api/documents/suppliers/list', () => Response.json({ data: { farm: { id: 'farm', name: 'Овощи' } } })],
    ['GET /api/documents/storage/list', () => Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] })],
    ['GET /api/documents/conception/list', () => Response.json({ data: {} })],
    ['GET /api/stores/list', () => Response.json({ stores: [{ id: 'store' }] })],
    ['POST /api/documents/product/ids', () => Response.json([{ id: 'p1', product: 'p1' }])],
    ['POST /api/documents/create', () => Response.json({ data: { id: 'd1', documentNumber: '0001' } })],
    ['POST /api/documents/save/d1', () => Response.json({ error: false })]
  ]);
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    paths.push(key);
    const reply = overrides[key] ?? replies.get(key);
    assert.ok(reply, `unexpected ${key}`);
    return reply();
  });
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const res = await client.createDraft({ data: tomatoes(), lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }] });
  return { res, paths };
}

test('a connection failure before the create request is retryable', async t => {
  const { res, paths } = await draftWith(t, { 'POST /api/documents/product/ids': networkDown });
  assert.equal(res.retryable, true);
  assert.ok(!paths.includes('POST /api/documents/create'));
});

test('a gateway answer to a read is retryable', async t => {
  const { res } = await draftWith(t, { 'POST /api/documents/product/ids': () => new Response('<html></html>', { status: 502 }) });
  assert.equal(res.retryable, true);
});

test('a lost create response is never retryable', async t => {
  const { res } = await draftWith(t, { 'POST /api/documents/create': networkDown });
  assert.equal(res.retryable, undefined);
  assert.equal(res.requiresReview, true);
});

test('a refusal by iiko is not retryable', async t => {
  const { res } = await draftWith(t, {
    'POST /api/documents/product/ids': () => Response.json({ error: true, errorMessage: 'нет' }, { status: 422 })
  });
  assert.equal(res.retryable, undefined);
});

test('a wrong password is not retryable, a login gateway error is', async t => {
  const wrong = await draftWith(t, { 'POST /api/auth/login': () => new Response('нет', { status: 401 }) });
  assert.equal(wrong.res.retryable, undefined);
  t.mock.restoreAll();
  const gateway = await draftWith(t, { 'POST /api/auth/login': () => new Response('x', { status: 502 }) });
  assert.equal(gateway.res.retryable, true);
});

test('an unreachable catalog makes the sync retryable and keeps the invoice pending', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const transport = new InMemoryIikoTransport();
  transport.getProducts = async () => { throw new TypeError('fetch failed'); };
  const { invoiceId } = repo.saveInvoice(tomatoes());
  const result = await new IikoInvoiceSync(transport, repo).sync(invoiceId);
  assert.equal(result.retryable, true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});

test('a retryable draft failure reaches the sync result', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const transport = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const { invoiceId } = repo.saveInvoice(tomatoes());
  const result = await new IikoInvoiceSync(transport, repo).sync(invoiceId);
  assert.equal(result.retryable, true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});
