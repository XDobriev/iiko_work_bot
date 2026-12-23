import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository, normalizeName } from '../src/db/invoices.repo.js';
import { InvoiceData } from '../src/types/index.js';

const TEST_DB_PATH = './data/test_unit_repo.db';

function setupRepo(): InvoicesRepository {
  if (fs.existsSync(TEST_DB_PATH)) {
    try { fs.unlinkSync(TEST_DB_PATH); } catch {}
  }
  const db = getDatabase(TEST_DB_PATH);
  return new InvoicesRepository(db);
}

test('upgrading an existing SQLite file keeps invoices and persists review tokens across reopen', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beyni-db-upgrade-'));
  const dbPath = path.join(dir, 'legacy.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const oldDb = getDatabase(dbPath);
  const invoice: InvoiceData = {
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 99, sum: 99 }]
  };
  const { invoiceId } = new InvoicesRepository(oldDb).saveInvoice(invoice);
  const { invoiceId: partial } = new InvoicesRepository(oldDb).saveInvoice(invoice);
  oldDb.prepare('UPDATE invoices SET raw_json = NULL WHERE id = ?').run(invoiceId);
  oldDb.prepare("UPDATE invoices SET status = 'synced', iiko_document_id = ? WHERE id = ?")
    .run('🍽 Кухня: 0011 (Хоз склад: результат не подтверждён), проверьте №0022', partial);
  oldDb.exec(`DROP INDEX idx_invoices_telegram_input;
    ALTER TABLE invoices DROP COLUMN iiko_attempt_token;
    ALTER TABLE invoices DROP COLUMN iiko_kitchen_document;
    ALTER TABLE invoices DROP COLUMN recognition_source;`);
  oldDb.close();

  const upgraded = getDatabase(dbPath);
  const repo = new InvoicesRepository(upgraded);
  assert.equal(repo.getInvoiceData(invoiceId)?.supplier, 'Ферма');
  const restoredPartial = repo.getInvoice(partial)?.invoice;
  assert.equal(restoredPartial?.status, 'needs_review');
  assert.equal(restoredPartial?.iiko_kitchen_document, '0011');
  assert.equal(restoredPartial?.iiko_document_id, '0022');
  assert.ok(restoredPartial?.iiko_attempt_token);
  const token = repo.reserveForIiko(invoiceId, null);
  assert.ok(token);
  upgraded.close();

  const reopened = getDatabase(dbPath);
  try {
    const restored = new InvoicesRepository(reopened);
    assert.equal(restored.getInvoice(invoiceId)?.invoice.iiko_attempt_token, token);
    assert.equal(restored.getInvoice(partial)?.invoice.iiko_attempt_token, restoredPartial.iiko_attempt_token);
    assert.equal(restored.allowIikoRetry(invoiceId, token), true);
    assert.equal(restored.getInvoice(invoiceId)?.invoice.status, 'pending');
    assert.equal(restored.getInvoiceData(invoiceId)?.items[0].sum, 99);
  } finally {
    reopened.close();
  }
});

test('daily report splits mixed invoices by line warehouse and preserves kopecks', () => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const { invoiceId } = repo.saveInvoice({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [
      { name: 'Лук', qty: 1, price: 100.25, sum: 100.25 },
      { name: 'Перчатки', qty: 1, price: 35.40, sum: 35.40 }
    ]
  });
  // Rows written before the warehouse column was introduced have no explicit warehouse.
  db.prepare("UPDATE invoice_items SET warehouse = NULL WHERE name = 'Перчатки'").run();
  db.prepare("UPDATE invoices SET created_at = '2026-12-09 10:00:00' WHERE id = ?").run(invoiceId);
  const rejected = repo.saveInvoice({
    date: '2026-12-08', supplier: 'Отклонённая поставка', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 10, sum: 10 }]
  });
  repo.updateInvoiceStatus(rejected.invoiceId, 'rejected');

  assert.deepEqual(repo.getDailyStats('2026-12-08'), {
    date: '2026-12-08',
    totalInvoices: 1,
    totalSpend: 135.65,
    kitchenSpend: 100.25,
    householdSpend: 35.4,
    sentCount: 0,
    openCount: 1,
    reviewCount: 0,
    supplierCount: 1,
    suppliers: [{ supplier: 'Ферма', count: 1, total: 135.65 }]
  });
});

test('daily report accepts short Russian dates and changes day at midnight in Moscow', t => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const invoice: InvoiceData = {
    date: '8.2.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100 }]
  };
  const first = repo.saveInvoice(invoice).invoiceId;
  const beforeMidnight = repo.saveInvoice({ ...invoice, date: '', supplier: 'Перед полуночью' }).invoiceId;
  const afterMidnight = repo.saveInvoice({ ...invoice, date: '', supplier: 'После полуночи' }).invoiceId;
  const setTime = db.prepare("UPDATE invoices SET created_at = datetime(?, 'localtime') WHERE id = ?");
  setTime.run('2026-02-07T10:00:00Z', first);
  setTime.run('2026-02-08T20:59:00Z', beforeMidnight);
  setTime.run('2026-02-08T21:01:00Z', afterMidnight);
  db.prepare("UPDATE invoices SET date = '' WHERE id IN (?, ?)").run(beforeMidnight, afterMidnight);

  assert.deepEqual(repo.getDailyStats('2026-02-08').suppliers.map(supplier => supplier.supplier).sort(), ['Перед полуночью', 'Ферма']);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-08T21:30:00Z') });
  assert.equal(repo.getDailyStats().date, '2026-02-09');
  assert.equal(repo.getDailyStats().totalInvoices, 1);
});

test('CSV export includes every line of the selected invoices and uses line warehouses', () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const invoice: InvoiceData = {
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [
      { name: 'Лук', qty: 1.25, price: 100.2, sum: 125.25, unit: 'кг', warehouse: 'kitchen' },
      { name: 'Перчатки', qty: 1, price: 35.40, sum: 35.40, warehouse: 'household' }
    ]
  };
  repo.saveInvoice({ ...invoice, supplier: 'Старая поставка' });
  const { invoiceId } = repo.saveInvoice(invoice);
  const [, ...rows] = repo.exportCsv(1).split('\r\n');

  assert.deepEqual(rows, [
    `${invoiceId};"08.12.2026";"Ферма";Кухня;В работе;;"Лук";1,25;"кг";100,2;125,25`,
    `${invoiceId};"08.12.2026";"Ферма";Хоз склад;В работе;;"Перчатки";1;"";35,4;35,4`
  ]);
});

test('CSV export leaves rejected invoices out and does not let them use up the limit', () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const invoice: InvoiceData = { date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 100, sum: 100 }] };
  const { invoiceId } = repo.saveInvoice(invoice);
  repo.updateInvoiceStatus(invoiceId, 'synced', '0901');
  repo.updateInvoiceStatus(repo.saveInvoice(invoice).invoiceId, 'rejected');
  const [, ...rows] = repo.exportCsv(1).split('\r\n');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].startsWith(`${invoiceId};`) && rows[0].includes(';Создана в iiko;'), rows[0]);
});

test('CSV export treats spreadsheet formulas in supplier and product names as text', () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  repo.saveInvoice({
    date: '08.12.2026', supplier: '  =1+1', warehouse: 'kitchen', total_written: null,
    items: [{ name: '@Название "упаковки"; 5 шт', qty: 1, price: 4, sum: 4 }]
  });
  const data = repo.exportCsv();
  assert.ok(data.includes(`;"'  =1+1";`));
  assert.ok(data.includes(`;"'@Название ""упаковки""; 5 шт";`));
});

test('normalizeName cleans punctuation, case and whitespace', () => {
  assert.strictEqual(normalizeName('  «Говядина» (мякоть), 1 кат.!  '), 'говядина мякоть 1 кат');
  assert.strictEqual(normalizeName('Сыр "Сулугуни" 45%'), 'сыр сулугуни 45%');
  assert.strictEqual(normalizeName('Свёкла свежая'), 'свекла свежая');
});

test('InvoicesRepository saves and retrieves typed domain record', () => {
  const repo = setupRepo();

  const invoiceData: InvoiceData = {
    date: '10.11.2026',
    supplier: 'Мясной Мир',
    warehouse: 'kitchen',
    items: [
      { name: 'Говядина мякоть', qty: 10, price: 650, sum: 6500, unit: 'кг' },
      { name: 'Баранина', qty: 5, price: 700, sum: 3500, unit: 'кг' }
    ],
    total_written: 10000
  };

  const { invoiceId, totalCalculated } = repo.saveInvoice(invoiceData, { userId: 12345 });
  assert.ok(invoiceId > 0);
  assert.strictEqual(totalCalculated, 10000);

  // Retrieve typed domain model
  const domain = repo.getInvoice(invoiceId);
  assert.ok(domain);
  assert.strictEqual(domain.data.supplier, 'Мясной Мир');
  assert.strictEqual(domain.data.date, '10.11.2026');
  assert.strictEqual(domain.data.warehouse, 'kitchen');
  assert.strictEqual(domain.data.items.length, 2);
  assert.strictEqual(domain.data.items[0].name, 'Говядина мякоть');
  assert.strictEqual(domain.data.items[0].qty, 10);
  assert.strictEqual(domain.data.items[0].price, 650);
  assert.strictEqual(domain.data.items[0].unit, 'кг');
  assert.strictEqual(domain.invoice.id, invoiceId);
  assert.strictEqual(domain.invoice.total_calculated, 10000);
});

test('InvoicesRepository enhanced duplicate detection handles identical vs distinct same-day deliveries', () => {
  const repo = setupRepo();

  const invoice1: InvoiceData = {
    date: '15.11.2026',
    supplier: 'Овощной Рай',
    warehouse: 'kitchen',
    items: [
      { name: 'Картофель', qty: 100, price: 35, sum: 3500, unit: 'кг' },
      { name: 'Морковь', qty: 30, price: 40, sum: 1200, unit: 'кг' }
    ],
    total_written: 4700
  };
  const { invoiceId: savedId } = repo.saveInvoice(invoice1);

  // 1. Same supplier, same date, identical total and composition -> DUPLICATE!
  const dupCheck1 = repo.checkDuplicate(invoice1);
  assert.strictEqual(dupCheck1.isDuplicate, true);

  // 2. Same supplier, same date, but completely different delivery (e.g. evening greens order, 800 руб) -> NOT A DUPLICATE!
  const eveningInvoice: InvoiceData = {
    date: '15.11.2026',
    supplier: 'Овощной Рай',
    warehouse: 'kitchen',
    items: [
      { name: 'Укроп свежий', qty: 5, price: 100, sum: 500, unit: 'уп' },
      { name: 'Петрушка', qty: 3, price: 100, sum: 300, unit: 'уп' }
    ],
    total_written: 800
  };
  const dupCheck2 = repo.checkDuplicate(eveningInvoice);
  assert.strictEqual(dupCheck2.isDuplicate, false);

  // 3. Re-upload of same invoice with same total and matching items -> DUPLICATE!
  const reuploadWithMissingDate: InvoiceData = {
    date: '16.11.2026',
    supplier: 'Овощной Рай',
    warehouse: 'kitchen',
    items: [
      { name: 'Картофель', qty: 100, price: 35, sum: 3500, unit: 'кг' },
      { name: 'Морковь', qty: 30, price: 40, sum: 1200, unit: 'кг' }
    ],
    total_written: 4700
  };
  const dupCheck3 = repo.checkDuplicate(reuploadWithMissingDate);
  assert.strictEqual(dupCheck3.isDuplicate, true);

  // 4. Same supplier, same date, SAME TOTAL (4700 руб), but completely different items (e.g. Tomatoes + Cucumbers) -> NOT A DUPLICATE!
  const sameTotalDifferentItems: InvoiceData = {
    date: '15.11.2026',
    supplier: 'Овощной Рай',
    warehouse: 'kitchen',
    items: [
      { name: 'Томаты черри', qty: 20, price: 200, sum: 4000, unit: 'кг' },
      { name: 'Огурцы гладкие', qty: 7, price: 100, sum: 700, unit: 'кг' }
    ],
    total_written: 4700
  };
  const dupCheck4 = repo.checkDuplicate(sameTotalDifferentItems);
  assert.strictEqual(dupCheck4.isDuplicate, false, 'Same total with completely different items must not be flagged as duplicate');

  // 5. Cyrillic case insensitivity: 'овощной рай' vs 'Овощной Рай'
  const lowercaseSupplierInvoice: InvoiceData = {
    date: '15.11.2026',
    supplier: '«овощной рай»',
    warehouse: 'kitchen',
    items: [
      { name: 'Картофель', qty: 100, price: 35, sum: 3500, unit: 'кг' },
      { name: 'Морковь', qty: 30, price: 40, sum: 1200, unit: 'кг' }
    ],
    total_written: 4700
  };
  const dupCheck5 = repo.checkDuplicate(lowercaseSupplierInvoice);
  assert.strictEqual(dupCheck5.isDuplicate, true, 'Different casing of supplier name must still detect duplicate');

  // 6. Self-exclusion during edit: invoice must NOT be flagged as duplicate of itself
  const selfCheck = repo.checkDuplicate(invoice1, 'beyni', savedId);
  assert.strictEqual(selfCheck.isDuplicate, false, 'Invoice being edited must not match itself as a duplicate');

  const differentSpellingOfSameDay = {
    ...invoice1,
    date: '2026-11-15',
    items: [{ ...invoice1.items[0], price: 37, sum: 3700 }, invoice1.items[1]],
    total_written: 4900
  };
  assert.equal(repo.checkDuplicate(differentSpellingOfSameDay).duplicateInvoiceId, savedId);
  assert.equal(repo.checkDuplicate({ ...invoice1, date: '22.11.2026' }).isDuplicate, false);
  for (let i = 0; i < 51; i++) {
    repo.saveInvoice({ ...invoice1, supplier: `Поставщик ${i}`, date: '20.12.2026' });
  }
  assert.equal(repo.checkDuplicate(invoice1).duplicateInvoiceId, savedId);
});

test('InvoicesRepository persists and retrieves product mappings', () => {
  const repo = setupRepo();

  // Save mapping
  repo.saveProductMapping('говядина', 'Говядина б/к мякоть охл', 'guid-beef-123');

  // Find mapping
  const found = repo.findProductMapping('Говядина');
  assert.ok(found);
  assert.strictEqual(found.iikoProductName, 'Говядина б/к мякоть охл');
  assert.strictEqual(found.iikoProductId, 'guid-beef-123');

  // List all mappings
  const all = repo.getAllProductMappings();
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].raw_name, 'говядина');

  // Update existing mapping (UPSERT)
  repo.saveProductMapping('говядина', 'Говядина вырезка охл', 'guid-beef-456');
  const updated = repo.findProductMapping('говядина');
  assert.strictEqual(updated?.iikoProductName, 'Говядина вырезка охл');
  assert.strictEqual(updated?.iikoProductId, 'guid-beef-456');

  // Delete mapping
  const deleted = repo.deleteProductMapping('говядина');
  assert.strictEqual(deleted, true);
  assert.strictEqual(repo.findProductMapping('говядина'), null);
});

test('InvoicesRepository detects price trends, anomalies, and packaging changes', () => {
  const repo = setupRepo();

  // Past invoice #1
  repo.saveInvoice({
    date: '01.11.2026',
    supplier: 'Ферма',
    warehouse: 'kitchen',
    total_written: null,
    items: [
      { name: 'Молоко 3.2%', qty: 20, price: 80, sum: 1600, unit: 'л' },
      { name: 'Сыр Гауда', qty: 10, price: 600, sum: 6000, unit: 'кг' },
      { name: 'Оливки', qty: 5, price: 150, sum: 750, unit: 'бан' }
    ]
  });

  // New invoice
  const comp = repo.compareWithHistory({
    date: '08.11.2026',
    supplier: 'Ферма',
    warehouse: 'kitchen',
    items: [
      // 1. Price increase: 80 -> 90 (+10 / +12.5%)
      { name: 'Молоко 3.2%', qty: 20, price: 90, sum: 1800, unit: 'л' },
      // 2. Price anti-shock anomaly: 600 -> 1200 (+100%)
      { name: 'Сыр Гауда', qty: 5, price: 1200, sum: 6000, unit: 'кг' },
      // 3. Packaging unit change: was 'бан', now 'кг'
      { name: 'Оливки', qty: 2, price: 150, sum: 300, unit: 'кг' },
      // 4. Brand new item
      { name: 'Масло сливочное', qty: 4, price: 250, sum: 1000, unit: 'уп' }
    ],
    total_written: 9100
  });

  // Check milk
  const milkComp = comp.priceComparisons.find(c => c.name === 'Молоко 3.2%');
  assert.ok(milkComp);
  assert.strictEqual(milkComp.trend, 'up');
  assert.strictEqual(milkComp.deltaRub, 10);
  assert.strictEqual(milkComp.deltaPercent, 12.5);
  assert.strictEqual(milkComp.isAnomaly, false);

  // Check cheese: anomaly > 70%
  const cheeseComp = comp.priceComparisons.find(c => c.name === 'Сыр Гауда');
  assert.ok(cheeseComp);
  assert.strictEqual(cheeseComp.isAnomaly, true);
  assert.match(cheeseComp.anomalyMessage || '', /Аномальное изменение цены/);

  // Check olives: packaging change
  const olivesComp = comp.priceComparisons.find(c => c.name === 'Оливки');
  assert.ok(olivesComp);
  assert.strictEqual(olivesComp.isAnomaly, true);
  assert.match(olivesComp.anomalyMessage || '', /Изменилась единица измерения/);

  // Check butter: new
  const butterComp = comp.priceComparisons.find(c => c.name === 'Масло сливочное');
  assert.ok(butterComp);
  assert.strictEqual(butterComp.trend, 'new');
});

test('InvoicesRepository persists and manages bot edit sessions', () => {
  const repo = setupRepo();

  // Initially no session
  assert.strictEqual(repo.editSessions.get(999), null);

  // Save session
  repo.editSessions.save(999, {
    invoiceId: 10,
    cardMessageId: 200,
    chatId: -10012345,
    editPromptMessageId: 201
  });

  const session = repo.editSessions.get(999);
  assert.ok(session);
  assert.strictEqual(session.invoiceId, 10);
  assert.strictEqual(session.cardMessageId, 200);
  assert.strictEqual(session.chatId, -10012345);
  assert.strictEqual(session.editPromptMessageId, 201);

  // Update session
  repo.editSessions.save(999, {
    invoiceId: 11,
    cardMessageId: 300,
    chatId: -10012345
  });
  const updated = repo.editSessions.get(999);
  assert.strictEqual(updated?.invoiceId, 11);
  assert.strictEqual(updated?.cardMessageId, 300);

  // Delete session
  const deleted = repo.editSessions.delete(999);
  assert.strictEqual(deleted, true);
  assert.strictEqual(repo.editSessions.get(999), null);
});

test('InvoicesRepository: the unmatched counter respects mappings learned after the invoice was saved', () => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const save = (...items: Array<Partial<InvoiceData['items'][number]> & { name: string }>) => repo.saveInvoice({
    date: '16.11.2026', supplier: 'ООО Ферма', warehouse: 'kitchen', total_written: null,
    items: items.map(item => ({ qty: 1, price: 100, sum: 100, unit: 'кг', ...item }))
  }).invoiceId;
  const learned = save({ name: 'соль пов. каменная' });
  const mixed = save({ name: 'Соль пов. каменная' }, { name: 'Неизвестный корень' });
  const doubtful = save({ name: 'Соль пов. каменная', ocr_uncertain_fields: ['name'] });
  const count = (id: number) => repo.getRecentInvoicesWithData().find(invoice => invoice.id === id)?.unmatchedCount;
  assert.deepEqual([learned, mixed, doubtful].map(count), [1, 2, 1]);

  repo.saveProductMapping('Соль пов. каменная', 'Соль', 'salt');
  assert.deepEqual([learned, mixed, doubtful].map(count), [0, 1, 1]);
  assert.equal('rawJson' in repo.getRecentInvoicesWithData()[0], false);

  repo.deleteProductMapping('Соль пов. каменная');
  assert.deepEqual([learned, mixed, doubtful].map(count), [1, 2, 1]);
  db.close();
});
