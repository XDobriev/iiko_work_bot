import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeOcrReview } from '../src/gemini/ocr-review.js';
import type { InvoiceData, InvoiceItem } from '../src/types/index.js';

const line = (name: string, price = 100, extra: Partial<InvoiceItem> = {}): InvoiceItem =>
  ({ name, qty: 2, unit: 'кг', price, sum: 2 * price, ...extra });
const invoice = (items: InvoiceItem[], extra: Partial<InvoiceData> = {}): InvoiceData =>
  ({ date: '20.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items, ...extra });
const marks = (data: InvoiceData) => data.items.map(item => item.ocr_uncertain_fields);

test('a different name in one line marks only that line', () => {
  const chosen = invoice([line('Лук'), line('Сыр'), line('Мясо')]);
  mergeOcrReview(chosen, invoice([line('Лук'), line('Сыр твёрдый'), line('Мясо')]), true);
  assert.deepEqual(marks(chosen), [undefined, ['name'], undefined]);
  assert.equal(chosen.ocr_uncertain_fields, undefined);
});

test('readings with a different number of lines are compared by name', () => {
  const chosen = invoice([line('Лук', 50), line('Сыр', 700), line('Мясо', 600)]);
  mergeOcrReview(chosen, invoice([line('Лук', 50), line('Укроп', 700), line('Сыр', 600), line('Мясо', 600)]), true);
  assert.deepEqual(marks(chosen), [undefined, ['price', 'sum'], undefined]);
  assert.deepEqual(chosen.ocr_uncertain_fields, ['items']);
});

test('a line the other reading found blank is marked: it may carry the numbers of its neighbour', () => {
  const chosen = invoice([line('Лук'), line('Сыр')]);
  mergeOcrReview(chosen, invoice([line('Сыр')], { blank_items: ['Лук', 'Укроп'] }), true);
  assert.deepEqual(marks(chosen), [['qty', 'price', 'sum'], undefined]);
  assert.deepEqual(chosen.blank_items, ['Укроп']);
  assert.equal(chosen.ocr_uncertain_fields, undefined);
});

test('an edit that removes or renames a line keeps the marks of the others', () => {
  const current = invoice([line('Лук', 100, { ocr_uncertain_fields: ['qty'] }), line('Сыр'), line('Мясо', 100, { ocr_uncertain_fields: ['price'] })]);
  const removed = invoice([line('Лук'), line('Мясо')]);
  mergeOcrReview(removed, current);
  assert.deepEqual([marks(removed), removed.ocr_uncertain_fields], [[['qty'], ['price']], undefined]);
  const renamed = invoice([line('Лук красный'), line('Сыр'), line('Мясо')]);
  mergeOcrReview(renamed, current);
  assert.deepEqual(marks(renamed), [['qty'], undefined, ['price']]);
});
