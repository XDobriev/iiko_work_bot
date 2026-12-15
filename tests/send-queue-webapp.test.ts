import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { invoiceVersion } from '../src/workflow/invoice-version.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { webAppFetch } from './helpers/webapp-request.js';

function initData(botToken: string): string {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 123 }) });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret)
    .update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  return params.toString();
}

test('confirm answers 202 for a queued invoice and saving an edit reports that it left the queue', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const data = { date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen' as const, total_written: 100,
    items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг' }] };
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken: 'q', requireAuth: true, allowedUserIds: [123] }));
  const headers = { Authorization: `tma ${initData('q')}`, 'Content-Type': 'application/json' };
  const version = invoiceVersion(repo.getInvoice(invoiceId)!.invoice.raw_json);

  const confirm = await request(`/api/invoice/${invoiceId}/confirm`,
    { method: 'POST', headers, body: JSON.stringify({ version, reviewedItems: [0] }) });
  assert.equal(confirm.status, 202);
  assert.equal((await confirm.json() as any).queued, true);

  const view = await (await request(`/api/invoice/${invoiceId}?includeReferences=0`, { headers })).json() as any;
  assert.equal(view.queued, true);

  const saved = await (await request(`/api/invoice/${invoiceId}`, { method: 'POST', headers,
    body: JSON.stringify({ version, data: { ...data, supplier: 'Ферма' }, mappings: [] }) })).json() as any;
  assert.equal(saved.unqueued, true);
  assert.equal(workflow.sendQueue.has(invoiceId), false);
});
