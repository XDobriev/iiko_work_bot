import test from 'node:test';
import assert from 'node:assert/strict';
import { splitPhotoRows } from '../src/gemini/photo-rows.js';

const read = (items: object[], extra: object = {}) => {
  const { data, missingRows } = splitPhotoRows({ supplier: 'Ферма', items, ...extra });
  return { ...(data as { items: any[]; blank_items?: string[] }), missingRows };
};
const empty = (name: string, extra: object = {}) => ({ name, qty: null, price: null, sum: null, ...extra });

test('a line with only a name leaves the items and is listed as blank', () => {
  const { items, blank_items } = read([{ name: 'Сыр', qty: 4, price: 760, sum: 3040 }, empty('Лук'), { name: 'Укроп' }]);
  assert.deepEqual(items.map(i => i.name), ['Сыр']);
  assert.deepEqual(blank_items, ['Лук', 'Укроп']);
});

test('a printed price without a quantity still means the item was not delivered', () => {
  assert.deepEqual(read([empty('Лук', { price: 60 })]).blank_items, ['Лук']);
});

test('zeros the model did not mark as unreadable are blank as well', () => {
  assert.deepEqual(read([{ name: 'Лук', qty: 0, price: 0, sum: 0, ocr_uncertain_fields: [] }]).blank_items, ['Лук']);
});

test('an unreadable quantity keeps the line for review', () => {
  const { items, blank_items } = read([{ name: 'Лук', qty: 0, price: null, sum: null, ocr_uncertain_fields: ['qty'] }]);
  assert.deepEqual([items[0].qty, items[0].ocr_uncertain_fields], [0, ['qty', 'price', 'sum']]);
  assert.equal(blank_items, undefined);
});

test('an unreadable sum keeps the line even when the quantity is empty', () => {
  const { items } = read([{ name: 'Лук', qty: null, price: null, sum: 0, ocr_uncertain_fields: ['sum'] }]);
  assert.deepEqual([items[0].qty, items[0].ocr_uncertain_fields], [0, ['sum', 'qty', 'price']]);
});

test('a written sum proves the delivery, the missing quantity is marked', () => {
  const { items } = read([empty('Лук', { price: 50, sum: 500 }), empty('Сыр', { sum: 500 })]);
  assert.deepEqual(items.map(i => [i.qty, i.price, i.sum, i.ocr_uncertain_fields]),
    [[10, 50, 500, ['qty']], [0, 0, 500, ['qty', 'price']]]);
});

test('the code calculates a missing sum or price and marks a line without both', () => {
  const { items } = read([
    { name: 'Молоко', qty: 2, price: 95, sum: null }, { name: 'Лук', qty: 4, price: null, sum: 100 }, { name: 'Сыр', qty: 5, price: null, sum: null }
  ]);
  assert.deepEqual(items.map(i => [i.qty, i.price, i.sum, i.ocr_uncertain_fields]),
    [[2, 95, 190, undefined], [4, 25, 100, undefined], [5, 0, 0, ['price', 'sum']]]);
});

test('a gap in the paper row numbers or a bigger row count means a lost line', () => {
  const row = (n?: number) => ({ name: `Товар ${n}`, qty: 1, price: 10, sum: 10, row: n });
  assert.equal(read([row(1), row(2), row(4)]).missingRows, 1);
  assert.equal(read([row(1), row(2), row(3)], { rows_total: 5 }).missingRows, 2);
  assert.equal(read([row(1), empty('Лук', { row: 2 }), row(3)], { rows_total: 3 }).missingRows, 0);
  assert.equal(read([row(), row()]).missingRows, 0);
  assert.equal(read([row(1), row(1), row(2)], { rows_total: 2 }).missingRows, 0);
  assert.equal('row' in read([row(1)]).items[0], false);
});

test('a form without a single quantity gives no items and the full list', () => {
  const { items, blank_items } = read([empty('Лук'), empty('Укроп')]);
  assert.deepEqual([items, blank_items], [[], ['Лук', 'Укроп']]);
});

test('an unexpected answer is passed on to the schema check', () => {
  for (const raw of [null, 'text', { items: 'none' }]) assert.deepEqual(splitPhotoRows(raw), { data: raw, missingRows: 0 });
});
