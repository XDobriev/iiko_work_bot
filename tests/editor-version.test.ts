import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { webAppFetch } from './helpers/webapp-request.js';
import { InvoiceData } from '../src/types/index.js';

const invoice: InvoiceData = {
  date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
  items: [{ name: 'Морковь', qty: 1, price: 30, sum: 30, unit: 'кг', warehouse: 'kitchen' }]
};

function setup() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ products: [] }) });
  const { invoiceId } = repo.saveInvoice(invoice);
  return { repo, workflow, invoiceId };
}

test('Mini App save with an outdated version is refused and keeps the newer chat edit', async () => {
  const { repo, workflow, invoiceId } = setup();
  const view = await workflow.editorView(invoiceId);
  assert.ok(view?.version, 'editor view carries a version');

  // Edit from chat while the editor is open
  const chat = repo.getInvoiceData(invoiceId)!;
  const mutation = workflow.saveFromEditor(invoiceId, { data: { ...chat, supplier: 'Из чата' } });
  assert.equal(mutation.success, true);

  const stale = workflow.saveFromEditor(invoiceId, { data: { ...view!.data, supplier: 'Из редактора' }, version: view!.version });
  assert.equal(stale.success, false);
  assert.equal((stale as { stale?: boolean }).stale, true);
  assert.equal(repo.getInvoiceData(invoiceId)!.supplier, 'Из чата');
});

test('Mini App save with the current version succeeds and returns the next version', async () => {
  const { workflow, invoiceId } = setup();
  const view = (await workflow.editorView(invoiceId))!;
  const saved = workflow.saveFromEditor(invoiceId, { data: { ...view.data, supplier: 'Новый' }, version: view.version });
  assert.equal(saved.success, true);
  assert.ok(saved.success && saved.version && saved.version !== view.version);

  const again = workflow.saveFromEditor(invoiceId, { data: { ...view.data, supplier: 'Ещё новее' }, version: saved.success ? saved.version : '' });
  assert.equal(again.success, true, 'the returned version allows the next save');
});

test('POST /api/invoice/:id answers 409 for an outdated version', async () => {
  const { workflow, invoiceId } = setup();
  const request = webAppFetch(createWebAppRequestHandler(workflow));
  const view = await (await request(`http://webapp.test/api/invoice/${invoiceId}`)).json() as { version: string; data: InvoiceData };

  const first = await request(`http://webapp.test/api/invoice/${invoiceId}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: Buffer.from(JSON.stringify({ data: { ...view.data, supplier: 'A' }, version: view.version }))
  });
  assert.equal(first.status, 200);
  const firstJson = await first.json() as { version: string };
  assert.ok(firstJson.version);

  const second = await request(`http://webapp.test/api/invoice/${invoiceId}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: Buffer.from(JSON.stringify({ data: { ...view.data, supplier: 'B' }, version: view.version }))
  });
  assert.equal(second.status, 409);
});

test('saving a deleted or unknown invoice is reported as not found, not as a chat edit', async () => {
  const { workflow } = setup();
  const res = workflow.saveFromEditor(99999, { data: invoice, version: 'abc' });
  assert.equal(res.success, false);
  assert.equal((res as { stale?: boolean }).stale, undefined);
  assert.match(res.message, /не найдена/);
});

test('POST /api/invoice/:id answers 404 for an unknown invoice', async () => {
  const { workflow } = setup();
  const request = webAppFetch(createWebAppRequestHandler(workflow));
  const res = await request('http://webapp.test/api/invoice/99999', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: Buffer.from(JSON.stringify({ data: invoice, version: 'abc' }))
  });
  assert.equal(res.status, 404);
});
