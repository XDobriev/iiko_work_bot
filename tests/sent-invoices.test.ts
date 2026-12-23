import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { invoiceVersion } from '../src/workflow/invoice-version.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport, InMemoryIikoTransportOptions } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const tomatoes = { name: 'Томаты', qty: 2, price: 100, sum: 200, unit: 'кг', warehouse: 'kitchen' as const };
const gloves = { name: 'Перчатки латексные', qty: 1, price: 300, sum: 300, unit: 'уп', warehouse: 'household' as const };
const kitchen: InvoiceData = {
  date: '02.12.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: null, items: [tomatoes]
};
const mixed: InvoiceData = { ...kitchen, items: [tomatoes, gloves] };

async function sent(data: InvoiceData = kitchen, options: InMemoryIikoTransportOptions = {}) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }, { id: 'p2', name: 'Перчатки латексные', unit: 'уп' }],
    ...options
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  assert.equal((await workflow.confirmAndSync(invoiceId)).success, true);
  const current = () => repo.getInvoice(invoiceId)!;
  const version = () => invoiceVersion(current().invoice.raw_json);
  const update = async (next: InvoiceData, iikoVersion?: string) => workflow.updateSentInvoice(invoiceId, {
    version: version(), iikoVersion: iikoVersion ?? (await workflow.checkSentInvoice(invoiceId)).iikoVersion, data: next
  });
  return { repo, iiko, workflow, invoiceId, current, version, update };
}

test('a fresh send is remembered and matches iiko', async () => {
  const { repo, workflow, invoiceId } = await sent(mixed);
  assert.deepEqual(repo.getIikoDocuments(invoiceId).map(d => [d.warehouse, d.number]),
    [['household', 'DOC-0002'], ['kitchen', 'DOC-0001']]);
  const check = await workflow.checkSentInvoice(invoiceId);
  assert.equal(check.success, true);
  assert.equal(check.canEdit, true);
  assert.deepEqual(check.documents.map(d => [d.warehouse, d.status, d.differences]),
    [['kitchen', 'draft', []], ['household', 'draft', []]]);
});

test('changes made in iikoWeb are listed', async () => {
  const { iiko, workflow, invoiceId } = await sent();
  const document = [...iiko.documents.values()][0];
  document.lines[0] = { ...document.lines[0], qty: 3, sum: 300 };
  document.lines.push({ productId: 'p2', name: 'Перчатки латексные', qty: 1, price: 300, sum: 300 });
  const check = await workflow.checkSentInvoice(invoiceId);
  assert.equal(check.documents[0].differences.length, 2);
  assert.match(check.documents[0].differences.join('\n'), /Томаты.*в iiko 3.*в боте 2/);
  assert.match(check.documents[0].differences.join('\n'), /Лишняя строка в iiko.*Перчатки/);
});

test('an edit rewrites the same documents and then the bot data', async () => {
  const { iiko, update, current, workflow, invoiceId } = await sent(mixed);
  const result = await update({ ...mixed, items: [{ ...tomatoes, qty: 5, sum: 500 }, gloves] });
  assert.equal(result.success, true, result.message);
  assert.equal(iiko.drafts.length, 2, 'no new documents');
  assert.equal([...iiko.documents.values()][0].lines[0].qty, 5);
  assert.equal(current().data.items[0].qty, 5);
  assert.equal(current().invoice.status, 'synced');
  assert.deepEqual((await workflow.checkSentInvoice(invoiceId)).documents.flatMap(d => d.differences), []);
});

test('a posted document can only be viewed', async () => {
  const { iiko, workflow, invoiceId, update, current } = await sent();
  [...iiko.documents.values()][0].status = 'PROCESSED';
  const check = await workflow.checkSentInvoice(invoiceId);
  assert.equal(check.canEdit, false);
  assert.equal(check.documents[0].status, 'posted');
  const result = await update({ ...kitchen, items: [{ ...tomatoes, qty: 9, sum: 900 }] });
  assert.equal(result.success, false);
  assert.match(result.message, /проведён/);
  assert.equal(current().data.items[0].qty, 2);
});

test('a change in iiko after the check is not overwritten silently', async () => {
  const { iiko, workflow, invoiceId, update, current } = await sent();
  const { iikoVersion } = await workflow.checkSentInvoice(invoiceId);
  [...iiko.documents.values()][0].lines[0].qty = 7;
  const result = await update({ ...kitchen, items: [{ ...tomatoes, qty: 9, sum: 900 }] }, iikoVersion);
  assert.equal(result.stale, true);
  assert.equal([...iiko.documents.values()][0].lines[0].qty, 7);
  assert.equal(current().data.items[0].qty, 2);
});

test('an edit cannot add or remove a document', async () => {
  const { iiko, update } = await sent();
  const added = await update(mixed);
  assert.equal(added.success, false);
  assert.match(added.message, /набор складов/);
  assert.equal([...iiko.documents.values()][0].lines.length, 1);
});

test('an edit without a real date is refused before anything is written', async () => {
  const { iiko, update, current } = await sent();
  for (const [date, message] of [['', /Укажите дату/], ['   ', /Укажите дату/], ['31.11.2026', /дату «31\.11\.2026»/]] as const) {
    const result = await update({ ...kitchen, date, items: [{ ...tomatoes, qty: 5, sum: 500 }] });
    assert.equal(result.success, false);
    assert.match(result.message, message);
  }
  const document = [...iiko.documents.values()][0];
  assert.deepEqual([document.date, document.lines[0].qty], ['2026-12-02', 2]);
  assert.deepEqual([current().data.date, current().data.items[0].qty], ['02.12.2026', 2]);
});

test('an unmatched line stops the edit before anything is written', async () => {
  const { iiko, update } = await sent();
  const result = await update({ ...kitchen, items: [tomatoes, { ...tomatoes, name: 'Неведомый овощ' }] });
  assert.equal(result.success, false);
  assert.equal([...iiko.documents.values()][0].lines.length, 1);
});

test('a failure on the second document says what was written and keeps the bot data; a repeat finishes', async () => {
  let broken = true;
  const { update, current, iiko } = await sent(mixed, {
    failUpdate: (_id, draft) => broken && draft.data.warehouse === 'household'
      ? { message: 'Нет связи с iiko', requiresReview: true } : undefined
  });
  const next = { ...mixed, items: [{ ...tomatoes, qty: 4, sum: 400 }, { ...gloves, qty: 2, sum: 600 }] };
  const failed = await update(next);
  assert.equal(failed.success, false);
  assert.match(failed.message, /DOC-0001 обновлён/);
  assert.match(failed.message, /DOC-0002/);
  assert.equal(current().data.items[0].qty, 2);

  broken = false;
  assert.equal((await update(next)).success, true);
  assert.equal(iiko.drafts.length, 2);
  assert.equal(current().data.items[0].qty, 4);
});

test('an old invoice without stored ids is found by its number', async () => {
  const { repo, workflow, invoiceId } = await sent();
  repo.forgetIikoDocuments(invoiceId);
  const check = await workflow.checkSentInvoice(invoiceId);
  assert.equal(check.documents[0].status, 'draft');
  assert.equal(repo.getIikoDocuments(invoiceId).length, 1);
});

test('a missing document is reported and cannot be edited', async () => {
  const { iiko, workflow, invoiceId, repo } = await sent();
  repo.forgetIikoDocuments(invoiceId);
  iiko.documents.clear();
  const check = await workflow.checkSentInvoice(invoiceId);
  assert.equal(check.documents[0].status, 'missing');
  assert.equal(check.canEdit, false);
});

test('only sent invoices are checked, and the sent list shows them', async () => {
  const { repo, workflow, invoiceId } = await sent();
  const other = repo.saveInvoice(kitchen, { userId: 123, chatId: 123 }).invoiceId;
  assert.equal((await workflow.checkSentInvoice(other)).success, false);
  assert.deepEqual(repo.getSentInvoices(123, 10, 0).map(i => [i.id, i.iiko_document_id]), [[invoiceId, 'DOC-0001']]);
  assert.deepEqual(repo.getSentInvoices(999, 10, 0), []);
});
