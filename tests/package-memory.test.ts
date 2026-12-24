import test from 'node:test';
import assert from 'node:assert/strict';
import { getUnitCategory } from '../src/iiko/matcher.js';
import { choosePackage, collectSupplierObservations, packageVariants, type PackageVariant } from '../src/workflow/supplier-learning.js';
import type { ConfirmedSupplierPhoto } from '../src/db/invoices.repo.js';
import type { InvoiceItem } from '../src/types/index.js';

const variant = (unitsPerPackage: number, unitPrice: number, dates = 2): PackageVariant => ({ unitsPerPackage, targetUnit: 'кг', dates, unitPrice, own: true });
const bucket = variant(2.5, 152);
/** «2,5 без пометки», «2,5 ?», «2,5 цена?» or the list of options. */
const outcome = (variants: PackageVariant[], sum: number, amount?: number) => {
  const choice = choosePackage(variants, { qty: 2, sum, amount });
  if (!choice) return undefined;
  if (choice.kind === 'weighed') return 'weighed';
  if (choice.kind === 'choose') return choice.variants.map(v => v.unitsPerPackage);
  return `${choice.variant.unitsPerPackage}${choice.sure ? '' : choice.priceDiffers ? ' цена?' : ' ?'}`;
};

test('containers kitchens receive are counted as packages', () => {
  for (const unit of ['ведро', 'вед', 'вед.', 'мешок', 'канистра', 'лоток', 'пакет', 'фляга', 'сетка', 'банка', 'туба', 'флакон']) {
    assert.equal(getUnitCategory(unit), 'piece', unit);
  }
  assert.equal(getUnitCategory('метр'), 'unknown');
});

test('a package confirmed twice at a similar price needs no review', () => {
  assert.equal(outcome([bucket], 760), '2.5');
  assert.equal(outcome([variant(2.5, 100)], 600), '2.5', 'exactly 20% more');
  assert.equal(outcome([variant(2.5, 100)], 400), '2.5', 'exactly 20% less');
});

test('one delivery or an unusual price per kilo asks for review', () => {
  assert.equal(outcome([variant(2.5, 152, 1)], 760), '2.5 ?');
  assert.equal(outcome([bucket], 3000), '2.5 цена?');
  assert.equal(outcome([variant(2.5, 100)], 601), '2.5 цена?');
  assert.equal(outcome([], 760), undefined);
});

test('the price picks one of several packages, an unclear choice stays with the user', () => {
  const big = variant(10, 140);
  assert.equal(outcome([bucket, big], 760), '2.5');
  assert.equal(outcome([bucket, big], 2900), '10');
  assert.equal(outcome([bucket, variant(10, 140, 1)], 2900), '10 ?');
  assert.deepEqual(outcome([variant(2, 190), variant(4, 95)], 760), [2, 4]);
  assert.deepEqual(outcome([bucket, big], 20000), [2.5, 10]);
});

test('the weight written on the paper beats what was seen under other names', () => {
  const other = (v: PackageVariant) => ({ ...v, own: false });
  assert.equal(outcome([other(bucket)], 760, 5), undefined);
  assert.equal(outcome([other(variant(2, 190)), other(variant(4, 95))], 760, 4), '4');
  assert.equal(outcome([variant(6, 200)], 2400, 0.5), '6', 'approved for this very line');
});

test('a package seen only under another name or unit is used when the price fits', () => {
  assert.equal(outcome([{ ...bucket, own: false }], 760), '2.5');
  assert.equal(outcome([{ ...bucket, own: false }], 3000), undefined);
});

test('goods weighed at every delivery are not taken for packages', () => {
  assert.equal(outcome([variant(5, 500), variant(8, 500, 1)], 5600), '5 ?', 'a size seen once means the weight varies');
  assert.equal(outcome([variant(4, 500), variant(5, 500), variant(6, 500), variant(8, 500)], 5600), 'weighed');
});

let id = 0;
type Mark = 'manual' | 'guess' | 'silent' | 'typed';
function delivery(date: string, factor: number, mark: Mark, extra: { name?: string; unit?: string; price?: number } = {}): ConfirmedSupplierPhoto {
  const { name = 'Сметана', unit = 'шт', price = 380 } = extra;
  const item: InvoiceItem = { name, qty: 2 * factor, unit: 'кг', price: price / factor, sum: 2 * price, iiko_product_id: 'cream', iiko_product_name: 'Сметана',
    ...(mark === 'typed' ? {} : { package_conversion: { supplier: 'Ферма', productId: 'cream', sourceQty: 2, sourceUnit: unit, unitsPerPackage: factor, targetUnit: 'кг',
      ...(mark === 'manual' ? { manual: true } : mark === 'guess' ? { guess: 'history' as const } : {}) } }) };
  const base = { date, supplier: 'Ферма', warehouse: 'kitchen', total_written: null };
  return { id: ++id, date, source: JSON.stringify({ ...base, items: [{ name, qty: 2, unit, price, sum: 2 * price }] }), approved: JSON.stringify({ ...base, items: [item] }) } as ConfirmedSupplierPhoto;
}
const remembered = (history: ConfirmedSupplierPhoto[], through = 0, sourceUnit = 'шт') =>
  packageVariants(collectSupplierObservations([...history].reverse()), 'cream', { item: 'Сметана', sourceUnit }, () => through).map(v => [v.unitsPerPackage, v.dates, v.unitPrice]);

test('the package belongs to the product, whatever the line and the package are called', () => {
  assert.deepEqual(remembered([delivery('01.12.2026', 2.5, 'typed'), delivery('05.12.2026', 2.5, 'manual', { name: 'Сметана 20%', unit: 'ведро' })]), [[2.5, 2, 152]]);
});

test('a box and a single package are different things', () => {
  const history = [delivery('01.12.2026', 15, 'manual', { unit: 'ящ', price: 2280 }), delivery('02.12.2026', 2.5, 'manual')];
  assert.deepEqual(remembered(history), [[2.5, 1, 152]]);
  assert.deepEqual(remembered(history, 0, 'кор'), [[15, 1, 152]]);
});

test('a marked guess sent unchanged confirms the package, a silent one only refreshes the price', () => {
  assert.deepEqual(remembered([delivery('01.12.2026', 2.5, 'guess'), delivery('02.12.2026', 2.5, 'guess'), delivery('09.12.2026', 2.5, 'silent', { price: 400 })]), [[2.5, 2, 160]]);
  assert.deepEqual(remembered([delivery('01.12.2026', 2.5, 'silent')]), []);
  assert.deepEqual(remembered([delivery('01.12.2026', 2.5, 'manual'), delivery('01.12.2026', 2.5, 'manual')]), [[2.5, 1, 152]]);
});

test('a correction by a person cancels earlier unchanged guesses, not other corrections', () => {
  const wrong = [delivery('01.12.2026', 5, 'guess'), delivery('02.12.2026', 5, 'guess'), delivery('03.12.2026', 5, 'silent')];
  assert.deepEqual(remembered([...wrong, delivery('04.12.2026', 2.5, 'manual')]), [[2.5, 1, 152]]);
  assert.deepEqual(remembered([delivery('01.12.2026', 10, 'manual', { price: 1400 }), delivery('04.12.2026', 2.5, 'manual')]), [[2.5, 1, 152], [10, 1, 140]]);
});

test('a forgotten package does not come back from older invoices', () => {
  const history = [delivery('01.12.2026', 2.5, 'manual'), delivery('02.12.2026', 2.5, 'manual')];
  assert.deepEqual(remembered(history, id), []);
  assert.deepEqual(remembered([...history, delivery('03.12.2026', 2.5, 'manual')], id - 1), [[2.5, 1, 152]]);
});
