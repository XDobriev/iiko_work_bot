import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceMutationEngine } from '../src/workflow/mutation-engine.js';
import { HeadlessPresentationAdapter } from '../src/presentation/telegram-adapter.js';
import { InvoiceData } from '../src/types/index.js';
import type { InvoiceRecognizer } from '../src/gemini/recognizer.js';
import { invoiceTotal, normalizeInvoiceData } from '../src/workflow/invoice-rules.js';

function setupEngine(inFlight = false) {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  const presenter = new HeadlessPresentationAdapter();
  const mockRecognizer = {} as InvoiceRecognizer;

  const engine = new InvoiceMutationEngine({
    repo,
    recognizer: mockRecognizer,
    presenter,
    isSyncInProgress: () => inFlight,
    hasPhoto: () => false
  });

  return { db, repo, engine, presenter };
}

test('normalizeInvoiceData recalculates line sums and invoiceTotal sums them', () => {

  const rawData: InvoiceData = {
    date: '16.11.2026',
    supplier: 'Тест',
    warehouse: 'kitchen',
    items: [
      { name: 'Картофель', qty: 2.5, price: 40, sum: 0, warehouse: 'kitchen' },
      { name: 'Лук', qty: 10, price: 25, sum: 999, warehouse: 'kitchen' }
    ],
    total_written: null
  };

  const sanitized = normalizeInvoiceData(rawData);
  const total = invoiceTotal(sanitized);

  // 2.5 * 40 = 100, 10 * 25 = 250 -> total 350
  assert.equal(sanitized.items[0].sum, 100);
  assert.equal(sanitized.items[1].sum, 250);
  assert.equal(total, 350);
});

test('Telegram commands with an explicit line total preserve that total after saving', () => {
  const { repo, engine } = setupEngine();
  const { invoiceId } = repo.saveInvoice({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 1, price: 90, sum: 90 }]
  });
  assert.equal(engine.applyText(invoiceId, '1: 3 = 100').success, true);
  assert.equal(engine.applyText(invoiceId, '+ Картофель 7 = 23.45').success, true);
  assert.deepEqual(repo.getInvoiceData(invoiceId)?.items.map(item => item.sum), [100, 23.45]);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.total_calculated, 123.45);
});

test('normalized totals round half a kopeck up', () => {
  const data = normalizeInvoiceData({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Лук', qty: 0.29, price: 3.5, sum: 0 }]
  });
  assert.equal(data.items[0].sum, 1.02);
});

test('InvoiceMutationEngine blocks mutations when sync is in progress', () => {
  const { repo, engine } = setupEngine(true);

  const rawData: InvoiceData = {
    date: '16.11.2026',
    supplier: 'Тест',
    warehouse: 'kitchen',
    items: [{ name: 'Морковь', qty: 1, price: 30, sum: 30 }],
    total_written: null
  };
  const { invoiceId } = repo.saveInvoice(rawData);

  const resData = engine.applyData(invoiceId, rawData);
  assert.equal(resData.success, false);
  assert.match(resData.message, /отправляется в iiko/i);

  const resText = engine.applyText(invoiceId, '1 5 30');
  assert.equal(resText.success, false);
  assert.match(resText.message, /отправляется в iiko/i);

  const resDelete = engine.deleteItem(invoiceId, 0);
  assert.equal(resDelete.success, false);
  assert.match(resDelete.error || '', /отправляется в iiko/i);

  const resToggle = engine.toggleWarehouse(invoiceId);
  assert.equal(resToggle.success, false);
  assert.match(resToggle.error || '', /отправляется в iiko/i);

  const resUndo = engine.undo(invoiceId);
  assert.equal(resUndo.success, false);
  assert.match(resUndo.message, /отправляется в iiko/i);
});

test('InvoiceMutationEngine pushes snapshots and supports undo', () => {
  const { repo, engine } = setupEngine(false);

  const initialData: InvoiceData = {
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    items: [
      { name: 'Огурцы', qty: 5, price: 100, sum: 500, warehouse: 'kitchen' }
    ],
    total_written: null
  };
  const { invoiceId } = repo.saveInvoice(initialData);

  // Mutation 1: change quantity via text command
  const res1 = engine.applyText(invoiceId, '1 10 100');
  assert.equal(res1.success, true);
  assert.equal(res1.data?.items[0].qty, 10);
  assert.equal(res1.data?.items[0].sum, 1000);

  // Mutation 2: delete item
  const resDel = engine.deleteItem(invoiceId, 0);
  assert.equal(resDel.success, true);
  assert.equal(resDel.data?.items.length, 0);

  // Undo mutation 2 (restores 10 items)
  const undo1 = engine.undo(invoiceId);
  assert.equal(undo1.success, true);
  assert.equal(undo1.data?.items.length, 1);
  assert.equal(undo1.data?.items[0].qty, 10);

  // Undo mutation 1 (restores original 5 items)
  const undo2 = engine.undo(invoiceId);
  assert.equal(undo2.success, true);
  assert.equal(undo2.data?.items[0].qty, 5);

  // Undo 3: stack empty
  const undo3 = engine.undo(invoiceId);
  assert.equal(undo3.success, false);
  assert.match(undo3.message, /нет предыдущих/i);
});

test('InvoiceMutationEngine.deleteItem rejects invalid index and handles out-of-bounds', () => {
  const { repo, engine } = setupEngine(false);

  const initialData: InvoiceData = {
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    items: [{ name: 'Огурцы', qty: 5, price: 100, sum: 500 }],
    total_written: null
  };
  const { invoiceId } = repo.saveInvoice(initialData);

  const resNegative = engine.deleteItem(invoiceId, -1);
  assert.equal(resNegative.success, false);
  assert.match(resNegative.error || '', /некорректный индекс/i);

  const resOverflow = engine.deleteItem(invoiceId, 99);
  assert.equal(resOverflow.success, false);
  assert.match(resOverflow.error || '', /некорректный индекс/i);
});

test('InvoiceMutationEngine.toggleWarehouse switches warehouse and supports undo', () => {
  const { repo, engine } = setupEngine(false);

  const initialData: InvoiceData = {
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    total_written: null,
    items: [{ name: 'Мука', qty: 10, price: 50, sum: 500, warehouse: 'kitchen' }]
  };
  const { invoiceId } = repo.saveInvoice(initialData);

  const toggleRes = engine.toggleWarehouse(invoiceId);
  assert.equal(toggleRes.success, true);
  assert.equal(toggleRes.newWarehouse, 'household');
  assert.equal(toggleRes.data?.warehouse, 'household');

  // Undo toggle
  const undoRes = engine.undo(invoiceId);
  assert.equal(undoRes.success, true);
  assert.equal(undoRes.data?.warehouse, 'kitchen');
});

test('normalizeInvoiceData clamps negative values and classifies by keyword roots', () => {

  const data: InvoiceData = {
    date: '16.11.2026',
    supplier: 'Тест',
    warehouse: 'kitchen',
    total_written: null,
    items: [
      { name: 'Перчатки латексные', qty: -5, price: -100, sum: 0 },
      { name: 'Помидоры', qty: NaN as any, price: 50, sum: 0 }
    ]
  };

  const sanitized = normalizeInvoiceData(data);
  // Negative values clamped to 0
  assert.equal(sanitized.items[0].qty, 0);
  assert.equal(sanitized.items[0].price, 0);
  assert.equal(sanitized.items[0].sum, 0);
  // Перчатки auto-classified to household by Russian roots
  assert.equal(sanitized.items[0].warehouse, 'household');
  // NaN clamped to 0
  assert.equal(sanitized.items[1].qty, 0);
  assert.equal(sanitized.items[1].warehouse, 'kitchen');
});

test('InvoiceMutationEngine.applyVoice rejects no-op voice edits without pushing snapshots', async () => {
  const { repo, presenter } = setupEngine(false);

  const initialData: InvoiceData = {
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    total_written: null,
    items: [{ name: 'Картофель', qty: 10, price: 30, sum: 300 }]
  };
  const { invoiceId } = repo.saveInvoice(initialData);

  const mockRecognizer = {
    recognizeVoiceEdit: async () => ({
      data: JSON.parse(JSON.stringify(initialData)), // identical data, no changes
      summary: 'Ничего не изменилось'
    })
  } as unknown as InvoiceRecognizer;

  const engine = new InvoiceMutationEngine({
    repo,
    recognizer: mockRecognizer,
    presenter,
    isSyncInProgress: () => false,
    hasPhoto: () => false
  });

  const res = await engine.applyVoice(invoiceId, Buffer.from('silence'), 'audio/ogg');
  assert.equal(res.success, false);
  assert.match(res.message, /не применились к накладной/i);
  // Must NOT push snapshot on no-op voice edit
  assert.equal(repo.hasSnapshot(invoiceId), false);
});

test('notes survive an edit and a re-read from the database', () => {
  const { repo, engine } = setupEngine(false);
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    items: [{ name: 'Огурцы', qty: 5, price: 100, sum: 500 }],
    total_written: null,
    notes: 'Оплата наличными'
  });

  assert.equal(repo.getInvoice(invoiceId)?.data.notes, 'Оплата наличными');

  const res = engine.applyText(invoiceId, '1 6 100');
  assert.equal(res.success, true);
  assert.equal(repo.getInvoice(invoiceId)?.data.notes, 'Оплата наличными');
});

test('toggleWarehouse goes through normalization like every other edit', () => {
  const { repo, engine } = setupEngine(false);
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    items: [{ name: 'Мука', qty: 2, price: 50, sum: 999 }],
    total_written: null
  });

  const res = engine.toggleWarehouse(invoiceId);
  assert.equal(res.success, true);
  const stored = repo.getInvoice(invoiceId)!;
  assert.equal(stored.data.warehouse, 'household');
  assert.equal(stored.data.items[0].warehouse, 'household');
  assert.equal(stored.data.items[0].sum, 100, 'line sum recomputed on toggle');
  assert.equal(stored.invoice.total_calculated, 100);
});

test('commitEdit refuses a synced invoice inside the transaction and writes nothing', () => {
  const { repo } = setupEngine(false);
  const data: InvoiceData = {
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    items: [{ name: 'Огурцы', qty: 5, price: 100, sum: 500 }],
    total_written: null
  };
  const { invoiceId } = repo.saveInvoice(data);
  repo.updateInvoiceStatus(invoiceId, 'synced', 'DOC-1');

  const outcome = repo.commitEdit(invoiceId, data, { ...data, supplier: 'Другой' }, {
    mappings: [{ rawName: 'Огурцы', iikoProductName: 'Огурцы свежие' }]
  });
  assert.deepEqual(outcome, { ok: false, reason: 'synced' });
  assert.equal(repo.hasSnapshot(invoiceId), false);
  assert.equal(repo.getInvoice(invoiceId)?.data.supplier, 'База');
  assert.equal(repo.getAllProductMappings().length, 0);
});

test('applyData stores the edit, its snapshot and the chosen mappings together', () => {
  const { repo, engine } = setupEngine(false);
  const data: InvoiceData = {
    date: '16.11.2026',
    supplier: 'База',
    warehouse: 'kitchen',
    items: [{ name: 'Огурцы', qty: 5, price: 100, sum: 500 }],
    total_written: null
  };
  const { invoiceId } = repo.saveInvoice(data);

  const res = engine.applyData(invoiceId, { ...data, supplier: 'Ферма' }, [
    { rawName: 'Огурцы', iikoProductName: 'Огурцы свежие', iikoProductId: 'cuc-1' }
  ]);
  assert.equal(res.success, true);
  assert.equal(repo.getInvoice(invoiceId)?.data.supplier, 'Ферма');
  assert.equal(repo.hasSnapshot(invoiceId), true);
  assert.equal(repo.findProductMapping('Огурцы')?.iikoProductId, 'cuc-1');
});

test('a slow AI edit does not overwrite an edit made while the recognizer was running', async () => {
  const db = getDatabase(':memory:');
  const repo = new InvoicesRepository(db);
  let engine: InvoiceMutationEngine;
  const base: InvoiceData = {
    date: '16.11.2026', supplier: 'Тест', warehouse: 'kitchen', total_written: null,
    items: [{ name: 'Морковь', qty: 1, price: 30, sum: 30 }]
  };
  const { invoiceId } = repo.saveInvoice(base);

  const recognizer = {
    async recognizeVoiceEdit(current: InvoiceData) {
      // Someone edits in the Mini App while Gemini is thinking
      const concurrent = engine.applyData(invoiceId, { ...current, supplier: 'Поставщик из Mini App' });
      assert.equal(concurrent.success, true);
      return { data: { ...current, items: [{ ...current.items[0], qty: 5 }] }, summary: 'количество 5' };
    }
  } as unknown as InvoiceRecognizer;

  engine = new InvoiceMutationEngine({
    repo, recognizer, presenter: new HeadlessPresentationAdapter(),
    isSyncInProgress: () => false, hasPhoto: () => false
  });

  const res = await engine.applyVoice(invoiceId, Buffer.from('ogg'));

  assert.equal(res.success, false);
  assert.match(res.message, /изменилась/);
  const stored = repo.getInvoiceData(invoiceId)!;
  assert.equal(stored.supplier, 'Поставщик из Mini App', 'concurrent edit survives');
  assert.equal(stored.items[0].qty, 1);
});

test('changing only the chosen iiko product id is a real change', async () => {
  const { haveItemsChanged } = await import('../src/workflow/invoice-rules.js');
  const a = [{ name: 'Лук', qty: 1, price: 10, sum: 10, iiko_product_name: 'Лук репчатый', iiko_product_id: 'p1' }];
  const b = [{ ...a[0], iiko_product_id: 'p2' }];
  assert.equal(haveItemsChanged(a, b), true);
});
