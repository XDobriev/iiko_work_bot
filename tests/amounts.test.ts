import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { webAppFetch } from './helpers/webapp-request.js';
import { hasAmountConflict, invoiceTotal, isRoundedReceiptSum, lineSum, roundMoney } from '../src/shared/amounts.js';

const item = (qty: number, price: number, sum: number) => ({ name: 'Товар', qty, price, sum, unit: 'кг' });

test('the line sum is the written sum, otherwise quantity times price, rounded to kopecks', () => {
  assert.equal(lineSum({ qty: 3, price: 10.004, sum: 0 }), 30.01);
  assert.equal(lineSum({ qty: 2, price: 90, sum: 181 }), 181);
  assert.equal(roundMoney(2.346), 2.35);
});

test('a sum rounded by the supplier to whole rubles is not an amount conflict, any other gap is', () => {
  assert.equal(isRoundedReceiptSum(item(3, 10.4, 31)), true);
  assert.equal(hasAmountConflict(item(3, 10.4, 31)), false);
  assert.equal(isRoundedReceiptSum(item(3, 10.4, 32)), false);
  assert.equal(hasAmountConflict(item(3, 10.4, 32)), true);
  assert.equal(hasAmountConflict(item(3, 10.4, 31.5)), true);
  assert.equal(hasAmountConflict(item(2, 90, 180)), false);
});

test('the invoice total adds line sums that are already rounded', () => {
  const items = [item(1, 0.335, 0), item(1, 0.335, 0)];
  assert.equal(invoiceTotal({ items }), roundMoney(lineSum(items[0]) + lineSum(items[1])));
});

test('the amount rules are plain browser code with no imports and give the same answers as the server', () => {
  const source = fs.readFileSync(path.resolve('src/shared/amounts.js'), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  const browser = vm.runInNewContext(
    `${source.replace(/^export /gm, '')}\n({ roundMoney, lineSum, isRoundedReceiptSum, hasAmountConflict, invoiceTotal })`
  ) as Record<string, (...args: unknown[]) => unknown>;
  const sample = item(3, 10.4, 31);
  assert.equal(browser.roundMoney(2.346), roundMoney(2.346));
  assert.equal(browser.lineSum(sample), lineSum(sample));
  assert.equal(browser.isRoundedReceiptSum(sample), isRoundedReceiptSum(sample));
  assert.equal(browser.hasAmountConflict(sample), hasAmountConflict(sample));
  assert.equal(browser.invoiceTotal({ items: [sample, item(2, 90, 180)] }), invoiceTotal({ items: [sample, item(2, 90, 180)] }));
});

test('the Mini App loads the shared amount rules instead of keeping its own copy', async () => {
  const html = fs.readFileSync(path.resolve('src/webapp/index.html'), 'utf8');
  assert.match(html, /import\('\.\/amounts\.js'\)/);
  for (const name of ['roundMoney', 'lineSum', 'isRoundedReceiptSum', 'hasAmountConflict', 'invoiceTotal']) {
    assert.doesNotMatch(html, new RegExp(`function ${name}\\(`), `${name} must come from amounts.js`);
  }
  assert.doesNotMatch(html, /Intl\.NumberFormat\('en'/);

  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(getDatabase(':memory:')) });
  const response = await webAppFetch(createWebAppRequestHandler(workflow))('/amounts.js');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /javascript/);
  assert.equal(await response.text(), fs.readFileSync(path.resolve('src/shared/amounts.js'), 'utf8'));
});
