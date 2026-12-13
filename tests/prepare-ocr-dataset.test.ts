import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { GeminiInvoiceRecognizer } from '../src/gemini/recognizer.js';
import { prepareOcrDataset } from '../src/scripts/prepare-ocr-dataset.js';
import type { InvoiceData, InvoiceStatus } from '../src/types/index.js';

const fixture: InvoiceData = {
  date: '2026-12-08', supplier: 'Ферма', warehouse: 'kitchen', total_written: 240,
  notes: 'Служебное примечание', model_used: 'baseline-model',
  items: [{ name: 'Лук', unit: 'кг', qty: 2, price: 120, sum: 240, warehouse: 'kitchen', iiko_product_id: 'internal-id' }]
};

function jpegVariant(tag: string): Buffer {
  const image = fs.readFileSync(path.resolve('assets', 'beyni_avatar_primary.jpg'));
  const comment = Buffer.from(tag);
  const marker = Buffer.from([0xff, 0xfe, 0, comment.length + 2]);
  return Buffer.concat([image.subarray(0, 2), marker, comment, image.subarray(2)]);
}

test('prepares approved OCR labels and an invoice-level holdout without touching the source database', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-ocr-dataset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'invoices.db');
  const db = getDatabase(dbPath);
  const repo = new InvoicesRepository(db);
  const photos = path.join(dir, 'photos');

  function add(data: InvoiceData, bytes?: Buffer, status: InvoiceStatus = 'synced', document = '0012', photoSource = true) {
    const { invoiceId } = repo.saveInvoice(data, photoSource ? {
      recognitionSource: { supplier: 'Фирма', items: [{ name: 'Лукк', unit: 'кг', qty: 2, price: 120 }] }
    } : {});
    repo.updateInvoiceStatus(invoiceId, status, document);
    if (bytes) fs.writeFileSync(path.join(photos, `${invoiceId}.jpg`), bytes);
  }

  const first = jpegVariant('first');
  add(fixture, first);
  add(fixture, jpegVariant('same invoice with another photo'));
  add(fixture, first);
  add({ ...fixture, date: '09.12.2026', items: [{
    ...fixture.items[0], package_conversion: {
      supplier: 'Ферма', productId: 'internal-id', sourceQty: 1, sourceUnit: 'уп', unitsPerPackage: 2, targetUnit: 'кг'
    }
  }] }, jpegVariant('another invoice'));
  const ambiguous = jpegVariant('same photo with conflicting labels');
  add({ ...fixture, date: '10.12.2026' }, ambiguous);
  add({ ...fixture, date: '10.12.2026', supplier: 'Другой поставщик' }, ambiguous);
  add(fixture, jpegVariant('pending'), 'pending');
  add(fixture, jpegVariant('manual review'), 'needs_review');
  add(fixture, jpegVariant('mock'), 'synced', 'MOCK-0001');
  add(fixture, jpegVariant('legacy partial'), 'synced', '🍽 Кухня: 0011 (Хоз склад: ошибка)');
  add(fixture, jpegVariant('no photo source'), 'synced', '0013', false);
  add(fixture);
  add(fixture, Buffer.from('not a photo'));
  add({ ...fixture, date: '32.12.2026' }, jpegVariant('invalid date'));
  const other = repo.saveInvoice(fixture, { restaurantId: 'other', photoFileId: 'telegram-other-restaurant' });
  repo.updateInvoiceStatus(other.invoiceId, 'synced', '0014');
  fs.writeFileSync(path.join(photos, `${other.invoiceId}.jpg`), jpegVariant('another restaurant'));
  db.close();
  const sourceBefore = fs.readFileSync(dbPath);

  const outDir = path.join(dir, 'dataset');
  const summary = prepareOcrDataset({ dbPath, outDir, gcsPrefix: 'gs://private-invoices/ocr/' });
  assert.equal(summary.approvedInvoices, 9);
  assert.equal(summary.missingOrInvalidPhotos, 2);
  assert.equal(summary.invalidLabels, 1);
  assert.equal(summary.duplicatePhotos, 1);
  assert.equal(summary.conflictingPhotos, 1);
  assert.equal(summary.train + summary.validation, 3);
  assert.equal(summary.invoiceGroups, 2);
  assert.ok(summary.train && summary.validation);
  assert.equal(prepareOcrDataset({ dbPath, restaurantId: 'other' }).train, 1);
  assert.deepEqual(fs.readFileSync(dbPath), sourceBefore);

  const manifest = fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8');
  assert.deepEqual(JSON.parse(manifest), summary);
  const readRows = (file: string): Array<{ image: string; invoiceGroup: string; expected: InvoiceData; baseline?: unknown }> =>
    fs.readFileSync(path.join(outDir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const train = readRows('train.jsonl');
  const validation = readRows('validation.jsonl');
  assert.ok(train.every(row => validation.every(heldOut => row.invoiceGroup !== heldOut.invoiceGroup)));
  const rows = [...train, ...validation];
  const firstInvoice = rows.filter(row => row.expected.date === '08.12.2026');
  assert.equal(firstInvoice.length, 2);
  assert.equal(firstInvoice[0].invoiceGroup, firstInvoice[1].invoiceGroup);
  assert.deepEqual(firstInvoice[0].expected, {
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 240,
    items: [{ name: 'Лук', unit: 'кг', qty: 2, price: 120, sum: 240, warehouse: 'kitchen' }]
  });
  assert.deepEqual(firstInvoice[0].baseline, {
    supplier: 'Фирма', items: [{ name: 'Лукк', unit: 'кг', qty: 2, price: 120 }]
  });
  assert.deepEqual(rows.find(row => row.expected.date === '09.12.2026')?.expected.items, [
    { name: 'Лук', unit: 'уп', qty: 1, price: 240, sum: 240, warehouse: 'kitchen' }
  ]);
  assert.ok(rows.every(row => fs.existsSync(path.join(outDir, row.image))));
  const vertexTrain = fs.readFileSync(path.join(outDir, 'vertex-train.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(JSON.parse(vertexTrain[0]).contents, [
    { role: 'user', parts: [
      { text: GeminiInvoiceRecognizer.buildRecognitionPrompt() },
      { fileData: { mimeType: 'image/jpeg', fileUri: `gs://private-invoices/ocr/${train[0].image}` } }
    ] },
    { role: 'model', parts: [{ text: JSON.stringify(train[0].expected) }] }
  ]);
  assert.throws(() => prepareOcrDataset({ dbPath, outDir }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'), manifest);
});

test('exports a legacy confirmed photo without migrating SQLite and skips an empty restaurant', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-empty-ocr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'legacy.db');
  const db = getDatabase(dbPath);
  const repo = new InvoicesRepository(db);
  const { invoiceId } = repo.saveInvoice(fixture, { photoFileId: 'telegram-old-archive' });
  repo.updateInvoiceStatus(invoiceId, 'synced', '0042');
  fs.writeFileSync(path.join(dir, 'photos', `${invoiceId}.jpg`), jpegVariant('old archive'));
  db.exec('ALTER TABLE invoices DROP COLUMN recognition_source');
  db.close();
  const before = fs.readFileSync(dbPath);
  assert.equal(prepareOcrDataset({ dbPath }).train, 1);
  const outDir = path.join(dir, 'dataset');
  const stats = prepareOcrDataset({ dbPath, outDir, restaurantId: 'missing' });
  assert.equal(stats.approvedInvoices, 0);
  assert.equal(stats.train, 0);
  assert.equal(stats.validation, 0);
  assert.equal(fs.existsSync(outDir), false);
  assert.deepEqual(fs.readFileSync(dbPath), before);
});
