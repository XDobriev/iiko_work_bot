import { after, before, test as runTest } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { launchTestBrowser } from '../src/scripts/test-browser.mjs';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { createWebAppRequestHandler, type WebAppServerOptions } from '../src/webapp/server.js';
import { InvoiceData } from '../src/types/index.js';
import { webAppFetch } from './helpers/webapp-request.js';
import { InMemoryIikoTransport, type IikoDraft } from '../src/iiko/transport.js';
import type { CatalogProduct } from '../src/iiko/matcher.js';
import { invoiceDateInMoscow } from '../src/workflow/invoice-date.js';

const webAppOrigin = 'http://webapp.test';
const windows = process.platform === 'win32';
const test = windows ? runTest.skip : runTest;
let browser: Browser;

before(async () => {
  if (windows) {
    console.info('Playwright выполняется в Linux CI. Запуски браузера в Windows заблокированы.');
    return;
  }
  browser = await launchTestBrowser();
  console.info('[Playwright] browser started');
});

after(async () => {
  if (!browser) return;
  try {
    assert.equal(browser.contexts().length, 0, 'Unclosed browser context');
  } finally {
    await browser.close();
  }
});

test('Mini App flags a handwritten amount conflict and can calculate the price from it', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '09.06.2026', supplier: 'Ферма', warehouse: 'kitchen',
    total_written: 3200, items: [{ name: 'Мясо', qty: 5.3, unit: 'кг', price: 600, sum: 3200 }] },
    { userId: 123, chatId: 123 });
  const context = await browser.newContext();
  t.after(() => context.close());
  const botToken = 'playwright-amount';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  assert.match(await page.locator('#item-card-0').innerText(), /3\s?180/);
  await page.getByRole('button', { name: 'Цена по сумме' }).click();
  await page.evaluate(() => (window as any).saveInvoice());
  const item = repo.getInvoiceData(invoiceId)!.items[0];
  assert.equal(item.sum, 3200);
  assert.equal(Math.round(item.price * 100), 60377);
});

test('Mini App accepts a line total, keeps division precision and recalculates both ways', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '09.06.2026', supplier: 'Ферма', warehouse: 'kitchen',
    total_written: null, items: [{ name: 'Лук', qty: 1.25, unit: 'кг', price: 85, sum: 106 }] });
  const context = await browser.newContext({ viewport: { width: 360, height: 760 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const sum = page.locator('.sum-input');
  const price = page.locator('.price-input');
  const qty = page.locator('.stepper-input');
  assert.equal(await sum.inputValue(), '106');
  assert.match(await page.locator('.amount-conflict').innerText(), /округл/i);
  assert.equal(await page.locator('.amount-conflict button').count(), 0);
  await sum.fill('106,50');
  assert.equal(await price.inputValue(), '85.2');
  assert.match(await page.locator('#total-val').innerText(), /106,5/);
  await qty.fill('24');
  await sum.fill('1 240');
  await page.evaluate(() => (window as any).saveInvoice());
  const item = repo.getInvoiceData(invoiceId)!.items[0];
  assert.equal(item.sum, 1240);
  assert.equal(item.price, 1240 / 24);
  await page.reload();
  assert.equal(await sum.inputValue(), '1240');
  await price.fill('50');
  assert.equal(await sum.inputValue(), '1200');
  await sum.fill('12,345');
  await page.evaluate(() => (window as any).saveInvoice());
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].sum, 1240);
  await sum.fill('106');
  await qty.fill('0');
  await page.evaluate(() => (window as any).saveInvoice());
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].qty, 24);
  await qty.fill('1.25');
  assert.equal(await price.inputValue(), '84.8');
});

test('Mini App requests permission for a common glove product, keeps both sizes and previews the split', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [
    { id: 'glove', name: '|Т| Перчатки черные', unit: 'шт' }, { id: 'salt', name: 'Соль', unit: 'кг' }
  ] });
  Object.assign(iiko, { getSuppliers: async () => [{ name: 'Ферма' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const source: InvoiceData = { date: '01.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 980,
    items: [{ name: 'Перчатки M', qty: 2, price: 220, sum: 440, unit: 'уп' },
      { name: 'Перчатки L', qty: 2, price: 220, sum: 440, unit: 'уп' },
      { name: 'Соль', qty: 1, price: 100, sum: 100, unit: 'кг' }] };
  const { invoiceId } = repo.saveInvoice(source, { userId: 123, chatId: 123, recognitionSource: source });
  const context = await browser.newContext();
  t.after(() => context.close());
  const botToken = 'playwright-gloves';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#size-offer button').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('#item-card-0 .unit-select').inputValue(), 'уп');
  await page.locator('#size-offer button').click();
  assert.match(await page.locator('#send-iiko').innerText(), /2 черновика/i);
  await page.evaluate(() => (window as any).saveInvoice());
  const rows = repo.getInvoiceData(invoiceId)!.items;
  assert.deepEqual(rows.slice(0, 2).map(i => [i.name, i.unit, i.iiko_product_id, i.all_glove_sizes]),
    [['Перчатки M', 'шт', 'glove', true], ['Перчатки L', 'шт', 'glove', true]]);
  assert.equal(repo.findProductMapping('Перчатки M'), null);
  assert.equal(iiko.drafts.length, 0);
});

test('Mini App distinguishes the iiko unit, container choice and manual supplier weight', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const products = [
    { id: 'kefir', name: '|Т| Кефир', unit: 'л', containers: [
      { id: 'box', name: 'ящ-6 шт', count: 5.4 }, { id: 'bottle', name: 'упаковка-900 гр', count: 0.9 }
    ] },
    { id: 'fillet', name: '|Т| Куриное филе', unit: 'кг', containers: [] }
  ];
  const iiko = new InMemoryIikoTransport({ products });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '01.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 5392,
    items: products.map((p, i) => ({ name: p.name, iiko_product_id: p.id, iiko_product_name: p.name,
      qty: i ? 1 : 2, price: i ? 5200 : 96, sum: i ? 5200 : 192, unit: 'шт' }))
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext();
  t.after(() => context.close());
  const botToken = 'playwright-unit-test';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const kefir = page.locator('#item-card-0');
  const packs = kefir.locator('.catalog-unit select');
  await packs.waitFor({ timeout: 5000 });
  assert.equal(await packs.locator('option').count(), 3);
  const info = kefir.locator('.container-info');
  assert.equal(await info.count(), 1);
  assert.match(await info.innerText(), /ящ-6 шт · 5,4 л.*упаковка-900 гр · 0,9 л/s);
  assert.equal(await kefir.locator('.unit-select').inputValue(), 'шт');
  await packs.selectOption('0');
  assert.equal(await info.count(), 0);
  assert.equal(await kefir.locator('.stepper-input').inputValue(), '10.8');
  await packs.selectOption('1');
  assert.equal(await kefir.locator('.stepper-input').inputValue(), '1.8');
  await packs.selectOption('');
  assert.equal(await info.count(), 1);
  assert.equal(await kefir.locator('.stepper-input').inputValue(), '2');
  await packs.selectOption('1');
  const chicken = page.locator('#item-card-1');
  assert.equal(await chicken.locator('.catalog-unit select').count(), 0);
  await chicken.getByLabel('Всего в кг').fill('10');
  await chicken.getByText('Пересчитать в кг').click();
  assert.equal(await chicken.locator('.price-input').inputValue(), '520');
  assert.equal(await chicken.locator('.unit-select').inputValue(), 'кг');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(() => (window as any).saveInvoice());
  const saved = repo.getInvoiceData(invoiceId)!.items;
  assert.deepEqual(saved.map(i => [i.qty, i.unit, i.sum, i.package_conversion?.containerId]),
    [[1.8, 'л', 192, 'bottle'], [10, 'кг', 5200, undefined]]);
  assert.equal(iiko.drafts.length, 0);
});

test('Playwright: displays the photo and edits while iiko loads, then lists new invoices without replacing a draft', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
  const workflow = new InvoiceWorkflow({
    repo,
    iiko: {
      async getProducts() {
        await catalogGate;
        return [{ id: 'real-onion', name: '|Т| Лук репчатый', unit: 'кг' }];
      },
      async getSuppliers() { return [{ name: 'ООО Ферма' }]; },
      async createDraft() { throw new Error('test must not submit to iiko'); }
    }
  });
  const source: InvoiceData = {
    date: '08.12.2026', supplier: 'Не указан', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук репчатый', qty: 1, price: 90, sum: 90, unit: 'кг' }]
  };
  const first = repo.saveInvoice(source).invoiceId;
  repo.updateLocalPhotoPath(first, path.resolve('assets', 'beyni_avatar_primary.jpg'));

  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow);
    await page.setViewportSize({ width: 1200, height: 850 });
    await page.goto(`${webAppOrigin}/?invoiceId=${first}`, { waitUntil: 'domcontentloaded' });
    const image = page.locator('#invoice-photo');
    await image.waitFor({ timeout: 5000 });
    const photo = await image.boundingBox();
    const form = await page.locator('#supplier-input').boundingBox();
    assert.ok(photo && form && photo.x < form.x, 'wide layout places the original beside the editor');
    await page.locator('#photo-zoom-in').click();
    assert.equal(await image.evaluate(node => node.style.width), '125%');
    await page.setViewportSize({ width: 390, height: 780 });
    const photoPanel = await page.locator('#photo-review').boundingBox();
    const mobileForm = await page.locator('#supplier-input').boundingBox();
    assert.ok(photoPanel && mobileForm && photoPanel.y < mobileForm.y, 'phone layout keeps the photo above the fields');

    await page.fill('#supplier-input', 'ООО Ферма');
    await page.fill('#supplier-number-input', '00Б-7/1');
    await page.fill('.price-input', '123');
    await page.fill('#written-total-input', '123');
    assert.match(await page.locator('#iiko-badge-0').innerText(), /Не сверено/);
    releaseCatalog();
    await page.locator('#iiko-badge-0.matched').waitFor({ timeout: 5000 });
    assert.match(await page.locator('#iiko-badge-0').innerText(), /\|Т\| Лук репчатый/);
    assert.equal(await page.locator('.item-name-input').inputValue(), 'Лук репчатый');
    assert.equal(await page.locator('#suppliers-list option').first().getAttribute('value'), 'ООО Ферма');
    assert.equal(await page.locator('.price-input').inputValue(), '123');

    const next = repo.saveInvoice({ ...source, supplier: 'Другая ферма' }).invoiceId;
    await page.locator('#invoice-picker').waitFor({ timeout: 8000 });
    assert.equal(await page.locator('#invoice-picker').inputValue(), String(first));
    assert.equal(await page.locator('#supplier-input').inputValue(), 'ООО Ферма');
    assert.equal(await page.locator('.price-input').inputValue(), '123');
    await page.evaluate(() => (window as any).saveInvoice());
    assert.equal(repo.getInvoiceData(first)?.supplier, 'ООО Ферма');
    assert.equal(repo.getInvoiceData(first)?.supplier_invoice_number, '00Б-7/1');
    assert.equal(repo.getInvoiceData(first)?.total_written, 123);
    assert.equal(repo.getInvoiceData(first)?.items[0].iiko_product_name, '|Т| Лук репчатый');
    await page.locator('#invoice-picker').selectOption(String(next));
    await page.waitForFunction(() => (document.getElementById('photo-review') as HTMLElement).hidden);
    assert.equal(await page.inputValue('#supplier-number-input'), '');
  } finally {
    releaseCatalog();
    await context.close();
  }
});

test('Mini App shows guesses for review and completes the lines after a supplier is chosen', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [
    { id: 'fillet', name: 'Куриное филе', unit: 'кг' }, { id: 'rice', name: 'Рис', unit: 'кг' }
  ] });
  Object.assign(iiko, { getSuppliers: async () => [{ name: 'Ферма' }, { name: 'ИП Оздоев (Пчелка)' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const paper: InvoiceData = { date: '01.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Филе упаковка', qty: 1, unit: 'шт', price: 5200, sum: 5200 }] };
  const approved: InvoiceData = { ...paper, items: [{ ...paper.items[0], qty: 10, unit: 'кг', price: 520,
    iiko_product_id: 'fillet', iiko_product_name: 'Куриное филе' }] };
  repo.updateInvoiceStatus(repo.saveInvoice(approved, { recognitionSource: paper }).invoiceId, 'synced', '101');
  const supplier = 'ИП Оздоев (Пчелка)';
  const source: InvoiceData = { ...paper, date: '05.12.2026', supplier, items: [paper.items[0],
    { name: 'Рис 20 кг', qty: 40, unit: 'кг', price: 19, sum: 760, iiko_product_id: 'rice', iiko_product_name: 'Рис',
      package_conversion: { supplier, productId: 'rice', sourceQty: 2, sourceUnit: 'шт', unitsPerPackage: 20, targetUnit: 'кг', guess: 'name' } }],
    supplier_guess: { name: supplier, recognized: 'ИП Озодов', source: 'similar' } };
  const { invoiceId } = repo.saveInvoice(source, { userId: 123, chatId: 123, recognitionSource: { ...paper, supplier: 'ИП Озодов' } });

  const context = await browser.newContext({ viewport: { width: 360, height: 760 } });
  t.after(() => context.close());
  const botToken = 'playwright-autofill';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const status = page.locator('#supplier-status');
  await status.getByRole('button', { name: 'Верно' }).waitFor({ timeout: 5000 });
  assert.match(await status.innerText(), /Подставлено, проверьте · на фото «ИП Озодов»/);
  await status.getByRole('button', { name: 'Верно' }).click();
  assert.match(await status.innerText(), /Есть в справочнике iiko/);

  const rice = page.locator('#item-card-1');
  assert.match(await rice.locator('.catalog-unit').innerText(), /Подставлено, проверьте · из названия/);
  assert.match(await page.locator('#review-links').innerText(), /№2 · фасовка/);
  await rice.getByRole('button', { name: 'Вернуть 2 шт' }).click();
  assert.equal(await rice.locator('.stepper-input').inputValue(), '2');
  assert.equal(await rice.locator('.unit-select').inputValue(), 'шт');

  await page.locator('#supplier-input').fill('Ферма');
  await page.locator('#supplier-autocomplete .autocomplete-item').first().click();
  const fillet = page.locator('#item-card-0');
  await fillet.getByRole('button', { name: 'Верно' }).waitFor({ timeout: 5000 });
  assert.equal(await fillet.locator('.stepper-input').inputValue(), '10');
  assert.equal(await fillet.locator('.sum-input').inputValue(), '5200');
  await fillet.getByRole('button', { name: 'Верно' }).click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(() => (window as any).saveInvoice());
  const saved = repo.getInvoiceData(invoiceId)!;
  assert.equal(saved.supplier, 'Ферма');
  assert.equal(saved.supplier_guess, undefined);
  assert.deepEqual([saved.items[0].iiko_product_id, saved.items[0].qty, saved.items[0].package_conversion?.manual,
    saved.items[0].package_conversion?.guess], ['fillet', 10, true, undefined]);
});

test('Mini App offers the packages the price could not tell apart', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'cream', name: 'Сметана', unit: 'кг' }] });
  Object.assign(iiko, { getSuppliers: async () => [{ name: 'Ферма' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({ date: '05.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Сметана', qty: 2, unit: 'ведро', price: 380, sum: 760, iiko_product_id: 'cream', iiko_product_name: 'Сметана',
      package_options: { supplier: 'Ферма', productId: 'cream', sourceUnit: 'ведро', targetUnit: 'кг', units: [2, 2.5] } }] }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 360, height: 760 } });
  t.after(() => context.close());
  const botToken = 'playwright-package-options';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const card = page.locator('#item-card-0');
  await card.getByRole('button', { name: '1 ведро = 2 кг' }).waitFor({ timeout: 5000 });
  await card.getByRole('button', { name: '1 ведро = 2,5 кг' }).click();
  assert.equal(await card.locator('.stepper-input').inputValue(), '5');
  assert.equal(await card.locator('.sum-input').inputValue(), '760');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(() => (window as any).saveInvoice());
  const [item] = repo.getInvoiceData(invoiceId)!.items;
  assert.deepEqual([item.qty, item.unit, item.package_conversion?.unitsPerPackage, item.package_conversion?.manual, item.package_options],
    [5, 'кг', 2.5, true, undefined]);
});

async function openLocalPage(context: BrowserContext, workflow: InvoiceWorkflow, options?: WebAppServerOptions) {
  const requestWebApp = webAppFetch(createWebAppRequestHandler(workflow, options));
  const page = await context.newPage();
  await page.route('**/*', async route => {
    const request = route.request();
    if (new URL(request.url()).origin !== webAppOrigin) return route.abort();
    const response = await requestWebApp(request.url(), {
      method: request.method(),
      headers: await request.allHeaders(),
      body: request.postDataBuffer()
    });
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer())
    });
  });
  return page;
}

async function signInAsTelegramUser(page: Page, botToken: string) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 123 }) });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = createHmac('sha256', secret).update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex');
  params.set('hash', hash);
  await page.addInitScript(initData => {
    Object.assign(window, { Telegram: { WebApp: { initData, ready() {}, expand() {} } } });
  }, params.toString());
}

test('Playwright: all visible lines must be reviewed again after an edit before creating a draft', async () => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }, { id: 'salt', name: 'Соль', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const source: InvoiceData = {
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    ocr_uncertain_fields: ['supplier', 'items'], blank_items: ['Укроп', 'Соль'],
    items: [
      { name: 'Лук', qty: 2, price: 90, sum: 180, unit: 'кг', ocr_uncertain_fields: ['qty', 'price'] },
      { name: 'Соль', qty: 1, price: 50, sum: 50, unit: 'кг' }
    ]
  };
  const { invoiceId } = repo.saveInvoice(source, { userId: 123, chatId: 123 });
  assert.match(workflow.getInvoiceCard(invoiceId)?.cardText || '', /Сверка с фото.*поставщик.*№1 — количество, цена/s);
  const botToken = 'playwright-confirm-token';

  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
    await signInAsTelegramUser(page, botToken);
    await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`, { waitUntil: 'domcontentloaded' });
    const send = page.locator('#send-iiko');
    const first = page.getByRole('checkbox', { name: 'Позиция 1 сверена' });
    const second = page.getByRole('checkbox', { name: 'Позиция 2 сверена' });
    await first.check();
    assert.equal(await page.locator('#ocr-invoice-note').innerText(),
      'Возможно, пропущена строка, сверьте список с фото\nБез количества, не добавлены: Укроп\nСверка с фото · поставщик');
    assert.equal(await page.locator('#item-card-0 .ocr-review-note').innerText(), 'Сверка с фото · количество, цена');
    assert.equal(await page.locator('#item-card-1 .ocr-review-note').count(), 0);
    assert.equal(await send.isDisabled(), true);
    const all = page.getByRole('button', { name: 'Всё сверено', exact: true });
    assert.equal(await all.count(), 1);
    await all.click();
    assert.equal(await first.isChecked(), true);
    assert.equal(await second.isChecked(), true);
    assert.equal(await all.isDisabled(), true);
    assert.equal(await page.locator('#review-status').textContent(), 'Сверено 2 из 2');
    assert.equal(iiko.drafts.length, 0);
    await second.uncheck();
    assert.equal(await send.isDisabled(), true);
    await all.click();
    assert.equal(await send.isEnabled(), true);

    await page.locator('.price-input').first().fill('95');
    assert.equal(await all.isDisabled(), true);
    assert.equal(await send.isDisabled(), true);
    assert.equal(await first.isChecked(), false);
    // The changed line tells why it cannot be ticked yet; the one still ticked has nothing to explain
    const labels = () => page.locator('.item-reviewed').evaluateAll(els => els.map(el => (el as HTMLElement).innerText.trim()));
    assert.deepEqual(await labels(), ['Сверено · сначала сохраните правки', 'Сверено']);
    await page.evaluate(() => (window as unknown as { saveInvoice: () => Promise<void> }).saveInvoice());
    assert.deepEqual(await labels(), ['Сверено', 'Сверено']);
    assert.equal(await send.isDisabled(), true);
    assert.equal(iiko.drafts.length, 0);
    assert.match(await page.locator('#item-card-0 .ocr-review-note').innerText(), /с фото/);
    await all.click();
    await send.click();
    await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Создана в iiko');
    assert.equal(iiko.drafts.length, 1);
    assert.equal(iiko.drafts[0].lines[0].sum, 190);
  } finally {
    await context.close();
    db.close();
  }
});

test('Playwright: corrects and sends only the unsent household part from a partially sent invoice', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'salt', name: 'Соль', unit: 'кг' }, { id: 'glove', name: 'Перчатки', unit: 'уп' }],
    failDraft: draft => draft.data.warehouse === 'household' && draft.lines[0].qty === 4 ? 'Сверьте количество перчаток' : undefined
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const data: InvoiceData = {
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 290,
    items: [
      { name: 'Соль', qty: 1, price: 90, sum: 90, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Перчатки', qty: 4, price: 50, sum: 200, unit: 'уп', warehouse: 'household' }
    ]
  };
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  assert.equal((await workflow.confirmAndSync(invoiceId)).partial, true);
  assert.equal(iiko.drafts.length, 1);

  const botToken = 'playwright-household-token';
  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
    await signInAsTelegramUser(page, botToken);
    await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`, { waitUntil: 'domcontentloaded' });
    const quantity = page.locator('.stepper-input');
    await quantity.waitFor();
    assert.equal(await page.locator('.item-name-input').inputValue(), 'Перчатки');
    assert.equal(await page.locator('#supplier-input').isDisabled(), true);
    assert.equal(await page.locator('#supplier-number-input').isDisabled(), true);
    assert.equal(await page.locator('#wh-kitchen').isDisabled(), true);
    assert.equal(await page.locator('.item-wh-badge').isDisabled(), true);
    assert.equal(await page.locator('#written-total-input').isHidden(), true);
    await quantity.fill('3');
    await page.evaluate(() => (window as unknown as { saveInvoice: () => Promise<void> }).saveInvoice());
    assert.equal(iiko.drafts.length, 1);
    assert.deepEqual(repo.getInvoiceData(invoiceId)?.items.map(item => item.qty), [1, 3]);
    await page.getByRole('button', { name: 'Всё сверено', exact: true }).click();
    assert.equal(await page.locator('#review-status').textContent(), 'Сверено 1 из 1');
    assert.equal(iiko.drafts.length, 1);
    await page.getByRole('button', { name: 'Создать черновик хозсклада' }).click();
    await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Создана в iiko');
    assert.equal(await page.locator('#review-all').isHidden(), true);
    assert.deepEqual(iiko.drafts.map(draft => [draft.data.warehouse, draft.lines[0].qty]), [['kitchen', 1], ['household', 3]]);
  } finally {
    await context.close();
  }
});

test('Playwright E2E: Telegram Mini App renders warehouse badges, edits items, and saves changes', async () => {
  // 1. Setup isolated database and workflow
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    demo: true,
    products: [
      { id: 'beef-1', name: 'Говядина шея', unit: 'кг' },
      { id: 'gloves-1', name: 'Перчатки нитриловые', unit: 'уп' }
    ]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });

  // 2. Pre-seed invoice with mixed warehouse items
  const initialInvoice: InvoiceData = {
    date: '15.11.2026',
    supplier: 'Фермерское Хозяйство',
    warehouse: 'kitchen',
    items: [
      { name: 'Говядина шея', qty: 10, price: 600, sum: 6000, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Перчатки нитриловые', qty: 2, price: 300, sum: 600, unit: 'кор', warehouse: 'household' }
    ],
    total_written: 6600
  };

  const { invoiceId } = repo.saveInvoice(initialInvoice);
  assert.ok(invoiceId > 0, 'Seed invoice created');

  const context = await browser.newContext();

  try {
    const page = await openLocalPage(context, workflow);
    // 5. Navigate to WebApp editor for the invoice
    const targetUrl = `${webAppOrigin}/?invoiceId=${invoiceId}`;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

    // Wait for the invoice title and items to appear
    await page.waitForSelector('#items-list .item-card');

    // 6. Verify initial rendering
    const supplierValue = await page.$eval('#supplier-input', (el: any) => el.value);
    assert.strictEqual(supplierValue, 'Фермерское Хозяйство');

    const cardsCount = await page.$$eval('.item-card', cards => cards.length);
    assert.strictEqual(cardsCount, 2, 'Must display exactly 2 item cards');
    assert.equal(await page.locator('#item-card-1 .unit-select').inputValue(), 'кор');

    // Check warehouse badges
    const badge0Text = await page.$eval('#item-wh-btn-0', (el: any) => el.innerText.trim());
    const badge1Text = await page.$eval('#item-wh-btn-1', (el: any) => el.innerText.trim());
    assert.match(badge0Text, /Кухня/);
    assert.match(badge1Text, /Хоз/);

    // Check warehouse breakdown displays mixed sums
    await page.waitForSelector('#warehouse-breakdown');
    const breakdownText = await page.$eval('#warehouse-breakdown', (el: any) => el.innerText);
    assert.match(breakdownText, /Кухня/);
    assert.match(breakdownText, /Хоз/);

    // 7. Perform user edits in UI
    // a) Change supplier
    await page.fill('#supplier-input', 'ООО АгроАльянс Юг');

    // b) Change item 1 price
    const priceInput0 = (await page.$$('.item-card .price-input'))[0];
    await priceInput0.fill('650.25');
    assert.equal(await page.locator('#item-sum-0').inputValue(), '6502.5');

    // c) Increment item 1 quantity via stepper '+'
    const stepperBtnPlus = (await page.$$('.item-card .stepper-btn'))[1]; // second button is '+' of card 0
    await stepperBtnPlus.click();

    // d) Toggle item 1 warehouse badge from Kitchen to Household
    await page.click('#item-wh-btn-0');
    const updatedBadge0 = await page.$eval('#item-wh-btn-0', (el: any) => el.innerText.trim());
    assert.match(updatedBadge0, /Хоз/, 'Item 1 warehouse badge must switch to Household');

    // e) Choosing a different warehouse for the invoice moves every line.
    await page.click('#wh-household');
    await page.click('#wh-kitchen');
    const warehouses = await page.locator('.item-wh-badge').allTextContents();
    assert.equal(warehouses.length, 2);
    assert.ok(warehouses.every(label => label.includes('Кухня')));
    await page.click('#wh-household');
    assert.equal(await page.locator('#item-sum-0').inputValue(), '7152.75');
    assert.match(await page.locator('#total-val').innerText(), /7\s752,75\s*₽/);

    // 8. Save invoice via save button
    await page.click('.btn-save-main');

    // Wait for toast notification
    await page.waitForSelector('#toast.show', { timeout: 4000 });
    const toastText = await page.$eval('#toast-text', (el: any) => el.innerText);
    assert.match(toastText, /Сохранено|обновлена/i);

    // 9. Verify in SQLite Database
    const updatedDomain = repo.getInvoice(invoiceId);
    assert.ok(updatedDomain, 'Updated invoice must exist in database');
    assert.strictEqual(updatedDomain.data.supplier, 'ООО АгроАльянс Юг');
    assert.strictEqual(updatedDomain.data.items[0].qty, 11, 'Quantity incremented by stepper');
    assert.strictEqual(updatedDomain.data.items[0].price, 650.25);
    assert.strictEqual(updatedDomain.data.items[0].sum, 7152.75);
    assert.strictEqual(updatedDomain.data.items[0].warehouse, 'household', 'Item 1 warehouse changed to household');
    assert.strictEqual(updatedDomain.data.warehouse, 'household');
    assert.strictEqual(updatedDomain.data.items[1].warehouse, 'household');
    assert.strictEqual(updatedDomain.data.items[1].unit, 'кор');
  } finally {
    await context.close();
  }
});

test('Playwright E2E: Telegram Mini App interactive nomenclature matching, chips selection, live search, and send blocking', async () => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);

  const mockCatalog = [
    { id: 'prod-beef-tenderloin', name: 'Говядина вырезка б/к охл', unit: 'кг' },
    { id: 'prod-suluguni', name: 'Сыр Сулугуни весовой', unit: 'кг' },
    { id: 'prod-gauda', name: 'Сыр Гауда 45% брусок', unit: 'кг' },
    { id: 'prod-tomatoes', name: 'Томаты свежие', unit: 'кг' },
    { id: 'prod-gloves', name: 'Перчатки нитриловые M синие', unit: 'уп' }
  ];

  const iiko = new InMemoryIikoTransport({ products: mockCatalog });

  const workflow = new InvoiceWorkflow({ repo, iiko });

  // Pre-seed invoice with 3 items:
  // Item 0: "Говядина вырезка" -> exact/high confidence match (🟢 matched)
  // Item 1: "Сыр" -> ambiguous match with suggestions (🟡 needs_selection with chips)
  // Item 2: "НеведомыйПорошокXYZ" -> unknown (🔴 not_found)
  const initialInvoice: InvoiceData = {
    date: '15.11.2026',
    supplier: 'ГлавСнаб Ресторан',
    warehouse: 'kitchen',
    items: [
      { name: 'Говядина вырезка', qty: 5, price: 900, sum: 4500, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Сыр', qty: 2, price: 500, sum: 1000, unit: 'кг', warehouse: 'kitchen' },
      { name: 'НеведомыйПорошокXYZ', qty: 1, price: 200, sum: 200, unit: 'уп', warehouse: 'household' }
    ],
    total_written: 5700
  };

  const { invoiceId } = repo.saveInvoice(initialInvoice);
  assert.ok(invoiceId > 0, 'Seed invoice created');

  // Verify Requirement 4: confirmAndSync MUST BE BLOCKED before items are matched
  const blockedSync = await workflow.confirmAndSync(invoiceId);
  assert.strictEqual(blockedSync.success, false, 'Sync must be blocked when unmatched items exist');
  assert.ok(blockedSync.unmatched && blockedSync.unmatched.length > 0, 'Must report unmatched items');
  assert.match(blockedSync.message || '', /заблокировано/i, 'Message must clearly state sending is blocked');

  // Verify Requirement 4 on ambiguous-only invoice: an invoice with ONLY ambiguous items (🟡 needs_selection) must ALSO be blocked
  const ambiguousOnlyInvoice: InvoiceData = {
    date: '15.11.2026',
    supplier: 'ГлавСнаб Ресторан',
    warehouse: 'kitchen',
    total_written: null,
    items: [
      { name: 'Сыр', qty: 2, price: 500, sum: 1000, unit: 'кг', warehouse: 'kitchen' }
    ]
  };
  const { invoiceId: ambInvoiceId } = repo.saveInvoice(ambiguousOnlyInvoice);
  const ambBlockedSync = await workflow.confirmAndSync(ambInvoiceId);
  assert.strictEqual(ambBlockedSync.success, false, 'Sync must be blocked for ambiguous items requiring selection');
  assert.ok(ambBlockedSync.unmatched?.includes('Сыр'), 'Ambiguous "Сыр" must be flagged as unmatched');

  const context = await browser.newContext();

  try {
    const page = await openLocalPage(context, workflow);
    const pageErrors: Error[] = [];
    page.on('pageerror', err => pageErrors.push(err));
    const targetUrl = `${webAppOrigin}/?invoiceId=${invoiceId}`;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

    await page.waitForSelector('#items-list .item-card');

    // 1. Verify item 0 has green matched status (🟢)
    const badge0 = await page.waitForSelector('#iiko-badge-0.matched');
    const badge0Class = await badge0.getAttribute('class');
    const badge0Text = await badge0.innerText();
    assert.match(badge0Class || '', /matched/);
    assert.match(badge0Text, /🟢/);

    // 2. Verify item 1 has yellow needs-selection status (🟡) and top-3 suggestions chips
    const badge1 = await page.waitForSelector('#iiko-badge-1');
    const badge1Class = await badge1.getAttribute('class');
    const badge1Text = await badge1.innerText();
    assert.match(badge1Class || '', /needs-selection/);
    assert.match(badge1Text, /🟡/);

    // Check suggestion chips are visible on card 1
    await page.waitForSelector('#item-card-1 .suggestion-chips-row');
    const chipButtons = await page.$$('#item-card-1 .chip-suggestion-btn');
    assert.ok(chipButtons.length >= 1, 'Item 1 must display quick suggestion chips');
    const chip1Text = await chipButtons[0].innerText();
    assert.match(chip1Text, /Сулугуни|Гауда/);

    // 3. Verify item 2 has red not-found status (🔴)
    const badge2 = await page.waitForSelector('#iiko-badge-2');
    const badge2Class = await badge2.getAttribute('class');
    const badge2Text = await badge2.innerText();
    assert.match(badge2Class || '', /not-found/);
    assert.match(badge2Text, /🔴/);

    // 4. Verify summary card displays warning about unmatched positions
    await page.waitForSelector('#unmatched-warning-container .unmatched-warning-box');
    const warnText = await page.$eval('#unmatched-warning-container', (el: any) => el.innerText);
    assert.match(warnText, /Несопоставленных позиций/);

    // 5. User interaction: Click suggestion chip on item 1 (Select "Сыр Сулугуни весовой")
    await chipButtons[0].click();

    // Verify item 1 status changes to 🟢 matched
    await page.waitForSelector('#iiko-badge-1.matched');
    const updatedBadge1Text = await page.$eval('#iiko-badge-1', (el: any) => el.innerText);
    assert.match(updatedBadge1Text, /🟢/);

    // Uncheck mapping checkbox on item 1 to verify user preference: DO NOT save mapping to product_mappings
    const toggleBtn1 = (await page.$$('#item-card-1 .btn-toggle-mapping'))[0];
    await toggleBtn1.click();
    await page.waitForSelector('#mapping-editor-1.open');
    const checkbox1 = await page.waitForSelector('#mapping-editor-1 .mapping-checkbox');
    await checkbox1.uncheck();

    // Test editing item name in item-name-input (ensure NO findBestIikoMatch ReferenceError!)
    const itemNameInput2 = await page.waitForSelector('#item-card-2 .item-name-input');
    await itemNameInput2.fill('Перчатки нитриловые');

    // 6. User interaction: Live search / dropdown selection on item 2 with letter-by-letter typing
    // Open mapping editor on item 2
    const toggleBtn2 = (await page.$$('#item-card-2 .btn-toggle-mapping'))[0];
    await toggleBtn2.click();

    // Mapping input becomes open
    await page.waitForSelector('#mapping-editor-2.open');
    const mappingInput2 = await page.waitForSelector('#mapping-editor-2 .mapping-input');
    await mappingInput2.click();

    // Clear and type letter-by-letter to verify focus and caret persistence
    await mappingInput2.fill('');
    await mappingInput2.type('Перчатки нитриловые M синие', { delay: 15 });

    // Verify input remained focused throughout typing
    const isFocused = await page.$eval('#mapping-editor-2 .mapping-input', el => document.activeElement === el);
    assert.strictEqual(isFocused, true, 'Mapping input must retain focus during letter-by-letter typing');

    // Verify item 2 status becomes 🟢 matched
    await page.waitForSelector('#iiko-badge-2.matched');
    const updatedBadge2Text = await page.$eval('#iiko-badge-2', (el: any) => el.innerText);
    assert.match(updatedBadge2Text, /🟢/);
    assert.match(updatedBadge2Text, /Перчатки нитриловые M/);

    await mappingInput2.fill('Товар вне каталога');
    assert.match(await page.locator('#iiko-badge-2').getAttribute('class') || '', /needs-selection/);
    await page.locator('#item-card-2 .chip-suggestion-btn').filter({ hasText: 'Перчатки нитриловые M синие' }).click();
    await page.locator('#item-card-0 .item-name-input').fill('Томаты свежие');
    assert.match(await page.locator('#iiko-badge-0').innerText(), /Томаты свежие/);

    // 7. Verify unmatched warning in summary card is now gone!
    const unmatchedWarnContent = await page.$eval('#unmatched-warning-container', (el: any) => el.innerHTML.trim());
    assert.strictEqual(unmatchedWarnContent, '', 'Unmatched warning must disappear when all items are mapped');

    // 8. Save invoice via save button
    await page.click('.btn-save-main');
    await page.waitForSelector('#toast.show', { timeout: 4000 });

    // 9. Verify in database:
    // Item 1 had checkbox UNCHECKED -> must NOT be in product_mappings
    const mappingCheese = repo.findProductMapping('Сыр');
    assert.strictEqual(mappingCheese, null, 'Unchecked mapping for "Сыр" must NOT be saved to product_mappings');

    // Item 2 had checkbox CHECKED -> MUST be in product_mappings with product ID
    const mappingGloves = repo.findProductMapping('Перчатки нитриловые');
    assert.ok(mappingGloves, 'Checked mapping for "Перчатки нитриловые" must be saved to product_mappings');
    assert.strictEqual(mappingGloves.iikoProductName, 'Перчатки нитриловые M синие');
    assert.strictEqual(mappingGloves.iikoProductId, 'prod-gloves');
    assert.equal(repo.getInvoiceData(invoiceId)?.items[0].iiko_product_id, 'prod-tomatoes');

    // 10. Requirement 4 Unblocked: Now confirmAndSync must succeed!
    const allowedSync = await workflow.confirmAndSync(invoiceId);
    assert.strictEqual(allowedSync.success, true, 'Sync must succeed once all items are mapped');

    // 11. Assert NO JavaScript runtime errors occurred in the browser
    assert.strictEqual(pageErrors.length, 0, `Browser encountered runtime errors: ${pageErrors.map(e => e.message).join('; ')}`);
  } finally {
    await context.close();
  }
});

test('Playwright: moving a mixed invoice to one warehouse warns that it goes as one document', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ demo: true, products: [] }) });
  const { invoiceId } = repo.saveInvoice({
    date: '15.11.2026', supplier: 'Смешанный', warehouse: 'kitchen', total_written: null,
    items: [
      { name: 'Говядина шея', qty: 1, price: 600, sum: 600, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Перчатки нитриловые', qty: 1, price: 300, sum: 300, unit: 'уп', warehouse: 'household' }
    ]
  });

  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow);
    await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#items-list .item-card');

    page.once('dialog', dialog => dialog.accept());
    await page.click('#wh-kitchen');
    await page.waitForSelector('#toast.show', { timeout: 4000 });
    const text = await page.$eval('#toast-text', (el: any) => el.innerText);
    assert.match(text, /1 позиц/);
    assert.match(text, /Кухня/);
    assert.match(text, /одним документом/);
  } finally {
    await context.close();
  }
});

test('Playwright: a double tap on save sends one request', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ demo: true, products: [] }) });
  const { invoiceId } = repo.saveInvoice({
    date: '15.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Говядина шея', qty: 1, price: 600, sum: 600, unit: 'кг', warehouse: 'kitchen' }]
  });

  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow);
    let posts = 0;
    page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/api/invoice/')) posts++; });
    await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#items-list .item-card');
    await page.fill('#supplier-input', 'Новая ферма');
    await page.evaluate(() => { (window as any).saveInvoice(); (window as any).saveInvoice(); });
    await page.waitForSelector('#toast.show', { timeout: 4000 });
    await page.waitForTimeout(300);
    assert.equal(posts, 1);
    assert.match(await page.$eval('#toast-text', (el: any) => el.innerText), /Сохранено/);

    // Without Telegram (plain browser) the page stays open: a later save must still go through
    await page.waitForSelector('#toast.show', { state: 'detached', timeout: 4000 }).catch(() => {});
    await page.fill('#supplier-input', 'Ещё одна ферма');
    await page.evaluate(() => (window as any).saveInvoice());
    await page.waitForTimeout(300);
    assert.equal(posts, 2);
    assert.equal(repo.getInvoiceData(invoiceId)!.supplier, 'Ещё одна ферма');
  } finally {
    await context.close();
  }
});

test('Playwright: a fractional step and immediate deletion are reflected in the saved invoice', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ demo: true }) });
  const { invoiceId } = repo.saveInvoice({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [
      { name: 'Лук', qty: 0.125, price: 80, sum: 10, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Перчатки', qty: 1, price: 90, sum: 90, unit: 'уп', warehouse: 'household' }
    ]
  });
  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow);
    await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#item-card-1');
    await page.locator('#item-card-0 .price-input').fill('8.12');
    assert.equal(await page.locator('#item-sum-0').inputValue(), '1.02');
    await page.locator('#item-card-0 .price-input').fill('80');
    await page.locator('#item-card-0 .stepper-btn').last().click();
    assert.equal(await page.locator('#item-card-0 .stepper-input').inputValue(), '1.125');
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('#item-card-1 .btn-del')!.click();
      return (window as any).saveInvoice();
    });
    assert.deepEqual(repo.getInvoiceData(invoiceId)?.items.map(item => [item.name, item.qty, item.sum]), [['Лук', 1.125, 90]]);

    const priceStaysFocused = await page.evaluate(async () => {
      document.querySelector<HTMLButtonElement>('.btn-add-item')!.click();
      const price = document.querySelector<HTMLInputElement>('#item-card-1 .price-input')!;
      price.focus();
      await new Promise(resolve => setTimeout(resolve, 80));
      return document.activeElement === price;
    });
    assert.equal(priceStaysFocused, true, 'Adding a row must not steal focus after the user picks a field');
    await page.locator('#item-card-1 .item-name-input').fill('Картофель');
    await page.locator('#item-card-1 .price-input').fill('30');
    await page.evaluate(() => (window as any).saveInvoice());
    assert.deepEqual(repo.getInvoiceData(invoiceId)?.items.map(item => [item.name, item.sum]), [['Лук', 90], ['Картофель', 30]]);
  } finally {
    await context.close();
  }
});

test('Playwright: switching invoices protects unsaved edits and cannot save during loading', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ demo: true }) });
  const invoice: InvoiceData = {
    date: '08.12.2026', supplier: 'Первая ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, warehouse: 'kitchen' }]
  };
  const first = repo.saveInvoice(invoice).invoiceId;
  const second = repo.saveInvoice({ ...invoice, supplier: 'Вторая ферма' }).invoiceId;
  const partial = repo.saveInvoice(invoice).invoiceId;
  const partialToken = repo.reserveForIiko(partial, repo.getInvoice(partial)?.invoice.raw_json);
  assert.ok(partialToken);
  assert.equal(repo.recordIikoKitchenDraft(partial, partialToken, '0004'), true);
  assert.equal(repo.allowIikoRetry(partial, partialToken), true);

  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow);
    await page.goto(`${webAppOrigin}/?invoiceId=${first}`, { waitUntil: 'domcontentloaded' });
    const picker = page.locator('#invoice-picker');
    await picker.waitFor({ timeout: 5000 });
    await page.fill('#supplier-input', 'Правка первой накладной');

    await picker.selectOption(String(second));
    assert.equal(await picker.inputValue(), String(first));
    assert.equal(await page.locator('#supplier-input').inputValue(), 'Правка первой накладной');

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let postCount = 0;
    page.on('request', request => { if (request.method() === 'POST') postCount++; });
    await page.route(`**/api/invoice/${second}?includeReferences=0`, async route => {
      if (route.request().method() === 'GET') {
        await gate;
        await route.fulfill({ status: 503, json: { message: 'Накладная временно недоступна' } });
      } else {
        await route.fallback();
      }
    });

    page.once('dialog', dialog => dialog.accept());
    await picker.selectOption(String(second));
    await page.evaluate(() => (window as any).saveInvoice());
    release();
    await page.locator('#toast.show').waitFor();
    assert.match(await page.locator('#toast-text').innerText(), /временно недоступна/);
    assert.equal(postCount, 0);
    assert.equal(await picker.inputValue(), String(first));
    assert.equal(new URL(page.url()).searchParams.get('invoiceId'), String(first));
    assert.equal(await page.locator('#supplier-input').inputValue(), 'Правка первой накладной');
    assert.equal(repo.getInvoiceData(second)?.supplier, 'Вторая ферма');

    await page.unroute(`**/api/invoice/${second}?includeReferences=0`);
    page.once('dialog', dialog => dialog.accept());
    await picker.selectOption(String(second));
    await page.waitForFunction(() => (document.getElementById('supplier-input') as HTMLInputElement).value === 'Вторая ферма');
    assert.equal(new URL(page.url()).searchParams.get('invoiceId'), String(second));
    await page.fill('#supplier-input', 'Правка второй накладной');
    await page.evaluate(() => (window as any).saveInvoice());
    assert.equal(repo.getInvoiceData(first)?.supplier, 'Первая ферма');
    assert.equal(repo.getInvoiceData(second)?.supplier, 'Правка второй накладной');

    assert.equal(workflow.rejectInvoice(first).success, true);
    await picker.selectOption(String(first));
    await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Отклонена');
    assert.equal(await page.locator('#supplier-input').inputValue(), 'Первая ферма');
    assert.equal(await page.locator('#supplier-input').isDisabled(), true);
    assert.equal(await page.locator('.btn-save-main').isDisabled(), true);
    await page.evaluate(() => (window as any).saveInvoice());
    assert.equal(postCount, 1);

    await picker.selectOption(String(partial));
    await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Частично отправлена');
    assert.match(await page.locator('#iiko-document-status').innerText(), /0004.*работу с хозскладом в карточке Telegram/i);
  } finally {
    await context.close();
  }
});

test('Playwright: Mini App clears legacy known-* ids, prefers GOODS over PREPARED, and ranks specific products first', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [
      { id: 'prep-cuc', name: '|ПФ| Огурец', type: 'PREPARED', unit: 'кг' },
      { id: 'goods-cuc', name: '|Т| Огурец ', type: 'GOODS', unit: 'кг' },
      { id: 'goods-tom', name: '|Т| Помидор', type: 'GOODS', unit: 'кг' },
      { id: 'cheese-brynza', name: '|Т| Сыр Брынза', type: 'GOODS', unit: 'кг' },
      { id: 'cheese-viola', name: '|Т| Сыр Виола', type: 'GOODS', unit: 'кг' },
      { id: 'goods-parm', name: '|Т| Пармезан', type: 'GOODS', unit: 'кг' }
    ]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '29.11.2026',
    supplier: 'ИП Оздоев (Пчелка)',
    warehouse: 'kitchen',
    total_written: 1000,
    items: [
      { name: 'помидоры', qty: 2, price: 200, sum: 400, unit: 'кг', warehouse: 'kitchen', iiko_product_name: 'помидоры', iiko_product_id: 'known-24' },
      { name: 'огурцы', qty: 2, price: 150, sum: 300, unit: 'кг', warehouse: 'kitchen' },
      { name: 'сыр пармезан', qty: 1, price: 300, sum: 300, unit: 'кг', warehouse: 'kitchen' }
    ]
  });

  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow);
    await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#iiko-badge-0.matched');

    // Legacy known-24 self-mapping must auto-match to |Т| Помидор, not trigger false unmatched count
    assert.match(await page.locator('#iiko-badge-0').innerText(), /\|Т\| Помидор/);

    // сыр пармезан must put |Т| Пармезан first in suggestion chips
    await page.waitForSelector('#item-card-2 .chip-suggestion-btn');
    const parmChips = await page.locator('#item-card-2 .chip-suggestion-btn').allInnerTexts();
    assert.match(parmChips[0] || '', /\|Т\| Пармезан/);

    // Select |Т| Огурец and |Т| Пармезан via suggestion chips
    await page.locator('#item-card-1 .chip-suggestion-btn', { hasText: '|Т| Огурец' }).click();
    await page.locator('#item-card-2 .chip-suggestion-btn', { hasText: '|Т| Пармезан' }).click();
    await page.waitForSelector('#iiko-badge-1.matched');
    await page.waitForSelector('#iiko-badge-2.matched');

    // Summary unmatched warning must disappear once all 3 items are matched
    assert.equal(await page.locator('#unmatched-warning-container .unmatched-warning-box').count(), 0);

    await page.evaluate(() => (window as any).saveInvoice());
    await page.waitForFunction(() => document.getElementById('toast')?.classList.contains('show'));

    const saved = repo.getInvoiceData(invoiceId);
    assert.equal(saved?.items[0].iiko_product_id, 'goods-tom');
    assert.equal(saved?.items[1].iiko_product_id, 'goods-cuc');
    assert.equal(saved?.items[2].iiko_product_id, 'goods-parm');
  } finally {
    await context.close();
  }
});

test('Playwright: a queued invoice says so and offers to send now', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({ date: '09.06.2026', supplier: 'Ферма', warehouse: 'kitchen',
    total_written: 100, items: [{ name: 'Томаты', qty: 1, unit: 'кг', price: 100, sum: 100 }] },
    { userId: 123, chatId: 123 });
  const context = await browser.newContext();
  t.after(() => context.close());
  const botToken = 'playwright-queue';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  await page.locator('#review-all').click();
  await page.locator('#send-iiko').click();
  await page.getByText('В очереди на отправку', { exact: true }).waitFor();
  assert.equal(await page.locator('#send-iiko').textContent(), 'Отправить сейчас');

  await page.locator('#supplier-input').fill('Другая ферма');
  await page.evaluate('saveInvoice()');
  await page.getByText('Черновик', { exact: true }).waitFor();
  assert.equal(await page.locator('#send-iiko').textContent(), 'Создать черновик в iiko');
  assert.equal(workflow.sendQueue.has(invoiceId), false);
});

async function openSentInvoice(t: import('node:test').TestContext, botToken: string) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }, { id: 'p2', name: 'Лук', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({ date: '02.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Томаты', qty: 2, unit: 'кг', price: 100, sum: 200 }, { name: 'Лук', qty: 1, unit: 'кг', price: 50, sum: 50 }] },
    { userId: 123, chatId: 123 });
  await workflow.confirmAndSync(invoiceId);
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  return { repo, iiko, page, invoiceId, url: `${webAppOrigin}/?invoiceId=${invoiceId}` };
}

test('Playwright: a sent invoice is compared with iiko and its draft is rewritten from the editor', async t => {
  const { repo, iiko, page, invoiceId, url } = await openSentInvoice(t, 'playwright-sent');
  const document = [...iiko.documents.values()][0];
  document.lines[0] = { ...document.lines[0], qty: 5, sum: 500 };
  const questions: string[] = [];
  page.on('dialog', dialog => { questions.push(dialog.message()); void dialog.accept(); });

  await page.goto(url);
  await page.locator('#iiko-differences li').first().waitFor();
  assert.match(await page.locator('#iiko-differences').innerText(), /Томаты.*в iiko 5/);
  assert.equal(await page.locator('#item-card-0 .stepper-input').isDisabled(), true);

  await page.getByRole('button', { name: 'Изменить накладную' }).click();
  assert.equal(await page.locator('#fallback-bottom-bar').isVisible(), false);
  await page.locator('#item-card-0 .stepper-input').fill('3');
  await page.locator('#item-card-1 .btn-del').click();
  assert.equal(repo.getInvoiceData(invoiceId)!.items.length, 2);
  await page.getByRole('button', { name: 'Обновить черновик в iiko' }).click();
  await page.locator('#iiko-state', { hasText: 'совпадает' }).waitFor();

  assert.match(questions[0], /Заменить черновик.*1 поз.*300/s);
  assert.match(questions[0], /отличается/);
  assert.equal(iiko.documents.size, 1);
  assert.deepEqual([...iiko.documents.values()][0].lines.map(line => line.qty), [3]);
  assert.deepEqual(repo.getInvoiceData(invoiceId)!.items.map(item => item.qty), [3]);
  assert.equal(await page.locator('#items-list .item-card').count(), 1);
  assert.equal(await page.locator('#item-card-0 .stepper-input').isDisabled(), true);
  assert.equal(await page.locator('#iiko-apply-panel').isVisible(), false);
});

test('Playwright: cancelling an edit restores the invoice and a posted document is view only', async t => {
  const { repo, iiko, page, invoiceId, url } = await openSentInvoice(t, 'playwright-posted');
  await page.goto(url);
  await page.getByRole('button', { name: 'Изменить накладную' }).click();
  assert.equal(await page.locator('#status-badge').textContent(), 'Правка');
  assert.equal(await page.locator('#iiko-edit-hint').isVisible(), true);
  await page.getByRole('button', { name: 'Отменить правку' }).click();
  // «совпадает» is still on the screen from before the edit, so wait for the status itself
  await page.locator('#status-badge', { hasText: 'Создана в iiko' }).waitFor({ timeout: 5000 });
  await page.locator('#iiko-state', { hasText: 'совпадает' }).waitFor();
  assert.equal(await page.locator('#iiko-edit-hint').isVisible(), false);
  await page.getByRole('button', { name: 'Изменить накладную' }).click();
  await page.locator('#item-card-0 .stepper-input').fill('9');
  page.once('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: 'Отмена' }).click();
  await page.locator('#iiko-state', { hasText: 'совпадает' }).waitFor();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#item-card-0 .stepper-input')?.value === '2');
  assert.equal(await page.locator('#item-card-0 .stepper-input').inputValue(), '2');
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].qty, 2);

  [...iiko.documents.values()][0].status = 'PROCESSED';
  await page.getByRole('button', { name: 'Проверить в iiko' }).click();
  await page.locator('#iiko-state', { hasText: 'проведён' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Изменить накладную' }).isVisible(), false);
});

test('Playwright: Mini App on a phone has readable text, 44px review targets, no sideways scroll, and saves screenshots', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ demo: true, products: [
    { id: 'beef-1', name: 'Говядина шея', unit: 'кг' }, { id: 'gloves-1', name: 'Перчатки нитриловые', unit: 'уп' }
  ] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({ date: '15.11.2026', supplier: 'Фермерское Хозяйство', warehouse: 'kitchen',
    total_written: 6600, items: [
      { name: 'Говядина шея', qty: 10, price: 600, sum: 6000, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Перчатки нитриловые', qty: 2, price: 300, sum: 600, unit: 'кор', warehouse: 'household' },
      { name: 'Сельдерей???', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }] },
    { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  t.after(() => context.close());
  const botToken = 'playwright-phone';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#items-list .item-card').first().waitFor();

  const dir = process.env.UX_SCREENSHOT_DIR ?? path.join('test-results', 'ux');
  await page.screenshot({ path: path.join(dir, 'mini-app-top.png') });
  await page.screenshot({ path: path.join(dir, 'mini-app-full.png'), fullPage: true });

  const measured = await page.evaluate(`(() => {
    const sizes = selector => [...document.querySelectorAll(selector)].map(el => parseFloat(getComputedStyle(el).fontSize));
    const clipped = [...document.querySelectorAll('.iiko-match-badge')].filter(el => el.scrollWidth > el.clientWidth + 1).length;
    return {
      fonts: Object.fromEntries(['.brand-title', '.badge-status', '.form-label', '.item-num', '.item-wh-badge']
        .map(selector => [selector, sizes(selector)])),
      reviewed: [...document.querySelectorAll('.item-reviewed')].map(el => el.getBoundingClientRect().height),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      clipped,
      boxes: ['.unmatched-warning-box', '.written-warning'].map(selector => {
        const el = document.querySelector(selector);
        return [selector, el ? getComputedStyle(el).display : 'missing'];
      })
    };
  })()`) as { fonts: Record<string, number[]>; reviewed: number[]; overflow: number; clipped: number; boxes: string[][] };
  for (const [selector, sizes] of Object.entries(measured.fonts)) {
    assert.ok(sizes.length > 0, `${selector} is on the page`);
    assert.ok(sizes.every(s => s >= 12), `${selector} is at least 12px, got ${sizes}`);
  }
  assert.ok(measured.reviewed.length >= 3, 'every line has a review checkbox');
  assert.ok(measured.reviewed.every(h => h >= 44), `review targets are at least 44px, got ${measured.reviewed}`);
  assert.ok(measured.overflow <= 0, `no sideways scroll, overflow ${measured.overflow}px`);
  assert.equal(measured.clipped, 0, 'the iiko match status is not cut off');
  for (const [selector, display] of measured.boxes) {
    assert.equal(display, 'block', `${selector} flows as one text block, not as flex columns`);
  }
});

test('Playwright: Mini App opens Personal Cabinet without invoiceId, rotates photo, and uses scrollable custom autocomplete', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    demo: true,
    suppliers: ['ООО Ферма', 'ИП Доставка'],
    products: [
      { id: 'svc-1', name: 'Транспортный расход', type: 'SERVICE' },
      { id: 'hoz-1', name: 'Хознужды', type: 'GOODS', unit: 'шт' }
    ]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const first = repo.saveInvoice({
    date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 500,
    items: [{ name: 'Губки', qty: 1, price: 500, sum: 500, unit: 'шт', warehouse: 'household' }]
  }, { photoFileId: 'photo-1' }).invoiceId;
  const second = repo.saveInvoice({
    date: '17.11.2026', supplier: 'ИП Доставка', warehouse: 'kitchen', total_written: 1200,
    items: [{ name: 'Доставка груза', qty: 1, price: 1200, sum: 1200, unit: 'шт', warehouse: 'kitchen' }]
  }).invoiceId;

  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
  });

  // Without invoiceId: opens Personal Cabinet listing both invoices
  await page.goto(`${webAppOrigin}/`);
  await page.locator('#cabinet-view:not([hidden])').waitFor({ timeout: 5000 });
  await page.locator(`.cabinet-card[data-invoice-id="${first}"]`).waitFor({ timeout: 5000 });
  await page.locator(`.cabinet-card[data-invoice-id="${second}"]`).waitFor({ timeout: 5000 });

  // Open first invoice from cabinet -> photo loads and can be rotated
  await page.locator(`.cabinet-card[data-invoice-id="${first}"]`).click();
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  await page.locator('#photo-rotate-right').click();
  const transform90 = await page.locator('#invoice-photo').evaluate(el => (el as HTMLElement).style.transform);
  assert.match(transform90, /rotate\(90deg\)/);

  // Custom autocomplete for mapping shows SERVICE item and selects Хознужды with comment hint
  await page.locator('.btn-toggle-mapping').first().click();
  const mapInput = page.locator('#mapping-editor-0 .mapping-input');
  await mapInput.click();
  await page.locator('#mapping-autocomplete-0:not([hidden])').waitFor({ timeout: 5000 });
  assert.match(await page.locator('#mapping-autocomplete-0').innerText(), /Транспортный расход/);
  await mapInput.fill('Хознужды');
  await page.locator('#mapping-autocomplete-0 .autocomplete-item').first().click();
  assert.match(await page.locator('#hoz-hint-0').innerText(), /Губки.*комментарий/);

  // Back to cabinet works (accepts unsaved-changes confirmation dialog after editing mapping)
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#btn-open-cabinet').click();
  await page.locator('#cabinet-view:not([hidden])').waitFor({ timeout: 5000 });
});

test('Playwright: a service is found by everyday wording and gets its iiko unit on a new line', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  // The real catalog lists goods and prepared items first, and its services are counted in pieces.
  const iiko = new InMemoryIikoTransport({
    suppliers: ['ООО Ферма'],
    products: [
      ...Array.from({ length: 45 }, (_, i): CatalogProduct => ({ id: `goods-${i}`, name: `|Т| Товар ${i}`, type: 'GOODS', unit: 'кг' })),
      { id: 'svc-repair', name: '|У| Ремонт', type: 'SERVICE', unit: 'шт' },
      { id: 'svc-transport', name: '|У| Транспортный расход', type: 'SERVICE', unit: 'шт' }
    ]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Товар 1', qty: 1, price: 500, sum: 500, unit: 'кг', warehouse: 'kitchen' }]
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0 .iiko-match-badge.matched').waitFor({ timeout: 5000 });

  await page.locator('.btn-add-item').click();
  await page.locator('#item-card-1 .item-name-input').fill('Газель');
  await page.locator('#item-card-1 .btn-toggle-mapping').click();
  const search = page.locator('#mapping-editor-1 .mapping-input');
  const list = page.locator('#mapping-autocomplete-1');
  await search.click();
  assert.match(await list.innerText(), /Транспортный расход/, 'services are visible before typing');
  for (const query of ['услуга', 'услуги', 'Транспортные расходы', 'транспортные услуги', 'транспорт']) {
    await search.fill(query);
    assert.match(await list.innerText(), /Транспортный расход/, query);
  }
  await search.fill('услуги');
  assert.doesNotMatch(await list.innerText(), /Товар/);
  await search.fill('вертолёт');
  assert.match(await list.innerText(), /Ничего не найдено/);

  await search.fill('Транспортные расходы');
  await list.locator('.autocomplete-item').first().click();
  assert.match(await page.locator('#iiko-badge-1').innerText(), /Транспортный расход/);
  assert.equal(await page.locator('#item-card-1 .unit-select').inputValue(), 'шт');
  await page.locator('#item-card-1 .price-input').fill('700');
  await page.evaluate(() => (window as any).saveInvoice());

  const saved = repo.getInvoiceData(invoiceId)!.items[1];
  assert.equal(saved.iiko_product_id, 'svc-transport');
  assert.deepEqual([saved.qty, saved.unit, saved.price, saved.sum], [1, 'шт', 700, 700]);
  const sent = await workflow.confirmAndSync(invoiceId);
  assert.equal(sent.success, true, sent.message);
});

test('Playwright: a merged invoice lets the user switch between the photos of its sheets', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (name: string) => repo.saveInvoice({
    date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name, qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { photoFileId: `photo-${name}` }).invoiceId;
  const [first, second] = [save('Лук'), save('Мясо')];
  assert.equal(workflow.mergeInvoices(first, second).success, true);

  const requested: string[] = [];
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async fileId => {
      requested.push(fileId);
      return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    }
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${first}`);
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('#photo-sheets button').count(), 2);
  assert.equal(await page.locator('#photo-reprocess').isHidden(), true, 'recognizing one sheet would drop the other');
  await page.locator('#photo-rotate-right').click();

  await page.getByRole('button', { name: 'Лист 2' }).click();
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  assert.deepEqual(requested, ['photo-Лук', 'photo-Мясо']);
  assert.equal(await page.getByRole('button', { name: 'Лист 2' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#invoice-photo').evaluate(el => (el as HTMLElement).style.transform), '', 'each sheet keeps its own rotation');

  await page.goto(`${webAppOrigin}/?invoiceId=${second}`);
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  assert.match(await page.locator('#status-badge').innerText(), new RegExp(`Объединена с #${first}`, 'i'));
  assert.equal(await page.locator('#photo-sheets').isHidden(), true);
});

test('Playwright: a possible duplicate asks before sending and a rejected invoice returns to work', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const save = () => repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen',
      iiko_product_id: 'onion', iiko_product_name: 'Лук' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const [first, second] = [save(), save()];
  repo.updateInvoiceStatus(first, 'synced', '0001');
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const botToken = 'playwright-duplicate-token';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  const questions: string[] = [];
  let accept = false;
  page.on('dialog', dialog => {
    questions.push(dialog.message());
    return accept ? dialog.accept() : dialog.dismiss();
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${second}`);
  await page.locator('#review-all:not([disabled])').click();
  const question = page.waitForEvent('dialog');
  await page.locator('#send-iiko:not([disabled])').click();
  await question;
  assert.match(questions.at(-1) ?? '', new RegExp(`дубль накладной #${first}`));
  assert.equal(repo.getInvoice(second)?.invoice.status, 'pending');
  assert.equal(iiko.drafts.length, 0);

  accept = true;
  await page.locator('#btn-reject-invoice').click();
  await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Отклонена');
  assert.equal(await page.locator('#editor-extra-actions').isHidden(), true);
  await page.locator('#btn-restore-invoice').click();
  await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Черновик');
  assert.equal(repo.getInvoice(second)?.invoice.status, 'pending');
  assert.equal(await page.locator('#restore-panel').isHidden(), true);

  await page.locator('#review-all:not([disabled])').click();
  await page.locator('#send-iiko:not([disabled])').click();
  await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Создана в iiko');
  assert.equal(iiko.drafts.length, 1);
});

test('Playwright: notifications are visible in the cabinet, where the editor is hidden', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko: new InMemoryIikoTransport() });
  workflow.saveProductMapping('Лук крупный', 'Лук репчатый', 'onion');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const botToken = 'playwright-cabinet-toast';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  page.on('dialog', dialog => dialog.accept());
  await page.goto(`${webAppOrigin}/`);
  await page.getByRole('button', { name: 'Сопоставления' }).click();
  await page.locator('[data-del-mapping]').click();
  await page.locator('#toast.show').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await page.locator('#toast').innerText(), /Сопоставление удалено/);
});

test('Playwright: the cabinet explains a failed load, offers a retry and keeps a loaded list', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  let failure: 500 | 401 | 'network' | null = 500;
  await page.route('**/api/invoices/recent*', route => {
    if (failure === null) return route.fallback();
    return failure === 'network' ? route.abort() : route.fulfill({ status: failure, body: '{}' });
  });
  await page.goto(`${webAppOrigin}/`);
  const alert = page.locator('#cabinet-list [role="alert"]');
  await alert.waitFor({ timeout: 5000 });
  assert.match(await alert.innerText(), /Не удалось загрузить накладные/);
  failure = 401;
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await alert.getByText('Нет доступа к накладным').waitFor({ timeout: 5000 });
  failure = null;
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await page.locator('.cabinet-card').waitFor({ timeout: 5000 });
  assert.equal(await alert.count(), 0);
  failure = 'network';
  await page.locator('#cabinet-refresh-btn').click();
  await page.locator('#toast.show').waitFor({ timeout: 5000 });
  assert.match(await page.locator('#toast').innerText(), /Не удалось обновить список/);
  assert.equal(await page.locator('.cabinet-card').count(), 1);
});

test('Playwright: the mappings tab explains a failed load and recovers on retry', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko: new InMemoryIikoTransport() });
  workflow.saveProductMapping('Лук крупный', 'Лук репчатый', 'onion');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  let failure: 500 | 401 | 'network' | null = 500;
  await page.route('**/api/mappings', route => {
    if (failure === null) return route.fallback();
    return failure === 'network' ? route.abort() : route.fulfill({ status: failure, body: '{}' });
  });
  await page.goto(`${webAppOrigin}/`);
  await page.getByRole('button', { name: 'Сопоставления' }).click();
  const alert = page.locator('#cabinet-list [role="alert"]');
  await alert.getByText('Попробуйте ещё раз').waitFor({ timeout: 5000 });
  failure = 'network';
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await alert.getByText('Проверьте соединение').waitFor({ timeout: 5000 });
  failure = 401;
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await alert.getByText('Нет доступа').waitFor({ timeout: 5000 });
  failure = null;
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await page.locator('.mapping-row-card').waitFor({ timeout: 5000 });
  assert.equal(await alert.count(), 0);
});

test('Playwright: a long item name is fully visible on a phone, stays single-line data and is locked when read-only', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100, items: [
    { name: 'Говядина охлаждённая бескостная высшего сорта мраморная, вакуумная упаковка', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const name = page.locator('.item-name-input');
  await name.waitFor({ timeout: 5000 });
  const cut = () => name.evaluate(el => el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth);
  assert.equal(await cut(), false);
  await name.fill('Говядина охлаждённая\nбескостная высшего сорта мраморная зернового откорма');
  assert.equal(await cut(), false);
  await name.press('Enter');
  await page.evaluate(() => (window as any).saveInvoice());
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].name, 'Говядина охлаждённая бескостная высшего сорта мраморная зернового откорма');
  assert.equal(workflow.rejectInvoice(invoiceId).success, true);
  await page.reload();
  await name.waitFor({ timeout: 5000 });
  assert.equal(await name.isDisabled(), true);
});

test('Playwright: item card controls are large enough for a finger on the narrowest phone', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1234.567, price: 1, sum: 1234.57, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor({ timeout: 5000 });
  for (const selector of ['.btn-del', '.btn-toggle-mapping', '.stepper-container', '.unit-select', '.price-input', '.sum-input']) {
    const box = await page.locator(`#item-card-0 ${selector}`).boundingBox();
    assert.ok(box && box.height >= 43.5, `${selector} is ${box?.height}px high`);
  }
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.price-input')!).colorScheme), 'dark');
  for (const width of await page.locator('#item-card-0 .stepper-btn').evaluateAll(els => els.map(el => el.getBoundingClientRect().width))) {
    assert.ok(width >= 43.5, `− or + is ${width}px wide`);
  }
  assert.equal(await page.locator('.stepper-input').evaluate(el => el.scrollWidth <= el.clientWidth), true, 'quantity is cut');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.locator('#item-wh-btn-0').evaluate(el => el.scrollIntoView({ block: 'center' }));
  const badge = (await page.locator('#item-wh-btn-0').boundingBox())!;
  await page.mouse.click(badge.x + badge.width / 2, badge.y - 8);
  assert.match(await page.locator('#item-wh-btn-0').innerText(), /Хоз/);
});

test('Playwright: cabinet and editor navigation is large enough for a finger', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = () => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }).invoiceId;
  save();
  const invoiceId = save();
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const assertTall = async (selector: string) => {
    for (const box of await page.locator(selector).evaluateAll(els => els.map(el => el.getBoundingClientRect().height))) {
      assert.ok(box >= 43.5, `${selector} is ${box}px high`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  };
  await page.goto(`${webAppOrigin}/`);
  await page.locator('.cabinet-card').first().waitFor({ timeout: 5000 });
  await assertTall('#cabinet-refresh-btn, .cabinet-tab');
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#btn-next-work').waitFor({ timeout: 5000 });
  await assertTall('#btn-next-work, #btn-open-cabinet, #invoice-picker');
});

test('Playwright: a read-only invoice does not offer editing actions that cannot work', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = () => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }).invoiceId;
  const pending = save();
  const rejected = save();
  assert.equal(workflow.rejectInvoice(rejected).success, true);
  const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const actions = ['.btn-save-main', '.btn-add-item', '#item-card-0 .btn-del', '#item-card-0 .stepper-btn >> nth=0', '#item-card-0 .btn-toggle-mapping'];
  const visible = async (id: number) => {
    await page.goto(`${webAppOrigin}/?invoiceId=${id}`);
    await page.locator('#item-card-0').waitFor({ timeout: 5000 });
    return Promise.all(actions.map(selector => page.locator(selector).isVisible()));
  };
  assert.deepEqual(await visible(rejected), [false, false, false, false, false]);
  assert.deepEqual(await visible(pending), [true, true, true, true, true]);
  // Rejecting in place switches the open editor to read-only as well
  await page.evaluate(() => (window as any).renderInvoiceStatus('rejected'));
  assert.equal(await page.locator('.btn-save-main').isVisible(), false);
});

test('Playwright: the disabled send button is readable and does not look like the enabled one', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext();
  t.after(() => context.close());
  const botToken = 'playwright-disabled-send';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#review-all:not([disabled])').waitFor({ timeout: 5000 });
  const send = page.locator('#send-iiko');
  const luminance = (color: string) => color.match(/[\d.]+/g)!.slice(0, 3).map(value => Number(value) / 255)
    .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const look = async () => {
    const style = await send.evaluate(el => {
      const { color, backgroundColor, backgroundImage, opacity } = getComputedStyle(el);
      return { color, backgroundColor, backgroundImage, opacity };
    });
    assert.equal(style.opacity, '1');
    const [light, dark] = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => b - a);
    return { contrast: (light + 0.05) / (dark + 0.05), gradient: style.backgroundImage !== 'none' };
  };
  assert.equal(await send.isDisabled(), true);
  const disabled = await look();
  assert.equal(disabled.gradient, false);
  assert.ok(disabled.contrast >= 4.5, `contrast is ${disabled.contrast}`);
  await page.locator('#review-all').click();
  assert.equal(await send.isEnabled(), true);
  assert.equal((await look()).gradient, true);
});

test('Playwright: zooming the photo keeps the line in the middle of the window', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }, { photoFileId: 'photo' });
  const context = await browser.newContext({ viewport: { width: 360, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  const zoom = (percent: number) => page.evaluate(value => (window as any).zoomPhoto(value), percent);
  const center = () => page.locator('#photo-viewport').evaluate(el => [
    (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth, (el.scrollTop + el.clientHeight / 2) / el.scrollHeight]);
  await zoom(200);
  assert.equal(await page.locator('#photo-viewport').evaluate(el => el.scrollLeft), 0, 'the left edge stays in view');
  await page.locator('#photo-viewport').evaluate(el => el.scrollTo(250, 60));
  const [x, y] = await center();
  await zoom(300);
  const [zoomedX, zoomedY] = await center();
  assert.ok(Math.abs(zoomedX - x) < 0.01 && Math.abs(zoomedY - y) < 0.01, `${[x, y]} moved to ${[zoomedX, zoomedY]}`);
});

test('Playwright: a failed photo load can be retried, a missing photo is explained', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }, { photoFileId: 'photo' });
  const context = await browser.newContext({ viewport: { width: 360, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  });
  let status: number | null = 500;
  await page.route('**/api/invoice/*/photo', route => status === null ? route.fallback() : route.fulfill({ status, body: '{}' }));
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const retry = page.locator('#photo-retry button');
  await retry.waitFor({ timeout: 5000 });
  assert.match(await page.locator('#photo-status').innerText(), /не удалось загрузить/);
  status = null;
  await retry.click();
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  assert.equal(await retry.isVisible(), false);
  assert.equal(await page.locator('#photo-status').isVisible(), false);
  status = 404;
  await page.reload();
  await page.locator('#photo-status').getByText('не сохранилось').waitFor({ timeout: 5000 });
  assert.equal(await retry.isVisible(), false);
});

test('Playwright: a hanging photo offers a retry, a slow one still appears by itself', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }, { photoFileId: 'photo' });
  const context = await browser.newContext({ viewport: { width: 360, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  });
  // 15 seconds of patience become 0.3 s
  await page.addInitScript('{ const wait = window.setTimeout; window.setTimeout = (f, ms, ...a) => wait(f, ms === 15000 ? 300 : ms, ...a); }');
  let calls = 0;
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/invoice/*/photo', async route => {
    if (++calls === 1) return; // hangs for good
    await held;
    return route.fallback();
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const retry = page.locator('#photo-retry button');
  await retry.waitFor({ timeout: 5000 });
  assert.match(await page.locator('#photo-status').innerText(), /дольше обычного/);
  await retry.click();
  assert.match(await page.locator('#photo-status').innerText(), /Загружаем фото/);
  assert.equal(await retry.isVisible(), false);
  await retry.waitFor({ timeout: 5000 });
  release();
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  assert.equal(calls, 2, 'a slow photo is not requested again');
  assert.equal(await retry.isVisible(), false);
  assert.equal(await page.locator('#photo-status').isVisible(), false);
});

test('Playwright: photo controls fit one row on the narrowest phone and suit a finger', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }, { photoFileId: 'photo' });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  const boxes = await page.locator('#photo-toolbar button').evaluateAll(els => els.map(el => {
    const { top, width, height } = el.getBoundingClientRect();
    return { id: el.id, top, width, height };
  }));
  assert.ok(boxes.every(box => box.height >= 43.5 && box.width >= 43.5), JSON.stringify(boxes));
  const view = boxes.filter(box => box.id !== 'photo-reprocess');
  assert.equal(view.length, 5);
  assert.ok(view.every(box => Math.abs(box.top - view[0].top) < 1), JSON.stringify(boxes));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test('Playwright: price and sum of a new line are empty and take the typed number as it is', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Подарок', qty: 1, price: 0, sum: 0, unit: 'шт' }] });
  const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  await page.locator('.btn-add-item').click();
  await page.locator('#item-card-1 .item-name-input').fill('Лук');
  const [price, sum] = ['.price-input', '.sum-input'].map(field => page.locator(`#item-card-1 ${field}`));
  assert.deepEqual([await price.inputValue(), await sum.inputValue()], ['', '']);
  // The caret in front of whatever the field already holds, as after a tap on its left part
  await sum.focus();
  await page.keyboard.press('Home');
  await page.keyboard.type('500');
  assert.deepEqual([await price.inputValue(), await sum.inputValue()], ['500', '500']);
  await price.fill('');
  assert.equal(await sum.inputValue(), '');
  await price.fill('70');
  assert.equal(await sum.inputValue(), '70');
  await page.evaluate(() => (window as any).saveInvoice());
  assert.deepEqual(repo.getInvoiceData(invoiceId)!.items.map(item => [item.name, item.price, item.sum]), [['Подарок', 0, 0], ['Лук', 70, 70]]);
  assert.equal(workflow.rejectInvoice(invoiceId).success, true);
  await page.reload();
  await page.locator('#item-card-1').waitFor();
  assert.equal(await page.locator('#item-card-0 .price-input').inputValue(), '0');
});

test('Playwright: rejecting warns about unsaved edits, an outdated session is explained in plain words', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const questions: string[] = [];
  page.on('dialog', dialog => { questions.push(dialog.message()); return dialog.dismiss(); });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  await page.locator('#btn-reject-invoice').click();
  await page.locator('#notes-input').fill('оплата наличными');
  await page.locator('#btn-reject-invoice').click();
  assert.deepEqual(questions, [`Отклонить накладную #${invoiceId}?`, `Отклонить накладную #${invoiceId}? Несохранённые правки пропадут.`]);
  assert.equal(await page.locator('#notes-input').inputValue(), 'оплата наличными');

  await page.route(`**/api/invoice/${invoiceId}`, route => route.fulfill({ status: 401,
    body: JSON.stringify({ success: false, message: 'Ошибка авторизации Telegram WebApp: initData has expired' }) }));
  await page.evaluate(() => (window as any).saveInvoice());
  assert.equal(await page.locator('#toast-text').innerText(), 'Сеанс Telegram устарел. Закройте окно и откройте его заново из чата с ботом.');
  assert.equal(await page.locator('#notes-input').inputValue(), 'оплата наличными');
});

test('Playwright: amounts accept a comma, and text that is not a number is not saved', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  const type = async (selector: string, text: string) => {
    await page.locator(selector).click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(text);
  };
  await type('.stepper-input', '12,5');
  await type('.price-input', '80,4');
  assert.equal(await page.locator('.sum-input').inputValue(), '1005');
  await type('#written-total-input', '1 005,00');
  await page.evaluate(() => (window as any).saveInvoice());
  const saved = () => {
    const { total_written, items: [item] } = repo.getInvoiceData(invoiceId)!;
    return [item.qty, item.price, item.sum, total_written];
  };
  assert.deepEqual(saved(), [12.5, 80.4, 1005, 1005]);
  await page.locator('.stepper-btn').nth(1).click();
  assert.equal(await page.locator('.stepper-input').inputValue(), '13.5');

  for (const [selector, message] of [['.price-input', 'Строка №1. Введите число, например 2,5'], ['#written-total-input', 'Итог на документе. Введите число, например 2,5']]) {
    await type(selector, '1.2.3');
    await page.evaluate(() => (window as any).saveInvoice());
    assert.equal(await page.locator('#toast-text').innerText(), message);
    assert.equal(await page.evaluate(field => document.activeElement === document.querySelector(field), selector), true);
    assert.deepEqual(saved(), [12.5, 80.4, 1005, 1005]);
    await type(selector, '80,4');
  }
});

test('Playwright: Enter on the phone keyboard puts it away in every field and keeps the value', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] }) });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', iiko_product_id: 'onion', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const enter = async (selector: string, value: string, kept = value) => {
    const field = page.locator(selector);
    await field.fill(value);
    await field.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true, `${selector} lets the keyboard go`);
    assert.equal(await field.inputValue(), kept);
    assert.ok(await field.getAttribute('enterkeyhint'), `${selector} names the key`);
  };
  await page.goto(`${webAppOrigin}/?view=cabinet`);
  await page.locator('.cabinet-card').waitFor();
  await enter('#cabinet-search', 'ферма');
  assert.equal(await page.locator('.cabinet-card').count(), 1);

  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  await enter('#supplier-input', 'Рыбный мир');
  await enter('#supplier-number-input', '77');
  await enter('#date-input', '5.12.26', '05.12.2026');
  await enter('#notes-input', 'наличные');
  await enter('.stepper-input', '2');
  await enter('.price-input', '60');
  await enter('.sum-input', '120');
  await enter('#written-total-input', '120');
  await page.locator('.btn-toggle-mapping').click();
  await enter('.mapping-input', 'лу');
  await page.locator('#mapping-autocomplete-0 .autocomplete-item').click();
  await page.evaluate(() => (window as any).saveInvoice());
  const saved = repo.getInvoiceData(invoiceId)!;
  assert.deepEqual([saved.supplier, saved.supplier_invoice_number, saved.date, saved.total_written, saved.items[0].qty, saved.items[0].sum],
    ['Рыбный мир', '77', '05.12.2026', 120, 2, 120]);
});

test('Playwright: in fullscreen nothing hides behind the buttons of Telegram', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (photoFileId?: string) => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 850,
    items: ['Лук', 'Соль', 'Мука', 'Рис', 'Чай'].map(name => ({ name, qty: 2, price: 50, sum: 170, unit: 'кг' })) }, { photoFileId }).invoiceId;
  const [plain, withPhoto] = [save(), save('photo')];
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  });
  // What telegram-web-app.js does when Telegram reports the insets, possibly after the page is ready
  const fullscreen = () => page.evaluate(() => {
    document.documentElement.style.setProperty('--tg-safe-area-inset-top', '40px');
    document.documentElement.style.setProperty('--tg-content-safe-area-inset-top', '46px');
  });
  const top = (selector: string) => page.locator(selector).first().evaluate(element => element.getBoundingClientRect().top);

  await page.goto(`${webAppOrigin}/?view=cabinet`);
  await page.locator('.cabinet-card').first().waitFor();
  assert.equal(await top('.cabinet-header'), 12, 'without Telegram insets nothing moves');
  await fullscreen();
  assert.equal(await top('.cabinet-header'), 98);
  await page.evaluate(() => (window as any).showToast('Сохранено в базу!'));
  await page.waitForFunction(() => document.querySelector('#toast')!.getBoundingClientRect().top >= 86);

  await page.goto(`${webAppOrigin}/?invoiceId=${plain}`);
  await page.locator('#item-card-4').waitFor();
  await fullscreen();
  await page.locator('#item-card-2').evaluate(card => card.scrollIntoView({ block: 'start', behavior: 'instant' }));
  assert.ok(await top('#item-card-2') >= 86);

  await page.goto(`${webAppOrigin}/?invoiceId=${withPhoto}`);
  await page.locator('#invoice-photo:not([hidden])').waitFor();
  await fullscreen();
  await page.locator('#item-card-2').evaluate(card => card.scrollIntoView({ block: 'start', behavior: 'instant' }));
  assert.equal(await top('#photo-review'), 86);
  assert.ok(await top('#item-card-2') >= await page.locator('#photo-review').evaluate(panel => panel.getBoundingClientRect().bottom));
});

test('Playwright: jumping to a problem line stops below the pinned photo', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 850,
    items: ['Лук', 'Соль', 'Мука', 'Рис', 'Чай'].map(name => ({ name, qty: 2, price: 50, sum: 170, unit: 'кг' })) }, { photoFileId: 'photo' });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#invoice-photo:not([hidden])').waitFor({ timeout: 5000 });
  const settled = () => page.waitForFunction(() => {
    const top = document.querySelector('#item-card-2')!.getBoundingClientRect().top;
    const photo = document.querySelector('#photo-review')!.getBoundingClientRect().bottom;
    return top >= photo && top < photo + 40;
  }, undefined, { timeout: 5000 });

  await page.locator('.readiness-chip', { hasText: '№3' }).click();
  await settled();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator('#review-links button', { hasText: '№3' }).click();
  await settled();

  await page.setViewportSize({ width: 1000, height: 780 });
  await page.waitForFunction(() => getComputedStyle(document.documentElement).scrollPaddingTop === '12px');
});

test('Playwright: buttons that lead to a problem are easy to hit and do not overlap', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = () => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 850,
    items: ['Лук', 'Соль', 'Мука', 'Рис', 'Чай'].map(name => ({ name, qty: 2, price: 50, sum: 170, unit: 'кг' })) }).invoiceId;
  save();
  const invoiceId = save();
  const context = await browser.newContext({ viewport: { width: 320, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('.readiness-chip').first().waitFor({ timeout: 5000 });
  for (const selector of ['.readiness-chip', '#review-links button', '#item-card-0 .amount-conflict button', '#duplicate-warning button']) {
    const misses = await page.locator(selector).evaluateAll(buttons => buttons.flatMap(button => {
      button.scrollIntoView({ block: 'center' });
      const { left, top, width, height } = button.getBoundingClientRect();
      const x = left + width / 2;
      const y = top + height / 2;
      return [-21, 0, 21].filter(dy => document.elementFromPoint(x, y + dy) !== button)
        .map(dy => `${button.textContent} ${dy}`);
    }));
    assert.ok(await page.locator(selector).count() > 0, selector);
    assert.deepEqual(misses, [], selector);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test('Playwright: look-alike iiko suggestions are far enough apart to pick the right one', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({
    products: ['M синие', 'S синие', 'L чёрные'].map((size, index) => ({ id: `glove-${index}`, name: `Перчатки нитриловые ${size}`, unit: 'шт' }))
  }) });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'household', total_written: 100,
    items: [{ name: 'Перчатки нитриловые', qty: 1, price: 100, sum: 100, unit: 'шт' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 700 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('.chip-suggestion-btn').first().waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.chip-suggestion-btn').count(), 3);
  const misses = await page.locator('.chip-suggestion-btn').evaluateAll(buttons => buttons.flatMap(button => {
    button.scrollIntoView({ block: 'center' });
    const { left, top, width, height } = button.getBoundingClientRect();
    return [-21, 0, 21].filter(dy => document.elementFromPoint(left + width / 2, top + height / 2 + dy) !== button)
      .map(dy => `${button.textContent!.trim()} ${dy}`);
  }));
  assert.deepEqual(misses, []);

  // A tap just under the visible edge still picks that very suggestion
  const chip = page.locator('.chip-suggestion-btn', { hasText: 'S синие' });
  const box = (await chip.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height + 2);
  await page.locator('#iiko-matcher-box-0', { hasText: 'Перчатки нитриловые S синие' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.chip-suggestion-btn').count(), 0);
});

test('Playwright: a stray tap on the warehouse switch keeps the split and the review marks', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const item = (name: string, warehouse: 'kitchen' | 'household') => ({ name, qty: 1, price: 100, sum: 100, unit: 'кг', warehouse });
  const save = (items: ReturnType<typeof item>[]) => repo.saveInvoice({
    date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 200, items }).invoiceId;
  const mixed = save([item('Лук', 'kitchen'), item('Губки', 'household')]);
  const kitchenOnly = save([item('Лук', 'kitchen'), item('Соль', 'kitchen')]);
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const questions: string[] = [];
  let answer = false;
  page.on('dialog', async dialog => {
    questions.push(dialog.message());
    await (answer ? dialog.accept() : dialog.dismiss());
  });
  const badges = async () => (await page.locator('.item-wh-badge').allInnerTexts()).map(text => text.trim());
  const dirty = () => page.evaluate('isDirty');
  const active = async () => (await page.locator('.wh-option.active').allTextContents()).map(text => text.trim().replace(/\s+/g, ' '));

  await page.goto(`${webAppOrigin}/?invoiceId=${mixed}`);
  await page.locator('#item-card-1').waitFor({ timeout: 5000 });
  assert.deepEqual(await active(), ['🍽 Склад Кухня 1 поз.', '🏠 Хоз склад 1 поз.'], 'the switch shows where the lines go');
  const split = await badges();
  await page.locator('#wh-kitchen').click();
  await page.waitForTimeout(100);
  assert.equal(questions.length, 1);
  assert.match(questions[0], /1 из 2 на складе «Хоз»/);
  assert.deepEqual(await badges(), split, 'a refused question changes nothing');
  assert.equal(await dirty(), false);

  answer = true;
  await page.locator('#wh-household').click();
  await page.locator('#item-wh-btn-0.household').waitFor({ timeout: 5000 });
  assert.equal(questions.length, 2);
  assert.equal(await dirty(), true);

  await page.goto('about:blank');
  questions.length = 0;
  await page.goto(`${webAppOrigin}/?invoiceId=${kitchenOnly}`);
  await page.locator('#item-card-1').waitFor({ timeout: 5000 });
  await page.locator('#wh-kitchen').click();
  assert.equal(await dirty(), false, 'the warehouse is already selected');
  await page.locator('#wh-household').click();
  await page.locator('#item-wh-btn-0.household').waitFor({ timeout: 5000 });
  assert.deepEqual(questions, [], 'one warehouse for all lines needs no question');
  assert.deepEqual(await active(), ['🏠 Хоз склад']);
  await page.locator('#item-wh-btn-0').click();
  await page.locator('#item-wh-btn-1').click();
  assert.deepEqual(await active(), ['🍽 Склад Кухня'], 'moving every line by hand moves the switch too');

  await page.evaluate('saveInvoice()');
  await page.waitForFunction('!isDirty && !isSaving');
  await page.locator('#wh-kitchen').click();
  assert.equal(await dirty(), false, 'the lines are already there, though the invoice was once set to the other warehouse');
  await page.locator('.btn-add-item').click();
  assert.match((await badges())[2], /Кухня/, 'a new line goes where the switch points');
  assert.deepEqual(await active(), ['🍽 Склад Кухня']);
});

test('Playwright: warehouse switch, add line and reject buttons suit a finger', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor({ timeout: 5000 });
  for (const selector of ['#wh-kitchen', '#wh-household', '.btn-add-item', '#btn-reject-invoice']) {
    const box = await page.locator(selector).boundingBox();
    assert.ok(box && box.height >= 43.5, `${selector} ${box?.height}`);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test('Playwright: merging a sheet shows its lines at once and the next save is accepted', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (name: string) => repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name, qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const [target, source] = [save('Лук'), save('Мясо')];
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const botToken = 'playwright-merge-token';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  page.on('dialog', dialog => dialog.accept());
  await page.goto(`${webAppOrigin}/?invoiceId=${target}`);
  await page.locator('#btn-merge-toggle').click();
  await page.locator('#merge-source-select').selectOption(String(source));
  await page.locator('#btn-merge-apply').click();
  await page.locator('#item-card-1').waitFor({ timeout: 5000 });
  assert.match(await page.locator('#total-val').innerText(), /^200/);

  await page.locator('#item-card-0 .price-input').fill('110');
  await page.locator('#inline-save-btn').click();
  await page.waitForFunction(() => document.getElementById('toast-text')?.textContent === 'Сохранено в базу!');
  assert.deepEqual(repo.getInvoiceData(target)?.items.map(item => item.price), [110, 100]);
});

const twoLines = (overrides: Partial<InvoiceData> = {}): InvoiceData => ({
  date: invoiceDateInMoscow().split('-').reverse().join('.'), supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
  items: [
    { name: 'Лук', qty: 5, price: 40, sum: 200, unit: 'кг', iiko_product_id: 'onion', iiko_product_name: 'Лук' },
    { name: 'Соль', qty: 1, price: 100, sum: 100, unit: 'кг', iiko_product_id: 'salt', iiko_product_name: 'Соль' }
  ], ...overrides
});

/** A signed in phone with a small catalog; every question of the page is answered with yes and kept. */
async function openScenario(t: import('node:test').TestContext, options: { products?: CatalogProduct[]; iiko?: object } = {}) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ suppliers: ['Ферма', 'ИП Ахмедов', 'Метро'],
    products: [{ id: 'onion', name: 'Лук', unit: 'кг' }, { id: 'salt', name: 'Соль', unit: 'кг' }, ...(options.products ?? [])], ...options.iiko });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const context = await browser.newContext({ viewport: { width: 390, height: 760 }, hasTouch: true });
  t.after(() => context.close());
  const botToken = 'playwright-scenarios';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  const questions: string[] = [];
  page.on('dialog', dialog => { questions.push(dialog.message()); return dialog.accept(); });
  const save = (overrides?: Partial<InvoiceData>) => repo.saveInvoice(twoLines(overrides), { userId: 123, chatId: 123 }).invoiceId;
  const open = async (id: number) => {
    await page.goto(`${webAppOrigin}/?invoiceId=${id}`);
    await page.locator('#supplier-status', { hasText: /справочнике|выберите/ }).waitFor();
  };
  const toast = (text: string | RegExp) => page.locator('#toast.show', { hasText: text }).waitFor({ timeout: 8000 });
  return { repo, iiko, workflow, page, save, open, toast, questions };
}

test('Playwright: names missing in a large catalog do not slow down typing', async t => {
  const words = ['Говядина', 'Свинина', 'Курица', 'Сыр', 'Молоко', 'Сливки', 'Рыба', 'Лосось', 'Креветки', 'Мука'];
  const kinds = ['охлаждённая', 'замороженная', 'фермерская', 'импортная', 'копчёная', 'маринованная', 'резаная', 'очищенная'];
  const products = Array.from({ length: 2000 }, (_, i) => ({ id: `p${i}`, name: `${words[i % 10]} ${kinds[Math.floor(i / 10) % 8]} арт ${i}`, unit: 'кг' }));
  const { page, save, open } = await openScenario(t, { products });
  await open(save({ items: Array.from({ length: 15 }, (_, i) => ({ name: `${words[i % 10]} ${kinds[i % 8]} отборная`, qty: 2, price: 10, sum: 20, unit: 'кг' })) }));
  const spent = await page.evaluate(() => {
    const price = document.querySelector<HTMLInputElement>('#item-card-0 .price-input')!;
    const start = performance.now();
    for (const value of ['1', '12', '125', '1250']) {
      price.value = value;
      price.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return performance.now() - start;
  });
  assert.ok(spent < 800, `four digits took ${Math.round(spent)} ms`);
  assert.equal(await page.locator('#item-sum-0').inputValue(), '2500');
});

test('Playwright: completing lines keeps the field being filled in', async t => {
  const { page, save, open, toast } = await openScenario(t, { products: [{ id: 'cream', name: 'Сливки 33%', unit: 'л' }, { id: 'cream2', name: 'Сливки 10%', unit: 'л' }] });
  const id = save({ items: [{ name: 'Сливки', qty: 3, price: 100, sum: 300, unit: 'шт' }, twoLines().items[0]] });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/prefill', async route => { await held; return route.fallback(); });
  await open(id);
  await page.locator('#item-card-0 .chip-suggestion-btn').first().click();
  const price = page.locator('#item-card-1 .price-input');
  await price.click();
  await page.evaluate(() => { (document.activeElement as any).kept = true; });
  const answered = page.waitForResponse('**/prefill');
  release();
  await answered;
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => (document.activeElement as any).kept), true, 'the same field stays focused');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('55');
  assert.equal(await price.inputValue(), '55');
  assert.equal(await page.locator('#item-sum-1').inputValue(), '275');
  await page.locator('#inline-save-btn').click();
  await toast('Сохранено');
});

test('Playwright: completing the line being filled in keeps typing where it was', async t => {
  const { page, save, open } = await openScenario(t, { products: [{ id: 'cream', name: 'Сливки 33%', unit: 'л' }, { id: 'cream2', name: 'Сливки 10%', unit: 'л' }] });
  const id = save({ items: [{ name: 'Сливки', qty: 3, price: 100, sum: 300, unit: 'шт' }] });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/prefill', async route => {
    await held;
    const { data } = route.request().postDataJSON();
    data.items[0].unit = 'л';
    return route.fulfill({ json: { success: true, data } });
  });
  await open(id);
  await page.locator('#item-card-0 .chip-suggestion-btn').first().click();
  const price = page.locator('#item-card-0 .price-input');
  await price.click();
  await page.evaluate(() => { (document.activeElement as any).old = true; });
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('12,');
  release();
  await page.waitForFunction(() => !(document.querySelector('#item-card-0 .price-input') as any).old);
  await page.keyboard.type('5');
  assert.equal(await price.inputValue(), '12,5');
  assert.equal(await page.locator('#item-sum-0').inputValue(), '37.5');
});

test('Playwright: an unknown or misread supplier opens a list to choose from', async t => {
  const { page, save, open } = await openScenario(t);
  const options = page.locator('#supplier-autocomplete .autocomplete-item');
  await open(save({ supplier: 'Не указан' }));
  await page.locator('#supplier-input').click();
  assert.deepEqual((await options.allInnerTexts()).map(text => text.trim()), ['Ферма', 'ИП Ахмедов', 'Метро']);
  await options.filter({ hasText: 'Метро' }).click();
  assert.equal(await page.locator('#supplier-input').inputValue(), 'Метро');

  await page.evaluate(() => (window as any).clearDirty());
  await open(save({ supplier: 'ИП Ахмэдов' }));
  await page.locator('#supplier-input').click();
  assert.equal((await options.first().innerText()).trim(), 'ИП Ахмедов');
  assert.match(await page.locator('#supplier-autocomplete').innerText(), /нет в справочнике/);
  assert.equal(await options.count(), 3);
});

test('Playwright: a price warning goes away when the price is corrected', async t => {
  const { workflow, page, save, open, toast } = await openScenario(t);
  await workflow.confirmAndSync(save());
  const wrong = twoLines();
  wrong.items[0] = { ...wrong.items[0], price: 400, sum: 2000 };
  await open(save(wrong));
  const warning = page.locator('#item-card-0 .price-history-note:visible');
  assert.match(await warning.innerText(), /900%/);
  await page.locator('#item-card-0 .price-input').fill('40');
  assert.equal(await warning.count(), 0, 'the old warning is about another price');
  await page.locator('#inline-save-btn').click();
  await toast('Сохранено');
  assert.equal(await warning.count(), 0);
});

test('Playwright: an invoice closed in the chat is shown closed in the open editor', async t => {
  const { workflow, page, save, open, toast } = await openScenario(t);
  const rejected = save();
  await open(rejected);
  workflow.rejectInvoice(rejected);
  await page.locator('#status-badge', { hasText: 'Отклонена' }).waitFor({ timeout: 9000 });
  await toast('в чате или в другом окне');
  assert.equal(await page.locator('#inline-save-btn').isVisible(), false);
});

test('Playwright: edits of an invoice sent from the chat are not dropped without a question', async t => {
  const { workflow, page, save, open, questions } = await openScenario(t);
  const id = save({ supplier: 'Метро' });
  await open(id);
  await page.locator('#item-card-0 .price-input').fill('45');
  assert.equal((await workflow.confirmAndSync(id)).success, true);
  await page.locator('#toast.show', { hasText: 'Правки на экране уже не сохранить' }).waitFor({ timeout: 9000 });
  assert.equal(await page.locator('#item-card-0 .price-input').inputValue(), '45');
  assert.deepEqual(questions, []);
  await page.evaluate(() => (window as any).saveInvoice());
  await page.locator('#status-badge', { hasText: 'Создана в iiko' }).waitFor();
  assert.match(questions[0], /правки не сохранены/);
  assert.equal(await page.locator('#item-card-0 .price-input').inputValue(), '40');
});

test('Playwright: an unconfirmed send is finished without leaving the Mini App', async t => {
  let lost = true;
  const iiko: InMemoryIikoTransport[] = [];
  const scenario = await openScenario(t, { iiko: { failDraft: (draft: IikoDraft) => {
    if (!lost) return undefined;
    iiko[0].documents.set('lost', { id: 'lost', number: '0961', status: 'DRAFT', editable: true, ...iiko[0].contentOf(draft) });
    return { message: 'Нет ответа', requiresReview: true };
  } } });
  const { workflow, page, save, open, questions } = scenario;
  iiko.push(scenario.iiko);
  const id = save();
  await workflow.confirmAndSync(id);
  await open(id);
  assert.match(await page.locator('#draft-check').innerText(), /не ответил/);
  await page.getByRole('button', { name: 'Найти черновик в iiko' }).click();
  const link = page.getByRole('button', { name: 'Это он, №0961' });
  await link.waitFor();
  assert.match(await page.locator('#draft-check').innerText(), /2 поз\. на 300 ₽/);
  await link.click();
  await page.locator('#status-badge', { hasText: 'Создана в iiko' }).waitFor();
  assert.equal(await page.locator('#draft-check').isVisible(), false);

  scenario.iiko.documents.clear();
  const other = save({ supplier: 'Метро' });
  await workflow.confirmAndSync(other);
  scenario.iiko.documents.clear();
  lost = false;
  await open(other);
  await page.getByRole('button', { name: 'Черновика нет' }).click();
  await page.locator('#status-badge', { hasText: 'Черновик' }).waitFor();
  assert.match(questions.at(-1)!, /дубль/);
  assert.equal(await page.locator('#item-card-0 .price-input').isEnabled(), true);
});

test('Playwright: merging warns about another supplier and date', async t => {
  const { page, save, open, questions, workflow } = await openScenario(t);
  const target = save();
  const source = save({ supplier: 'ИП Ахмедов', date: '01.12.2026' });
  const same = save();
  await open(target);
  await page.locator('#btn-merge-toggle').click();
  assert.equal(await page.locator('#merge-source-select').inputValue(), String(same), 'the same supplier comes first');
  await page.locator('#merge-source-select').selectOption(String(source));
  await page.locator('#btn-merge-apply').click();
  await page.locator('#item-card-3').waitFor();
  assert.match(questions[0], /ИП Ахмедов/);
  assert.match(questions[0], /01\.12\.2026/);
  assert.match(questions[0], /Отменить объединение нельзя/);
  assert.ok(questions[0].length <= 250);

  await page.locator('#btn-merge-toggle').click();
  await page.locator('#btn-merge-apply').click();
  await page.locator('#item-card-5').waitFor();
  assert.doesNotMatch(questions[1], /Внимание/);

  await open(source);
  await page.getByRole('button', { name: `Открыть #${target}` }).click();
  await page.locator('#invoice-id-display', { hasText: `#${target}` }).waitFor();
  assert.equal(workflow.getInvoiceCard(source)!.domain.invoice.status, 'rejected');
});

test('Playwright: the cabinet finds an invoice by item and supplier number', async t => {
  const { page, save } = await openScenario(t);
  const first = save({ supplier_invoice_number: 'УТ-7788' });
  save({ supplier: 'Метро', items: [{ name: 'Сельдерей', qty: 1, price: 10, sum: 10, unit: 'кг' }] });
  await page.goto(webAppOrigin);
  await page.locator('.cabinet-card').first().waitFor();
  const found = async (query: string) => {
    await page.locator('#cabinet-search').fill(query);
    return page.locator('.cabinet-card').evaluateAll(cards => cards.map(card => Number(card.getAttribute('data-invoice-id'))));
  };
  assert.deepEqual(await found('ут-7788'), [first]);
  assert.deepEqual(await found('ферма лук'), [first]);
  assert.match(await page.locator('.cabinet-card').innerText(), /Лук/);
  assert.equal((await found('сельдер')).length, 1);
});

test('Playwright: edits made in an expired window come back after it is opened again', async t => {
  const { repo, page, save, open, toast, questions } = await openScenario(t);
  const id = save();
  await open(id);
  let expired = true;
  await page.route(`**/api/invoice/${id}`, route => expired && route.request().method() === 'POST'
    ? route.fulfill({ status: 401, json: { success: false, expired: true, message: 'Окно открыто больше суток.' } }) : route.fallback());
  await page.locator('#item-card-0 .price-input').fill('45');
  await page.locator('#inline-save-btn').click();
  await toast('Правки сохранены на этом устройстве');
  expired = false;
  await page.waitForFunction('!isSaving');
  await page.evaluate(() => (window as any).clearDirty());
  let offline = true;
  await page.route(`**/api/invoice/${id}?*`, route => offline ? route.abort() : route.fallback());
  await page.evaluate(id => (window as any).loadInvoiceData(id), id);
  assert.equal(questions.length, 0, 'a failed load does not use up the kept edits');
  offline = false;
  await open(id);
  await page.locator('#inline-save-btn').waitFor();
  assert.match(questions.at(-1)!, /Вернуть/);
  assert.equal(await page.locator('#item-card-0 .price-input').inputValue(), '45');
  assert.equal(repo.getInvoiceData(id)!.items[0].price, 40, 'nothing is saved without the user');
  await page.locator('#inline-save-btn').click();
  await toast('Сохранено');
  assert.equal(repo.getInvoiceData(id)!.items[0].price, 45);
  const asked = questions.length;
  await open(id);
  assert.equal(questions.length, asked);
});

test('Playwright: a HEIC photo the browser cannot show is explained instead of offering a retry', async t => {
  const { workflow, page, save, open } = await openScenario(t);
  const id = save();
  t.mock.method(workflow, 'photoSheets' as any, () => [id]);
  await page.route('**/photo', route => route.fulfill({ status: 200, contentType: 'image/heic', body: Buffer.from('not a picture') }));
  await open(id);
  await page.locator('#photo-status', { hasText: 'HEIC' }).waitFor();
  assert.equal(await page.locator('#photo-retry').isVisible(), false);
});

test('Playwright: an open cabinet does not download the same list again', async t => {
  const { workflow, page, save } = await openScenario(t);
  const id = save();
  const answers: number[] = [];
  page.on('response', response => { if (response.url().includes('/api/invoices/recent')) answers.push(response.status()); });
  await page.goto(webAppOrigin);
  await page.locator('.cabinet-card').waitFor();
  await page.evaluate(() => (window as any).refreshRecentInvoices(true));
  assert.deepEqual(answers.slice(0, 2), [200, 304]);
  assert.equal(await page.locator('.cabinet-card').count(), 1);
  workflow.rejectInvoice(id);
  await page.evaluate(() => (window as any).refreshRecentInvoices(true));
  await page.locator('.cabinet-status', { hasText: 'Отклонена' }).waitFor();
});

test('Playwright: a mapping or rule being deleted ignores a second tap', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko: new InMemoryIikoTransport() });
  workflow.saveProductMapping('Лук крупный', 'Лук репчатый', 'onion');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const botToken = 'playwright-double-delete';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  const questions: string[] = [];
  page.on('dialog', dialog => { questions.push(dialog.message()); return dialog.accept(); });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let deletes = 0;
  await page.route('**/api/mappings', async route => {
    if (route.request().method() === 'DELETE') { deletes++; await held; }
    return route.fallback();
  });
  await page.goto(`${webAppOrigin}/`);
  await page.getByRole('button', { name: 'Сопоставления' }).click();
  await page.locator('[data-del-mapping]').click();
  await page.locator('[data-del-mapping][aria-busy]').waitFor({ timeout: 5000 });
  await page.evaluate(() => (window as any).deleteCabinetMapping('Лук крупный'));
  release();
  await page.waitForFunction(() => !document.querySelector('.mapping-row-card'));
  assert.equal(deletes, 1);
  assert.equal(questions.length, 1);
  assert.equal(await page.locator('#toast-text').innerText(), 'Сопоставление удалено');
});

test('Playwright: the mappings tab has its own title and is refreshed by the button', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko: new InMemoryIikoTransport() });
  workflow.saveProductMapping('Лук крупный', 'Лук репчатый', 'onion');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/`);
  await page.getByRole('button', { name: 'Сопоставления' }).click();
  const title = (text: string) => page.locator('#cabinet-title', { hasText: text }).waitFor({ timeout: 5000 });
  await title('Сопоставления (1)');
  workflow.saveProductMapping('Соль мелкая', 'Соль', 'salt'); // saved from the chat meanwhile
  await page.locator('#cabinet-refresh-btn').click();
  await title('Сопоставления (2)');
  assert.equal(await page.locator('.mapping-row-card').count(), 2);
  await page.route('**/api/mappings', route => route.abort());
  await page.locator('#cabinet-refresh-btn').click();
  await page.locator('#toast.show', { hasText: 'Не удалось загрузить сопоставления' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.mapping-row-card').count(), 2, 'the loaded list stays');
  await page.locator('.cabinet-tab[data-filter="all"]').click();
  await title('Накладные (0)');
});

test('Playwright: a tap on refresh is not lost behind a hanging request and says when it is done', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (supplier: string) => repo.saveInvoice({ date: '16.11.2026', supplier, warehouse: 'kitchen', total_written: null, items: [] });
  save('ООО Ферма');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  // 30 seconds of patience become one
  await page.addInitScript('{ const timeout = AbortSignal.timeout; AbortSignal.timeout = ms => timeout.call(AbortSignal, ms / 30); }');
  await page.goto(`${webAppOrigin}/`);
  await page.locator('.cabinet-card').waitFor({ timeout: 5000 });
  let hanging = 0;
  await page.route('**/api/invoices/recent*', route => hanging++ ? route.fallback() : undefined);
  const started = page.waitForRequest('**/api/invoices/recent*');
  await page.evaluate('void refreshRecentInvoices()');
  await started;
  save('Рыбный мир');
  const button = page.locator('#cabinet-refresh-btn');
  await button.click();
  assert.equal(await button.innerText(), 'Обновляем…');
  await page.locator('#cabinet-refresh-btn', { hasText: 'Обновлено' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.cabinet-card').count(), 2);
  await page.locator('#cabinet-refresh-btn', { hasText: '↻ Обновить' }).waitFor({ timeout: 5000 });
});

test('Playwright: an invoice hanging while it opens leaves a way out', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const id = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: null, items: [] }).invoiceId;
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  // 15 seconds of patience become half a second
  await page.addInitScript('{ const timeout = AbortSignal.timeout; AbortSignal.timeout = ms => timeout.call(AbortSignal, ms / 30); }');
  let hanging = true;
  await page.route(`**/api/invoice/${id}?*`, route => hanging ? undefined : route.fallback());
  await page.goto(`${webAppOrigin}/`);
  await page.locator('.cabinet-card').click();
  await page.locator('#load-error-text', { hasText: 'не загрузилась' }).waitFor({ timeout: 5000 });
  await page.locator('#load-error-cabinet').click();
  await page.locator('.cabinet-card').click();
  await page.locator('#load-retry').waitFor({ timeout: 5000 });
  hanging = false;
  await page.locator('#load-retry').click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#supplier-input')?.value === 'ООО Ферма');
  assert.equal(await page.locator('#load-error').isHidden(), true);
});

test('Playwright: a slow switch to another invoice says that it is opening', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (supplier: string) => repo.saveInvoice({ date: '16.11.2026', supplier, warehouse: 'kitchen', total_written: null, items: [] }).invoiceId;
  const [first, second] = [save('ООО Ферма'), save('Рыбный мир')];
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/invoice/${second}?*`, async route => { await held; return route.fallback(); });
  await page.goto(`${webAppOrigin}/?invoiceId=${first}`);
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#supplier-input')?.value === 'ООО Ферма');
  await page.locator('#btn-next-work').click();
  const note = page.locator('#opening-note.show');
  await note.waitFor({ timeout: 5000 });
  assert.match(await note.innerText(), new RegExp(`Накладная #${second} открывается`));
  release();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#supplier-input')?.value === 'Рыбный мир');
  assert.equal(await note.count(), 0);
  assert.equal(await page.locator('#editor-view.opening').count(), 0);
});

test('Playwright: changing the iiko product starts a new search with the first letter', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук репчатый', unit: 'кг' }, { id: 'salt', name: 'Соль', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const id = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук репчатый', iiko_product_id: 'onion', qty: 1, price: 100, sum: 100, unit: 'кг' }] }).invoiceId;
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${id}`);
  const change = page.locator('.btn-toggle-mapping:not([disabled])');
  const button = async () => [await change.innerText(), await change.getAttribute('aria-expanded')];
  assert.deepEqual(await button(), ['Изменить ▾', 'false']);
  await change.click();
  assert.deepEqual(await button(), ['Свернуть ▴', 'true']);
  assert.equal(await page.locator('.autocomplete-list:visible').count(), 0, 'the list does not cover the checkbox');
  assert.equal(await page.evaluate('isDirty'), false, 'looking changes nothing');
  await page.keyboard.type('сол');
  assert.equal(await page.locator('.mapping-input').inputValue(), 'сол');
  assert.deepEqual(await button(), ['Свернуть ▴', 'true']);
  await page.locator('.autocomplete-item').click();
  assert.match(await page.locator('.iiko-match-badge').innerText(), /Соль/);
  assert.deepEqual(await button(), ['Свернуть ▴', 'true']);
  await change.click(); // the picker is still open: this closes it
  assert.deepEqual(await button(), ['Изменить ▾', 'false']);
  assert.equal(await page.locator('.mapping-editor.open').count(), 0);
  assert.equal(await page.locator('.autocomplete-list:visible').count(), 0);
});

test('Playwright: choosing a product for an unknown name shows the list at once', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'yellow', name: 'Лук репчатый', unit: 'кг' }, { id: 'red', name: 'Лук красный', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const id = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', iiko_product_name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }).invoiceId;
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${id}`);
  const options = page.locator('.autocomplete-item:visible');
  await page.locator('.btn-toggle-mapping:not([disabled])').click();
  assert.equal(await page.locator('.mapping-input').inputValue(), 'Лук', 'the field holds a name iiko does not have');
  assert.equal(await options.count(), 2);
  await page.keyboard.press('Escape');
  assert.equal(await options.count(), 0);
  await page.locator('.mapping-input').click();
  assert.equal(await options.count(), 2, 'a tap on the field that is already focused opens the list again');
  await options.filter({ hasText: 'Лук красный' }).click();
  assert.match(await page.locator('.iiko-match-badge').innerText(), /Лук красный/);
});

test('Playwright: deleting a mapping without an answer shows what the server really has', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko: new InMemoryIikoTransport() });
  workflow.saveProductMapping('Лук крупный', 'Лук репчатый', 'onion');
  workflow.saveProductMapping('Соль мелкая', 'Соль', 'salt');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const botToken = 'playwright-lost-delete';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  page.on('dialog', dialog => dialog.accept());
  let mode: 'before the server' | 'after the server' | 'offline' = 'before the server';
  await page.route('**/api/mappings', async route => {
    if (mode === 'offline') return route.abort();
    if (route.request().method() !== 'DELETE') return route.fallback();
    if (mode === 'after the server') assert.equal(workflow.deleteProductMapping(route.request().postDataJSON().rawName), true);
    return route.abort();
  });
  await page.goto(`${webAppOrigin}/`);
  await page.getByRole('button', { name: 'Сопоставления' }).click();
  const rows = page.locator('.mapping-row-card');
  const remove = async (text: string) => {
    await page.locator('[data-del-mapping="Лук крупный"]').click();
    await page.locator('#toast.show', { hasText: text }).waitFor({ timeout: 5000 });
  };
  await rows.first().waitFor({ timeout: 5000 });
  await remove('запись не удалена');
  assert.equal(await rows.count(), 2);
  mode = 'offline';
  await remove('Нет связи с сервером');
  assert.equal(await rows.count(), 2, 'the loaded list stays without a connection');
  mode = 'after the server';
  await remove('но запись удалена');
  assert.equal(await rows.count(), 1);
});

test('Playwright: an invoice that fails to load never leaves the previous one on screen', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (supplier: string) => repo.saveInvoice({
    date: '16.11.2026', supplier, warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const [first, second] = [save('Ферма'), save('Мясной двор')];
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const supplier = page.locator('#supplier-input');
  await page.goto(`${webAppOrigin}/`);
  await page.locator(`[data-invoice-id="${first}"]`).click();
  await supplier.waitFor();
  await page.locator('#btn-open-cabinet').click();

  let offline = true;
  await page.route(`**/api/invoice/${second}?*`, route => offline ? route.abort() : route.fallback());
  await page.locator(`[data-invoice-id="${second}"]`).click();
  await page.locator('#load-error').waitFor({ timeout: 5000 });
  assert.match(await page.locator('#load-error').innerText(), new RegExp(`#${second} не загрузилась`));
  assert.equal(await supplier.isVisible(), false);

  offline = false;
  await page.locator('#load-retry').click();
  await supplier.waitFor({ timeout: 5000 });
  assert.equal(await supplier.inputValue(), 'Мясной двор');
  assert.equal(await page.locator('#load-error').isHidden(), true);

  await page.goto(`${webAppOrigin}/?invoiceId=999`);
  await page.locator('#load-error').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('#load-retry').isHidden(), true, 'retrying a missing invoice is pointless');
  await page.locator('#load-error-cabinet').click();
  await page.locator('.cabinet-card').first().waitFor({ timeout: 5000 });
});

test('Playwright: a long message stays until it can be read and closes on tap', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const workflow = new InvoiceWorkflow({ repo: new InvoicesRepository(db), iiko: new InMemoryIikoTransport() });
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.clock.install();
  await page.goto(`${webAppOrigin}/`);
  await page.locator('#cabinet-view:not([hidden])').waitFor({ timeout: 5000 });
  const shown = () => page.locator('#toast').evaluate(toast => toast.classList.contains('show'));
  const show = (text: string) => page.evaluate(message => (window as any).showToast(message), text);

  await show('Сохранено в базу!');
  await page.clock.runFor(2600);
  assert.equal(await shown(), false);

  await show('Накладную изменили, пока был открыт редактор (в чате или в другом окне). Закройте и откройте редактор заново, чтобы не затереть эти правки.');
  await page.clock.runFor(8000);
  assert.equal(await shown(), true);
  await page.clock.runFor(2100);
  assert.equal(await shown(), false);

  await show('Очень длинное сообщение '.repeat(20));
  await page.evaluate(() => document.getElementById('toast')!.click());
  assert.equal(await shown(), false);
});

test('Playwright: saving over a newer version offers to load it and keeps the edits when declined', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const questions: string[] = [];
  let accept = false;
  page.on('dialog', dialog => {
    questions.push(dialog.message());
    return accept ? dialog.accept() : dialog.dismiss();
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const price = page.locator('#item-card-0 .price-input');
  await price.waitFor();
  const changed = repo.getInvoiceData(invoiceId)!;
  Object.assign(changed.items[0], { price: 120, sum: 120 });
  assert.equal(repo.updateInvoiceData(invoiceId, changed), true);

  await page.locator('#notes-input').fill('моя правка');
  await page.evaluate(() => (window as any).saveInvoice());
  assert.match(questions[0], /Загрузить свежую версию/);
  assert.ok(questions[0].length <= 256, 'Telegram limits confirmation text');
  assert.equal(await page.locator('#notes-input').inputValue(), 'моя правка');
  assert.equal(await price.inputValue(), '100');

  accept = true;
  await page.evaluate(() => (window as any).saveInvoice());
  assert.equal(await price.inputValue(), '120');
  await page.locator('#notes-input').fill('моя правка');
  await page.evaluate(() => (window as any).saveInvoice());
  assert.equal(questions.length, 2);
  assert.deepEqual([repo.getInvoiceData(invoiceId)!.notes, repo.getInvoiceData(invoiceId)!.items[0].price], ['моя правка', 120]);
});

test('Playwright: merging and completing lines load the fresh version when the invoice was changed elsewhere', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] });
  Object.assign(iiko, { getSuppliers: async () => [{ name: 'Ферма' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const save = (name: string) => repo.saveInvoice({
    date: '16.11.2026', supplier: 'Не указан', warehouse: 'kitchen', total_written: null,
    items: [{ name, qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const [target, source] = [save('Лук'), save('Мясо')];
  const changePrice = (price: number) => {
    const data = repo.getInvoiceData(target)!;
    Object.assign(data.items[0], { price, sum: price });
    assert.equal(repo.updateInvoiceData(target, data), true);
  };
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const botToken = 'playwright-stale-merge';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  const questions: string[] = [];
  page.on('dialog', dialog => { questions.push(dialog.message()); return dialog.accept(); });
  const priceIs = (value: string) => page.waitForFunction(expected =>
    document.querySelector<HTMLInputElement>('#item-card-0 .price-input')?.value === expected, value, { timeout: 5000 });
  const merge = async () => {
    await page.locator('#btn-merge-toggle').click();
    await page.locator('#merge-source-select').selectOption(String(source));
    await page.locator('#btn-merge-apply').click();
  };
  await page.goto(`${webAppOrigin}/?invoiceId=${target}`);
  await priceIs('100');
  await page.waitForFunction(() => /выберите поставщика/i.test(document.getElementById('supplier-status')!.textContent ?? ''));

  changePrice(120);
  await merge();
  await priceIs('120');
  assert.equal(repo.getInvoice(source)?.invoice.status, 'pending');
  await merge();
  await page.locator('#item-card-1').waitFor({ timeout: 5000 });

  changePrice(130);
  await page.locator('#supplier-input').fill('Ферма');
  await page.locator('#supplier-autocomplete .autocomplete-item').click();
  await priceIs('130');
  assert.match(questions.at(-1) ?? '', /Загрузить свежую версию/);
});

test('Playwright: failed iiko references can be loaded again from an invoice opened through the cabinet', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] }) });
  const save = () => repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const [open, rejected] = [save(), save()];
  assert.equal(workflow.rejectInvoice(rejected).success, true);
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  let offline = true;
  await page.route('**/api/products*', route => offline ? route.abort() : route.fallback());
  const failed = page.waitForEvent('requestfailed', request => request.url().includes('/api/products'));
  await page.goto(`${webAppOrigin}/`);
  await failed;
  const retry = page.getByRole('button', { name: 'Обновить справочники iiko' });
  await page.locator(`[data-invoice-id="${rejected}"]`).click();
  await page.waitForFunction(() => document.getElementById('status-badge')?.textContent === 'Отклонена');
  assert.equal(await retry.isVisible(), false);
  await page.locator('#btn-open-cabinet').click();
  await page.locator(`[data-invoice-id="${open}"]`).click();
  await retry.waitFor({ timeout: 5000 });
  assert.match(await page.locator('#catalog-status').innerText(), /недоступен/);

  offline = false;
  await retry.click();
  await page.locator('#iiko-badge-0.matched').waitFor({ timeout: 5000 });
  assert.equal(await retry.isVisible(), true);
});

test('Playwright: a deleted line can be returned to its place with all its values', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: ['Лук', 'Мясо', 'Соль'].map((name, i) => ({ name, qty: i + 1, price: 100, sum: 100 * (i + 1), unit: 'кг', warehouse: 'kitchen' as const }))
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  page.on('dialog', dialog => dialog.accept());
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-2').waitFor();
  const names = () => page.locator('.item-name-input').evaluateAll(fields => fields.map(field => (field as HTMLInputElement).value));

  await page.locator('#item-card-1 .price-input').fill('250');
  await page.locator('#item-card-1 .btn-del').click();
  assert.deepEqual(await names(), ['Лук', 'Соль']);
  assert.match(await page.locator('#toast-text').innerText(), /«Мясо» удалена/);
  await page.locator('#toast-action').click();
  assert.deepEqual(await names(), ['Лук', 'Мясо', 'Соль']);
  assert.equal(await page.locator('#toast.show').count(), 0);
  await page.evaluate(() => (window as any).saveInvoice());
  assert.deepEqual(repo.getInvoiceData(invoiceId)!.items.map(item => [item.name, item.qty, item.sum]), [['Лук', 1, 100], ['Мясо', 2, 500], ['Соль', 3, 300]]);
  assert.equal(await page.locator('#toast-action').isHidden(), true, 'an ordinary message has no undo');

  await page.locator('#item-card-0 .btn-del').click();
  await page.locator('#btn-open-cabinet').click();
  await page.locator('#cabinet-view:not([hidden])').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('#toast.show').count(), 0, 'the undo does not outlive the editor');
});

test('Playwright: the date accepts usual spellings and points out a wrong one before sending', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.clock.setFixedTime(new Date('2026-12-10T12:00:00Z'));
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const date = page.locator('#date-input');
  await page.locator('#item-card-0').waitFor();
  assert.equal(await page.locator('#date-status').isHidden(), true);

  for (const [typed, expected] of [['17/11/26', '17.11.2026'], ['8.12.2026', '08.12.2026'], ['2026-12-09', '09.12.2026']]) {
    await date.fill(typed);
    await date.blur();
    assert.equal(await date.inputValue(), expected);
    assert.equal(await page.locator('#date-status').isHidden(), true);
  }
  // Telegram's own button does not take focus away from the field.
  await date.fill('10-12-26');
  await page.evaluate(() => (window as any).saveInvoice());
  assert.equal(repo.getInvoiceData(invoiceId)!.date, '10.12.2026');

  await date.fill('31.11.2026');
  await date.blur();
  assert.equal(await page.locator('#date-status').isVisible(), true);
  assert.equal(await date.getAttribute('aria-invalid'), 'true');
  assert.match(await page.locator('#readiness-checklist').innerText(), /Исправить дату/);
  await date.fill('30.11.2026');
  await date.blur();
  assert.equal(await page.locator('#date-status').isHidden(), true);
  assert.doesNotMatch(await page.locator('#readiness-checklist').textContent() ?? '', /дату/);
});

test('Playwright: an invoice without lines explains what to do next', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = () => repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const invoiceId = save();
  const empty = repo.saveInvoice({ date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items: [] }, { userId: 123, chatId: 123 }).invoiceId;
  assert.equal(workflow.rejectInvoice(empty).success, true);
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const note = page.locator('#items-list .cabinet-empty');
  await page.locator('#item-card-0').waitFor();
  assert.equal(await note.count(), 0);
  await page.locator('#item-card-0 .btn-del').click();
  assert.equal(await note.innerText(), 'В накладной нет позиций. Добавьте их вручную.');
  assert.match(await page.locator('#readiness-checklist').innerText(), /Добавить позицию/);
  await page.locator('.btn-add-item').click();
  assert.equal(await note.count(), 0);

  await page.goto(`${webAppOrigin}/?invoiceId=${empty}`);
  await note.waitFor({ timeout: 5000 });
  assert.equal(await note.innerText(), 'В накладной нет позиций.', 'a rejected invoice cannot be filled in');
});

test('Playwright: a line without a name is pointed out instead of being saved under a made-up one', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  await page.locator('.btn-add-item').click();
  assert.match(await page.locator('#readiness-checklist').innerText(), /№2: название/);
  await page.evaluate(() => (window as any).saveInvoice());
  assert.match(await page.locator('#toast-text').innerText(), /Строка №2\. Укажите название/);
  assert.equal(await page.locator('#item-card-1 .item-name-input').evaluate(field => field === document.activeElement), true);
  assert.deepEqual(repo.getInvoiceData(invoiceId)!.items.map(item => item.name), ['Лук']);

  await page.locator('#item-card-1 .item-name-input').fill('Мясо');
  assert.doesNotMatch(await page.locator('#readiness-checklist').textContent() ?? '', /название/);
  await page.evaluate(() => (window as any).saveInvoice());
  assert.deepEqual(repo.getInvoiceData(invoiceId)!.items.map(item => item.name), ['Лук', 'Мясо']);
});

test('Playwright: the save buttons show progress until the server answers, also after a failure', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.addInitScript(() => {
    const calls: string[] = [];
    Object.assign(window, { progressCalls: calls, Telegram: { WebApp: { initData: '', ready() {}, expand() {}, MainButton: {
      onClick() {}, setText() {}, show() {}, hide() {}, showProgress() { calls.push('show'); }, hideProgress() { calls.push('hide'); }
    } } } });
  });
  let answer: (fail: boolean) => void = () => {};
  await page.route(`**/api/invoice/${invoiceId}`, async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const fail = await new Promise<boolean>(resolve => { answer = resolve; });
    return fail ? route.abort() : route.fallback();
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  const button = page.locator('.btn-save-main');
  const label = (await button.textContent())!;
  for (const fail of [false, true]) {
    const sent = page.waitForRequest(request => request.method() === 'POST');
    await page.evaluate(() => { void (window as any).saveInvoice(); });
    await sent;
    assert.match(await button.innerText(), /Сохраняем/);
    answer(fail);
    await page.waitForFunction(text => document.querySelector('.btn-save-main')!.textContent === text, label);
  }
  assert.deepEqual(await page.evaluate(() => (window as any).progressCalls), ['show', 'hide', 'show', 'hide']);
});

test('Playwright: a save without connection keeps the edits and can be repeated from the message', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  let online = false;
  await page.route(`**/api/invoice/${invoiceId}`, route =>
    route.request().method() === 'POST' && !online ? route.abort() : route.fallback());
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  await page.locator('#notes-input').fill('оплата наличными');
  await page.locator('.btn-save-main').click();
  const message = page.locator('#toast.show #toast-text');
  await message.filter({ hasText: 'Правки остались на экране' }).waitFor();
  assert.equal(await page.locator('#notes-input').inputValue(), 'оплата наличными');
  assert.ok(!repo.getInvoiceData(invoiceId)!.notes);

  // A message raised by the repeated save itself must stay visible.
  await page.locator('.item-name-input').first().fill('');
  await page.locator('#toast-action').click();
  await message.filter({ hasText: 'назван' }).waitFor();
  await page.locator('.item-name-input').first().fill('Лук');

  await page.locator('.btn-save-main').click();
  await message.filter({ hasText: 'Правки остались на экране' }).waitFor();
  online = true;
  await page.locator('#toast-action').click();
  await message.filter({ hasText: 'Сохранено в базу' }).waitFor();
  assert.equal(repo.getInvoiceData(invoiceId)!.notes, 'оплата наличными');
});

test('Playwright: after a merge without an answer the editor shows what the server really has', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (name: string) => repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name, qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const target = save('Лук');
  const source = save('Рис');
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  page.on('dialog', dialog => dialog.accept());
  let reached = false;
  await page.route(`**/api/invoice/${target}/merge`, async route => {
    if (reached) workflow.mergeInvoices(target, source);
    return route.abort();
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${target}`);
  await page.locator('#btn-merge-toggle').click();
  const message = page.locator('#toast.show #toast-text');
  const merge = () => page.evaluate(() => (window as any).applyMergeInvoice());

  await merge();
  await message.filter({ hasText: 'не объединены' }).waitFor();
  assert.equal(await page.locator('.item-card').count(), 1);

  reached = true;
  await page.locator('#btn-merge-toggle').click();
  await merge();
  await message.filter({ hasText: 'накладная обновилась' }).waitFor();
  assert.equal(await page.locator('.item-card').count(), 2);
});

test('Playwright: declining and restoring without an answer show the real status and keep unsaved edits', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  page.on('dialog', dialog => dialog.accept());
  let reached = false;
  await page.route('**/api/invoice/*/{reject,restore}', route => {
    if (reached && route.request().url().endsWith('/reject')) workflow.rejectInvoice(invoiceId);
    if (reached && route.request().url().endsWith('/restore')) workflow.restoreInvoice(invoiceId);
    return route.abort();
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  const message = page.locator('#toast.show #toast-text');
  const badge = page.locator('#status-badge');

  await page.locator('#notes-input').fill('оплата наличными');
  await page.evaluate(() => (window as any).rejectCurrentInvoice());
  await message.filter({ hasText: 'накладная не отклонена' }).waitFor();
  assert.equal(await page.locator('#notes-input').inputValue(), 'оплата наличными');
  assert.equal(await badge.textContent(), 'Черновик');

  reached = true;
  await page.evaluate(() => (window as any).rejectCurrentInvoice());
  await badge.filter({ hasText: 'Отклонена' }).waitFor();

  reached = false;
  await page.evaluate(() => (window as any).restoreCurrentInvoice());
  await message.filter({ hasText: 'накладная не возвращена' }).waitFor();
  assert.equal(await badge.textContent(), 'Отклонена');

  reached = true;
  await page.evaluate(() => (window as any).restoreCurrentInvoice());
  await badge.filter({ hasText: 'Черновик' }).waitFor();
});

test('Playwright: a line without a price is listed for review until the price is entered', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ products: [
    { id: 'onion', name: 'Лук', unit: 'кг' }, { id: 'rice', name: 'Рис', unit: 'кг' }
  ] }) });
  const line = (name: string, id: string, price: number) => ({ name, qty: 2, price, sum: 2 * price, unit: 'кг',
    warehouse: 'kitchen' as const, iiko_product_id: id, iiko_product_name: name });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [line('Лук', 'onion', 50), line('Рис', 'rice', 0)]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const links = page.locator('#review-links button');
  await links.filter({ hasText: '№2 · цена 0 ₽' }).waitFor();
  assert.equal(await links.count(), 1);
  await page.locator('#item-card-1 .price-input').fill('80');
  await links.first().waitFor({ state: 'detached' });
});

test('Playwright: a cleared date is saved empty and asked for, a sent invoice keeps its date', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();

  const kept = await page.evaluate(`(() => {
    const input = document.getElementById('date-input');
    input.value = '';
    iikoEditing = true;
    collectEditorData();
    iikoEditing = false;
    input.value = invoiceData.date;
    return invoiceData.date;
  })()`);
  assert.equal(kept, '16.11.2026');

  await page.locator('#date-input').fill('');
  await page.evaluate(() => (window as any).saveInvoice());
  await page.locator('#toast.show #toast-text').filter({ hasText: 'Сохранено в базу' }).waitFor();
  assert.equal(repo.getInvoiceData(invoiceId)!.date, '');
  await page.reload();
  await page.locator('.readiness-chip').filter({ hasText: 'Указать дату' }).waitFor();
  assert.equal(await page.locator('#date-input').inputValue(), '');
});

test('Playwright: a date far from today asks to check it without blocking the invoice', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2062', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  }, { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.clock.setFixedTime(new Date('2026-12-10T12:00:00Z'));
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  const date = page.locator('#date-input');
  const status = page.locator('#date-status');
  for (const [value, hint] of [['16.11.2062', 'Дата в будущем'], ['10.12.2025', 'больше полугода'], ['17.12.2026', ''], ['16.11.2026', '']]) {
    await date.fill(value);
    await date.blur();
    if (hint) assert.match(await status.innerText(), new RegExp(hint));
    else assert.equal(await status.isHidden(), true);
    assert.equal(await date.getAttribute('aria-invalid'), 'false');
    assert.doesNotMatch(await page.locator('#readiness-checklist').textContent() ?? '', /дату/);
  }
});

test('Playwright: after a recognition without an answer the editor shows the lines the server has', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const data = (name: string): InvoiceData => ({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name, qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
  });
  const { invoiceId } = repo.saveInvoice(data('Лук'), { userId: 123, chatId: 123 });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  page.on('dialog', dialog => dialog.accept());
  let finished = false;
  await page.route(`**/api/invoice/${invoiceId}/reprocess`, route => {
    if (!finished) return route.abort();
    repo.updateInvoiceData(invoiceId, data('Морковь'));
    return route.fulfill({ status: 504, contentType: 'text/html', body: '<h1>Gateway Timeout</h1>' });
  });
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  const name = page.locator('.item-name-input').first();
  await name.fill('Лук репчатый');
  const message = page.locator('#toast.show #toast-text');

  await page.evaluate(() => (window as any).reprocessInvoicePhoto());
  await message.filter({ hasText: 'распознавание может ещё идти' }).waitFor();
  assert.equal(await name.inputValue(), 'Лук репчатый', 'nothing changed on the server, the edits stay');

  finished = true;
  await page.evaluate(() => (window as any).reprocessInvoicePhoto());
  await message.filter({ hasText: 'накладная обновилась' }).waitFor();
  await page.waitForFunction(() => (document.querySelector('.item-name-input') as HTMLInputElement).value === 'Морковь');
});

test('Playwright: invoice number and date fields stay on one line on any screen', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor({ timeout: 5000 });
  // The second date brings a hint under the fields
  for (const typed of ['16.11.2026', '31.11.2026']) {
    await page.locator('#date-input').fill(typed);
    await page.locator('#date-input').blur();
    assert.equal(await page.locator('#date-status').getByText('Такой даты нет').isVisible(), typed === '31.11.2026');
    for (const width of [320, 390, 1000]) {
      await page.setViewportSize({ width, height: 640 });
      const number = (await page.locator('#supplier-number-input').boundingBox())!;
      const date = (await page.locator('#date-input').boundingBox())!;
      assert.ok(Math.abs(number.y - date.y) < 1, `${width}px: ${number.y} and ${date.y}`);
    }
  }
});

test('Playwright: a clear date is completed and an impossible one is reported before sending', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor({ timeout: 5000 });
  const date = page.locator('#date-input');
  const chip = page.locator('.readiness-chip', { hasText: 'Исправить дату' });

  for (const typed of ['7.3.26', '07,03,2026', '07/03/26', '07 03 2026', '2026-03-07']) {
    await date.fill(typed);
    await date.blur();
    assert.equal(await date.inputValue(), '07.03.2026', typed);
    assert.equal(await chip.count(), 0, typed);
  }
  for (const typed of ['32.13.2026', '29.02.2026', '00.01.2026', '16.11.226', 'завтра']) {
    await date.fill(typed);
    await date.blur();
    assert.equal(await date.inputValue(), typed, 'an unclear date is left for the user');
    assert.equal(await chip.count(), 1, typed);
    assert.equal(await date.getAttribute('aria-invalid'), 'true');
  }
  await chip.click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'date-input');

  // Saving without leaving the field completes the date too
  await date.fill('7.3.26');
  await page.evaluate('saveInvoice()');
  await page.locator('#toast.show').waitFor({ timeout: 5000 });
  assert.equal(repo.getInvoice(invoiceId)?.data.date, '07.03.2026');
});

test('Playwright: an empty cabinet search explains itself and offers the next step', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (supplier: string) => repo.saveInvoice({ date: '16.11.2026', supplier, warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }).invoiceId;
  save('Старый поставщик');
  for (let index = 0; index < 199; index++) save('ООО Ферма');
  repo.updateInvoiceStatus(save('ИП Молочный двор'), 'synced', '0001');
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/`);
  await page.locator('.cabinet-card').first().waitFor({ timeout: 5000 });
  const empty = page.locator('#cabinet-list .cabinet-empty');
  const search = page.locator('#cabinet-search');

  await page.locator('[data-filter="rejected"]').click();
  assert.equal(await empty.innerText(), 'Отклонённых накладных нет.');

  await page.locator('[data-filter="work"]').click();
  await search.fill('молочный');
  await empty.getByRole('button', { name: 'Показать на вкладке «Все» (1)' }).click();
  assert.equal(await page.locator('.cabinet-card').count(), 1);

  await search.fill('старый поставщик');
  assert.match(await empty.innerText(), /последним 200 накладным/);
  await search.fill(`<b>${'длинный'.repeat(20)}</b>`);
  assert.equal(await empty.locator('b').count(), 0, 'the query is shown as text');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await empty.getByRole('button', { name: 'Сбросить поиск' }).click();
  assert.equal(await search.inputValue(), '');
  assert.equal(await page.locator('.cabinet-card').count(), 200);
});

test('Playwright: cabinet numbers appear only when known and say when the list is cut', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = () => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  save();
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  let fail = true;
  await page.route('**/api/invoices/recent*', route => fail ? route.fulfill({ status: 500, body: '{}' }) : route.fallback());
  const title = page.locator('.cabinet-title');
  const work = page.locator('[data-filter="work"]');

  await page.goto(`${webAppOrigin}/`);
  const retry = page.locator('#cabinet-list').getByRole('button', { name: 'Повторить' });
  await retry.waitFor({ timeout: 5000 });
  assert.equal(await title.innerText(), 'Накладные', 'a failed load is not an empty list');
  assert.equal(await work.innerText(), 'В работе');

  fail = false;
  await retry.click();
  await page.locator('.cabinet-card').first().waitFor({ timeout: 5000 });
  assert.equal(await title.innerText(), 'Накладные (1)');
  assert.equal(await work.innerText(), 'В работе (1)');
  assert.equal(await page.locator('.cabinet-limit-note').count(), 0);

  for (let index = 0; index < 200; index++) save();
  await page.locator('#cabinet-refresh-btn').click();
  await page.locator('.cabinet-limit-note').waitFor({ timeout: 5000 });
  assert.equal(await title.innerText(), 'Последние накладные (200)');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test('Playwright: each warehouse stays on one line with its sum', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 1234567.89, sum: 1234567.89, unit: 'кг' },
      { name: 'Перчатки', qty: 1, price: 98765.43, sum: 98765.43, unit: 'уп', warehouse: 'household' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#warehouse-breakdown').filter({ hasText: 'Хоз' }).waitFor({ timeout: 5000 });
  for (const width of [320, 360, 390, 1000]) {
    await page.setViewportSize({ width, height: 640 });
    // How far each sum is from the middle of the label before it, in pixels of height
    const apart = await page.locator('#warehouse-breakdown b').evaluateAll(sums => sums.map(sum => {
      const label = document.createRange();
      const text = sum.previousSibling as Text;
      label.setStart(text, text.data.lastIndexOf(':'));
      label.setEnd(text, text.data.lastIndexOf(':') + 1);
      const [a, b] = [label.getBoundingClientRect(), sum.getBoundingClientRect()];
      return Math.round(Math.abs(a.top + a.bottom - b.top - b.bottom) / 2);
    }));
    assert.equal(apart.length, 2);
    assert.ok(apart.every(distance => distance < 5), `${width}px: ${apart}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
});

test('Playwright: field hints are not cut on the narrowest phone', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] }) });
  const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: '', warehouse: 'kitchen', total_written: null,
    items: [{ name: '', qty: 1, price: 0, sum: 0, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const cut = () => page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('input[placeholder], textarea[placeholder]')]
    .filter(el => el.offsetWidth).filter(el => {
      const style = getComputedStyle(el);
      const text = document.createElement('canvas').getContext('2d')!;
      text.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      // offsetWidth: Firefox leaves the padding out of clientWidth of a field
      return text.measureText(el.placeholder).width > el.offsetWidth - 2 - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    }).map(el => el.placeholder));
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('.btn-toggle-mapping:not([disabled])').click();
  await page.locator('.mapping-input').waitFor({ timeout: 5000 });
  assert.deepEqual(await cut(), []);
  await page.goto(`${webAppOrigin}/?view=cabinet`);
  await page.locator('.cabinet-card').waitFor({ timeout: 5000 });
  assert.deepEqual(await cut(), []);
  await page.getByRole('button', { name: 'Сопоставления' }).click();
  assert.deepEqual(await cut(), []);
});

test('Playwright: every cabinet tab is visible without scrolling sideways', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/`);
  await page.locator('.cabinet-card').first().waitFor({ timeout: 5000 });
  for (const width of [320, 390, 1000]) {
    await page.setViewportSize({ width, height: 640 });
    const cut = await page.locator('.cabinet-tab').evaluateAll(tabs => {
      const box = document.querySelector('#cabinet-tabs')!.getBoundingClientRect();
      return tabs.filter(tab => {
        const { left, right } = tab.getBoundingClientRect();
        return left < box.left - 1 || right > box.right + 1 || tab.scrollWidth > tab.clientWidth;
      }).map(tab => tab.textContent);
    });
    assert.deepEqual(cut, [], `${width}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  // The open tab is told by more than its color
  const tabs = page.getByRole('group', { name: 'Какие накладные показать' });
  for (const name of ['Все', 'В работе', 'Отправленные', 'Отклонённые', 'Сопоставления', 'Все']) {
    await tabs.getByRole('button', { name }).click();
    const open = await tabs.getByRole('button', { pressed: true }).allInnerTexts();
    assert.deepEqual(open.map(text => text.replace(/ \(\d+\)$/, '')), [name]);
  }
});

test('Playwright: closing an invoice returns to the same place in the list', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  for (let index = 0; index < 40; index++) {
    repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
      items: ['Лук', 'Соль', 'Рис'].map(name => ({ name, qty: 1, price: 100, sum: 100, unit: 'кг' })) });
  }
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/`);
  const card = page.locator('.cabinet-card[data-invoice-id="5"]');
  await card.waitFor({ timeout: 5000 });
  await card.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const before = (await card.boundingBox())!.y;

  await card.click();
  await page.locator('#item-card-0').waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => window.scrollY), 0, 'an invoice opens from its top');

  await page.evaluate(() => window.scrollTo(0, 300));
  // Even without a connection the whole list is still there, not only the latest invoices
  await page.route('**/api/invoices/recent*', route => route.abort());
  await page.locator('#btn-open-cabinet').evaluate(button => (button as HTMLButtonElement).click());
  await page.locator('#toast.show').waitFor({ timeout: 5000 });
  assert.ok(Math.abs((await card.boundingBox())!.y - before) < 2);
  assert.equal(await page.locator('.cabinet-card').count(), 40);
  assert.equal(await page.locator('.cabinet-title').innerText(), 'Накладные (40)');
});

test('Playwright: the next invoice opens from its top, saving keeps the place', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = () => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 300,
    items: ['Лук', 'Соль', 'Рис'].map(name => ({ name, qty: 1, price: 100, sum: 100, unit: 'кг' })) }).invoiceId;
  const next = save();
  const rejected = save();
  repo.updateInvoiceStatus(rejected, 'rejected');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=${rejected}`);
  await page.locator('#btn-post-next-work').click();
  await page.locator('#invoice-id-display', { hasText: `#${next}` }).waitFor({ timeout: 5000 });
  await page.waitForFunction(() => window.scrollY === 0, undefined, { timeout: 5000 });

  await page.locator('#notes-input').fill('без возврата тары');
  await page.evaluate(() => window.scrollTo(0, 500));
  await page.evaluate('saveInvoice()');
  await page.locator('#toast.show').waitFor({ timeout: 5000 });
  assert.ok(await page.evaluate(() => window.scrollY) > 400);
  assert.equal(repo.getInvoice(next)?.data.notes, 'без возврата тары');
});

test('Playwright: the invoice switcher is a whole button on the narrowest phone', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (supplier: string) => repo.saveInvoice({ date: '16.11.2026', supplier, warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }).invoiceId;
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  const box = page.locator('#invoice-picker-box');
  const first = save('Общество с ограниченной ответственностью «Агропромышленный комплекс»');
  await page.goto(`${webAppOrigin}/?invoiceId=${first}`);
  await page.locator('#item-card-0').waitFor({ timeout: 5000 });
  assert.equal(await box.isHidden(), true, 'nothing to switch to');

  const second = save('Рыбный мир');
  repo.updateInvoiceStatus(first, 'needs_review');
  await page.reload();
  await box.waitFor({ timeout: 5000 });
  const layout = await page.evaluate(() => {
    const button = document.querySelector('#invoice-picker-box')!;
    const select = document.querySelector('#invoice-picker')!.getBoundingClientRect();
    const label = button.querySelector('span')!.getBoundingClientRect();
    const { width, height, left, right, top } = button.getBoundingClientRect();
    return { cut: label.width < 40 || label.left < left || label.right > right, width, height, selectWidth: select.width, selectHeight: select.height,
      hit: document.elementFromPoint(left + width / 2, top + height / 2)?.id, page: document.documentElement.scrollWidth };
  });
  assert.equal(layout.cut, false);
  assert.ok(layout.height >= 43.5 && layout.selectHeight >= 43.5 && layout.selectWidth >= 60, JSON.stringify(layout));
  assert.equal(layout.hit, 'invoice-picker', 'a tap opens the native list');
  assert.equal(layout.page, 320);

  assert.match(await page.locator('#invoice-picker').textContent() ?? '', /Рыбный мир · 100/);
  await page.locator('#invoice-picker').selectOption(String(second));
  await page.locator('#invoice-id-display', { hasText: `#${second}` }).waitFor({ timeout: 5000 });
});

test('Playwright: the next button walks through every invoice in work', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = () => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг' }] }).invoiceId;
  for (let index = 0; index < 4; index++) save();
  repo.updateInvoiceStatus(3, 'synced', '0001');
  // More finished invoices than an opened one brings with it
  for (let index = 0; index < 16; index++) repo.updateInvoiceStatus(save(), 'rejected');
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=4`);
  const next = page.locator('#btn-next-work');
  for (const [label, opened] of [['Далее #2 (2) →', 2], ['Далее #1 (2) →', 1], ['Далее #4 (2) →', 4], ['Далее #2 (2) →', 2]] as const) {
    // The list is complete at once, not after the periodic refresh
    await next.filter({ hasText: label }).waitFor({ timeout: 3000 });
    await next.click();
    await page.locator('#invoice-id-display').filter({ hasText: new RegExp(`^#${opened}$`) }).waitFor({ timeout: 5000 });
  }
});

test('Playwright: every problem of a long invoice can be reached from the list above the items', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const save = (lines: number) => repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
    items: Array.from({ length: lines }, (_, index) => ({ name: `Товар ${index + 1}`, qty: 2, price: 50, sum: 170, unit: 'кг' })) }).invoiceId;
  save(14);
  save(9);
  const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow);
  await page.goto(`${webAppOrigin}/?invoiceId=1`);
  const chips = page.locator('.readiness-chip');
  const more = page.locator('.readiness-more');
  await more.waitFor({ timeout: 5000 });
  assert.equal(await more.textContent(), 'Показать ещё 6');
  assert.equal(await chips.count(), 9);
  await more.click();
  assert.equal(await more.count(), 0);
  assert.equal(await chips.count(), 14);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), '№9: сумма');
  await chips.last().click();
  await page.waitForFunction(() => {
    const top = document.querySelector('#item-card-13')!.getBoundingClientRect().top;
    return top >= 0 && top < innerHeight / 2;
  }, undefined, { timeout: 5000 });
  // Nine problems fit without a button that would hide only one of them
  await page.goto('about:blank');
  await page.goto(`${webAppOrigin}/?invoiceId=2`);
  await chips.first().waitFor({ timeout: 5000 });
  assert.equal(await chips.count(), 9);
  assert.equal(await more.count(), 0);
});

test('Playwright: checking sent invoices goes on with the next ones instead of repeating the first', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] }) });
  for (let index = 0; index < 35; index++) {
    const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
      items: [{ name: 'Лук', iiko_product_id: 'onion', qty: 1, price: 100 + index, sum: 100 + index, unit: 'кг' }] });
    assert.equal((await workflow.confirmAndSync(invoiceId)).success, true);
  }
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const botToken = 'playwright-check-sent';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  const asked: number[][] = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/invoices/check-sent')) asked.push(request.postDataJSON().invoiceIds);
  });
  await page.goto(`${webAppOrigin}/?view=cabinet`);
  await page.locator('.cabinet-tab[data-filter="synced"]').click();
  const button = page.locator('#btn-check-sent-batch');
  for (const label of ['Сверить ещё 15 (осталось 20)', 'Сверить ещё 5', 'Сверить статусы с iiko', 'Сверить статусы с iiko']) {
    const answer = page.waitForResponse(response => response.url().endsWith('/api/invoices/check-sent'), { timeout: 5000 });
    await button.click();
    await answer;
    await page.waitForFunction(text => {
      const btn = document.querySelector<HTMLButtonElement>('#btn-check-sent-batch')!;
      return !btn.disabled && btn.textContent === `🔍 ${text}`;
    }, label, { timeout: 5000 });
  }
  const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, index) => from - index);
  // After the last ones it starts over with those checked longest ago
  assert.deepEqual(asked, [range(35, 21), range(20, 6), range(5, 1).concat(range(35, 26)), range(25, 11)]);
});

test('Playwright: photos of the list give way to an opened invoice and load after coming back', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const [other, opened] = ['ООО Ферма', 'Рыбный мир'].map((supplier, index) => repo.saveInvoice({ date: '16.11.2026', supplier,
    warehouse: 'kitchen', total_written: null, items: [] }, { photoFileId: `photo-${index}` }).invoiceId);
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const page = await openLocalPage(context, workflow, {
    downloadInvoicePhoto: async () => Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR42mP8z8BQDwAFhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  });
  let slow = true;
  let started = () => {};
  const asked = new Promise<void>(resolve => { started = resolve; });
  await page.route('**/api/invoice/*/photo', route => {
    if (!slow) return route.fallback();
    if (route.request().url().endsWith(`/${other}/photo`)) started();
  });
  await page.goto(`${webAppOrigin}/?view=cabinet`);
  await page.locator('.cabinet-card').first().waitFor();
  await asked;
  const stopped = page.waitForEvent('requestfailed', { predicate: request => request.url().endsWith(`/${other}/photo`), timeout: 5000 });
  await page.locator(`.cabinet-card[data-invoice-id="${opened}"]`).click();
  await stopped;
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#supplier-input')?.value === 'Рыбный мир');
  slow = false;
  await page.locator('#btn-open-cabinet').click();
  for (const id of [other, opened]) await page.locator(`img.cabinet-thumb[data-thumb-id="${id}"][src^="blob:"]`).waitFor({ timeout: 5000 });
});

test('Playwright: a hanging iiko check gives its button back', async t => {
  const { page, url } = await openSentInvoice(t, 'playwright-check-hangs');
  // Minutes of patience for iiko become half a second, the other limits stay
  await page.addInitScript('{ const timeout = AbortSignal.timeout; AbortSignal.timeout = ms => timeout.call(AbortSignal, ms >= 90000 ? 500 : ms); }');
  let hanging = true;
  await page.route(/\/iiko$|\/check-sent$/, route => hanging ? undefined : route.fallback());
  await page.goto(url);
  const check = page.locator('#iiko-check');
  await page.locator('#iiko-state', { hasText: 'Не удалось проверить' }).waitFor({ timeout: 5000 });
  assert.equal(await check.isEnabled(), true);
  hanging = false;
  await check.click();
  await page.locator('#iiko-state', { hasText: 'совпадает' }).waitFor({ timeout: 5000 });

  hanging = true;
  await page.goto(`${webAppOrigin}/?view=cabinet`);
  await page.locator('.cabinet-tab[data-filter="synced"]').click();
  const batch = page.locator('#btn-check-sent-batch');
  await batch.click();
  await page.locator('#toast-text', { hasText: 'Ошибка сети при сверке' }).waitFor({ timeout: 5000 });
  assert.equal(await batch.isEnabled(), true);
  hanging = false;
  await batch.click();
  await page.locator('#toast-text', { hasText: 'Сверено накладных: 1' }).waitFor({ timeout: 5000 });
});

test('Playwright: checking sent invoices tells when iiko did not answer', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  for (let index = 0; index < 3; index++) {
    const { invoiceId } = repo.saveInvoice({ date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: 100,
      items: [{ name: 'Лук', iiko_product_id: 'onion', qty: 1, price: 100 + index, sum: 100 + index, unit: 'кг' }] });
    assert.equal((await workflow.confirmAndSync(invoiceId)).success, true);
  }
  const read = iiko.getDocument.bind(iiko);
  let answers = 0;
  iiko.getDocument = async id => {
    if (answers-- > 0) return read(id);
    throw new Error('iiko is down');
  };
  const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
  t.after(() => context.close());
  const botToken = 'playwright-check-failed';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?view=cabinet`);
  await page.locator('.cabinet-tab[data-filter="synced"]').click();
  for (const [working, message, label, icon] of [
    [0, 'Сверить не удалось. Причина указана в карточках.', 'Сверить статусы с iiko', '⚠️'],
    [1, 'Сверено 1 из 3, с ошибкой: 2', 'Сверить ещё 2', '⚠️'],
    [3, 'Сверено накладных: 3', 'Сверить статусы с iiko', '✅']
  ] as const) {
    answers = working;
    await page.locator('#btn-check-sent-batch').click();
    await page.locator('#toast-text').filter({ hasText: message }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#toast-icon').innerText(), icon);
    await page.locator('#btn-check-sent-batch').filter({ hasText: label }).waitFor({ timeout: 5000 });
  }
});

/** An invoice whose requests can hang; waiting for exactly `patience` ms is cut to half a second. */
async function openHangingInvoice(t: import('node:test').TestContext, patience: number) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук', unit: 'кг' }] });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const save = (qty = 1) => repo.saveInvoice({
    date: '16.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty, price: 100, sum: qty * 100, unit: 'кг', warehouse: 'kitchen', iiko_product_id: 'onion', iiko_product_name: 'Лук' }]
  }, { userId: 123, chatId: 123 }).invoiceId;
  const invoiceId = save();
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
  t.after(() => context.close());
  const botToken = 'playwright-hanging';
  const page = await openLocalPage(context, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.addInitScript(`{ const timeout = AbortSignal.timeout; AbortSignal.timeout = ms => timeout.call(AbortSignal, ms === ${patience} ? 500 : ms); }`);
  const questions: string[] = [];
  page.on('dialog', dialog => { questions.push(dialog.message()); void dialog.accept(); });
  const unlocked = () => page.waitForFunction(() => !(document.querySelector('.container') as HTMLElement).inert, undefined, { timeout: 5000 });
  return { repo, iiko, workflow, page, invoiceId, save, questions, unlocked,
    message: page.locator('#toast.show #toast-text'), url: `${webAppOrigin}/?invoiceId=${invoiceId}` };
}

test('Playwright: a hanging save releases the screen, keeps the edits and can be repeated', async t => {
  const { repo, page, invoiceId, questions, unlocked, message, url } = await openHangingInvoice(t, 30000);
  let hanging = true;
  await page.route(`**/api/invoice/${invoiceId}`, route =>
    route.request().method() === 'POST' && hanging ? undefined : route.fallback());
  await page.goto(url);
  await page.locator('#item-card-0').waitFor();
  await page.locator('#item-card-0 .price-input').fill('120');
  await page.locator('.inline-save-btn').click();
  await message.filter({ hasText: 'накладная не сохранена' }).waitFor({ timeout: 5000 });
  await unlocked();
  assert.equal(await page.locator('#item-card-0 .price-input').inputValue(), '120');
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].price, 100);
  hanging = false;
  await page.locator('#toast-action').click();
  await message.filter({ hasText: 'Сохранено в базу' }).waitFor({ timeout: 5000 });
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].price, 120);
  assert.deepEqual(questions, []);
});

test('Playwright: a save that reached the server without an answer counts as saved', async t => {
  const { repo, workflow, page, invoiceId, questions, message, url } = await openHangingInvoice(t, 30000);
  let hanging = true;
  await page.route(`**/api/invoice/${invoiceId}`, route => {
    if (route.request().method() !== 'POST' || !hanging) return route.fallback();
    assert.equal(workflow.saveFromEditor(invoiceId, route.request().postDataJSON()).success, true);
  });
  await page.goto(url);
  await page.locator('#item-card-0').waitFor();
  await page.locator('#item-card-0 .price-input').fill('120');
  await page.locator('#notes-input').fill('оплата наличными');
  await page.locator('.inline-save-btn').click();
  await message.filter({ hasText: 'правки сохранены' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.inline-save-btn').isHidden(), true);
  assert.equal(await page.locator('#notes-input').inputValue(), 'оплата наличными');
  // The next save continues from the saved version
  hanging = false;
  await page.locator('#item-card-0 .price-input').fill('130');
  await page.locator('.inline-save-btn').click();
  await message.filter({ hasText: 'Сохранено в базу' }).waitFor({ timeout: 5000 });
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].price, 130);
  assert.deepEqual(questions, []);
});

test('Playwright: repeating a save after the connection returns does not mistake the own save for a foreign change', async t => {
  const { repo, workflow, page, invoiceId, questions, message, url } = await openHangingInvoice(t, 30000);
  let offline = false;
  await page.route(`**/api/invoice/${invoiceId}*`, route => {
    if (!offline) return route.fallback();
    if (route.request().method() === 'POST') workflow.saveFromEditor(invoiceId, route.request().postDataJSON());
    return route.abort();
  });
  await page.goto(url);
  await page.locator('#item-card-0').waitFor();
  offline = true;
  await page.locator('#item-card-0 .price-input').fill('120');
  await page.locator('.inline-save-btn').click();
  await message.filter({ hasText: 'Нет связи с сервером' }).waitFor({ timeout: 5000 });
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].price, 120);
  offline = false;
  await page.locator('#item-card-0 .price-input').fill('130');
  await page.locator('.inline-save-btn').click();
  await message.filter({ hasText: 'Сохранено в базу' }).waitFor({ timeout: 5000 });
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].price, 130);
  assert.deepEqual(questions, []);
});

test('Playwright: a save without an answer never overwrites a change made elsewhere', async t => {
  const { repo, workflow, page, invoiceId, questions, unlocked, url } = await openHangingInvoice(t, 30000);
  await page.route(`**/api/invoice/${invoiceId}`, route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const data = repo.getInvoiceData(invoiceId)!;
    workflow.applyDataEdit(invoiceId, { ...data, items: [{ ...data.items[0], price: 777, sum: 777 }] });
  });
  await page.goto(url);
  await page.locator('#item-card-0').waitFor();
  await page.locator('#item-card-0 .price-input').fill('120');
  await page.locator('.inline-save-btn').click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#item-card-0 .price-input')?.value === '777', undefined, { timeout: 5000 });
  await unlocked();
  assert.equal(questions.length, 1);
  assert.match(questions[0], /на сервере уже другая/);
  assert.equal(repo.getInvoiceData(invoiceId)!.items[0].price, 777);
});

test('Playwright: hanging merge, decline and restore release the screen and show the real state', async t => {
  const { workflow, page, invoiceId, save, unlocked, message, url } = await openHangingInvoice(t, 30000);
  const source = save(2);
  await page.route(/\/(merge|reject|restore)$/, route => {
    const action = route.request().url().split('/').at(-1);
    if (action === 'merge') workflow.mergeInvoices(invoiceId, source);
    if (action === 'reject') workflow.rejectInvoice(invoiceId);
    if (action === 'restore') workflow.restoreInvoice(invoiceId);
  });
  await page.goto(url);
  await page.locator('#btn-merge-toggle').click();
  await page.evaluate(() => { void (window as any).applyMergeInvoice(); });
  await message.filter({ hasText: 'накладная обновилась' }).waitFor({ timeout: 5000 });
  await unlocked();
  const badge = page.locator('#status-badge');
  await page.evaluate(() => { void (window as any).rejectCurrentInvoice(); });
  await badge.filter({ hasText: 'Отклонена' }).waitFor({ timeout: 5000 });
  await unlocked();
  await page.evaluate(() => { void (window as any).restoreCurrentInvoice(); });
  await badge.filter({ hasText: 'Черновик' }).waitFor({ timeout: 5000 });
  await unlocked();
});

test('Playwright: a hanging send to iiko releases the screen, tells the status and never makes a second draft', async t => {
  const { repo, iiko, workflow, page, invoiceId, unlocked, message, url } = await openHangingInvoice(t, 180000);
  let finish = () => {};
  const slow = new Promise<void>(resolve => { finish = resolve; });
  const createDraft = iiko.createDraft.bind(iiko);
  iiko.createDraft = async draft => { await slow; return createDraft(draft); };
  let sending: Promise<unknown> | undefined;
  await page.route(`**/api/invoice/${invoiceId}/confirm`, route => {
    if (sending) return route.fallback();
    sending = workflow.confirmAndSync(invoiceId);
  });
  await page.goto(url);
  await page.locator('#review-all:not([disabled])').click();
  await page.locator('#send-iiko:not([disabled])').click();
  await message.filter({ hasText: 'отправка может ещё идти' }).waitFor({ timeout: 5000 });
  await unlocked();
  const badge = page.locator('#status-badge');
  assert.match((await badge.textContent())!, /iiko/);
  assert.equal(await page.locator('#send-iiko').isEnabled(), false);

  finish();
  await sending;
  await page.reload();
  await badge.filter({ hasText: 'Создана в iiko' }).waitFor({ timeout: 5000 });
  assert.equal(iiko.drafts.length, 1);
  assert.equal(repo.getInvoice(invoiceId)!.invoice.status, 'synced');
});

test('Playwright: a send whose answer is lost after the draft was made says that the draft exists', async t => {
  const { iiko, workflow, page, invoiceId, message, url } = await openHangingInvoice(t, 180000);
  await page.route(`**/api/invoice/${invoiceId}/confirm`, async () => { await workflow.confirmAndSync(invoiceId); });
  await page.goto(url);
  await page.locator('#review-all:not([disabled])').click();
  await page.locator('#send-iiko:not([disabled])').click();
  await message.filter({ hasText: 'черновик в iiko создан' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('#status-badge').textContent(), 'Создана в iiko');
  assert.equal(iiko.drafts.length, 1);
});

test('Playwright: a hanging rewrite of a sent draft releases the screen and keeps the edits', async t => {
  const { iiko, page, invoiceId, url } = await openSentInvoice(t, 'playwright-rewrite-hangs');
  await page.addInitScript('{ const timeout = AbortSignal.timeout; AbortSignal.timeout = ms => timeout.call(AbortSignal, ms === 180000 ? 500 : ms); }');
  page.on('dialog', dialog => dialog.accept());
  await page.route(`**/api/invoice/${invoiceId}/iiko`, route => route.request().method() === 'POST' ? undefined : route.fallback());
  await page.goto(url);
  await page.locator('#iiko-state', { hasText: 'совпадает' }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Изменить накладную' }).click();
  await page.locator('#item-card-0 .stepper-input').fill('3');
  await page.getByRole('button', { name: 'Обновить черновик в iiko' }).click();
  await page.locator('#iiko-error', { hasText: 'Не удалось получить ответ' }).waitFor({ timeout: 5000 });
  await page.waitForFunction(() => !(document.querySelector('.container') as HTMLElement).inert, undefined, { timeout: 5000 });
  assert.equal(await page.locator('#item-card-0 .stepper-input').inputValue(), '3');
  assert.equal([...iiko.documents.values()][0].lines[0].qty, 2);
});

test('Playwright: a hanging recognition releases the screen, keeps the edits and never replaces them silently', async t => {
  const { repo, page, invoiceId, questions, unlocked, message, url } = await openHangingInvoice(t, 180000);
  await page.route(`**/api/invoice/${invoiceId}/reprocess`, () => undefined);
  await page.goto(url);
  await page.locator('#item-card-0 .price-input').fill('120');
  await page.evaluate(() => { void (window as any).reprocessInvoicePhoto(); });
  await message.filter({ hasText: 'распознавание может ещё идти' }).waitFor({ timeout: 5000 });
  await unlocked();
  assert.equal(await page.locator('#item-card-0 .price-input').inputValue(), '120');
  assert.equal(questions.length, 1);

  // The recognition ends after all: the edits on the screen meet a changed invoice
  const data = repo.getInvoiceData(invoiceId)!;
  repo.updateInvoiceData(invoiceId, { ...data, items: [{ ...data.items[0], name: 'Морковь' }] });
  await page.locator('.inline-save-btn').click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('.item-name-input')?.value === 'Морковь', undefined, { timeout: 5000 });
  assert.match(questions[1], /Загрузить свежую версию/);
});

test('Playwright: a recognition that ended without an answer shows its lines', async t => {
  const { repo, page, invoiceId, unlocked, message, url } = await openHangingInvoice(t, 180000);
  await page.route(`**/api/invoice/${invoiceId}/reprocess`, () => {
    const data = repo.getInvoiceData(invoiceId)!;
    repo.updateInvoiceData(invoiceId, { ...data, items: [{ ...data.items[0], name: 'Морковь' }] });
  });
  await page.goto(url);
  await page.locator('#item-card-0').waitFor();
  await page.evaluate(() => { void (window as any).reprocessInvoicePhoto(); });
  await message.filter({ hasText: 'накладная обновилась' }).waitFor({ timeout: 5000 });
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('.item-name-input')?.value === 'Морковь', undefined, { timeout: 5000 });
  await unlocked();
});

/** An invoice whose send iiko never confirmed, although its draft 0961 exists. */
async function openUnconfirmedSend(t: import('node:test').TestContext) {
  const opened = await openHangingInvoice(t, 90000);
  const { repo, iiko, workflow, invoiceId } = opened;
  const createDraft = iiko.createDraft.bind(iiko);
  iiko.createDraft = async draft => {
    iiko.documents.set('lost', { id: 'lost', number: '0961', status: 'DRAFT', editable: true, ...iiko.contentOf(draft) });
    return { success: false, message: 'Нет ответа', requiresReview: true };
  };
  await workflow.confirmAndSync(invoiceId);
  iiko.createDraft = createDraft;
  return { ...opened, badge: opened.page.locator('#status-badge'), token: repo.getInvoice(invoiceId)!.invoice.iiko_attempt_token! };
}

test('Playwright: a hanging draft search releases the screen and can be repeated', async t => {
  const { page, invoiceId, unlocked, message, url, badge } = await openUnconfirmedSend(t);
  let hanging = true;
  await page.route(`**/api/invoice/${invoiceId}/draft-check`, route => hanging ? undefined : route.fallback());
  await page.goto(url);
  await page.getByRole('button', { name: 'Найти черновик в iiko' }).click();
  await message.filter({ hasText: 'Ответа пока нет' }).waitFor({ timeout: 5000 });
  await unlocked();
  assert.equal(await badge.textContent(), 'Проверьте в iikoWeb');
  hanging = false;
  await page.locator('#draft-find').click();
  await page.getByRole('button', { name: 'Это он, №0961' }).waitFor({ timeout: 5000 });
});

test('Playwright: a draft check done without an answer says what the server has', async t => {
  const { workflow, page, invoiceId, unlocked, message, url, badge, token } = await openUnconfirmedSend(t);
  await page.route(`**/api/invoice/${invoiceId}/draft-check`, async route => {
    const { action, number } = route.request().postDataJSON();
    if (action === 'find') await workflow.draftSearch.run(invoiceId);
    if (action === 'link') await workflow.linkFoundDraft(invoiceId, token, number);
  });
  await page.goto(url);
  await page.getByRole('button', { name: 'Найти черновик в iiko' }).click();
  const link = page.getByRole('button', { name: 'Это он, №0961' });
  await link.waitFor({ timeout: 5000 });
  await unlocked();
  await link.click();
  await message.filter({ hasText: 'черновик записан за накладной' }).waitFor({ timeout: 5000 });
  assert.equal(await badge.textContent(), 'Создана в iiko');
});

test('Playwright: an invoice returned to work without an answer says so', async t => {
  const { workflow, page, invoiceId, unlocked, message, url, badge, token } = await openUnconfirmedSend(t);
  await page.route(`**/api/invoice/${invoiceId}/draft-check`, () => { workflow.allowIikoRetry(invoiceId, token); });
  await page.goto(url);
  await page.locator('#draft-absent').click();
  await message.filter({ hasText: 'накладная снова в работе' }).waitFor({ timeout: 5000 });
  await unlocked();
  assert.equal(await badge.textContent(), 'Черновик');
});

test('Playwright: a line bound to a product renamed in iiko stays matched and takes the new name', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [
      { id: 'goods-hoz', name: '|Т| Хоз нужды', type: 'GOODS', unit: 'шт' },
      { id: 'goods-tom', name: '|Т| Помидор', type: 'GOODS', unit: 'кг' }
    ]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '29.11.2026', supplier: 'ИП Оздоев (Пчелка)', warehouse: 'household', total_written: 300,
    items: [{ name: 'Губки металлические', qty: 3, price: 100, sum: 300, unit: 'шт', warehouse: 'household',
      iiko_product_name: '|Т| Хоз нужны', iiko_product_id: 'goods-hoz' }]
  });

  const context = await browser.newContext();
  try {
    const page = await openLocalPage(context, workflow);
    await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#iiko-badge-0.matched');
    assert.match(await page.locator('#iiko-badge-0').innerText(), /Хоз нужды/);

    await page.evaluate(() => (window as any).saveInvoice());
    await page.waitForFunction(() => document.getElementById('toast')?.classList.contains('show'));
    const saved = repo.getInvoiceData(invoiceId)?.items[0];
    assert.equal(saved?.iiko_product_id, 'goods-hoz');
    assert.equal(saved?.iiko_product_name, '|Т| Хоз нужды');

    // Typing another name must never fall back to the product the line had before
    await page.evaluate(() => (window as any).applyIikoMapping(0, 'Чего нет в iiko'));
    assert.equal(await page.locator('#iiko-badge-0.matched').count(), 0);
  } finally {
    await context.close();
  }
});
