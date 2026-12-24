import test from 'node:test';
import assert from 'node:assert/strict';
import { guessPackage, resolveSupplier, type ConfirmedSupplier } from '../src/workflow/autofill.js';
import type { CatalogProduct } from '../src/iiko/matcher.js';

const suppliers = ['ИП Оздоев (Пчелка)', 'Fast Food Market', 'Food Line', 'Бойня 1', 'Бойня Юг', 'Авангард'].map(name => ({ name }));
const resolve = (name: string, items: string[] = [], history: ConfirmedSupplier[] = [], uncertain = false) =>
  resolveSupplier(name, uncertain, items, suppliers, history);

test('an exact directory name wins and is not a guess', () => {
  assert.deepEqual(resolve('ООО «Авангард»'.replace('ООО ', '')), { name: 'Авангард' });
});

test('a past approved correction is used before a similar name, and only when it is unambiguous', () => {
  const fixed = { recognized: 'Рынок', approved: 'Авангард', items: [] };
  assert.deepEqual(resolve('РЫНОК', [], [fixed]), { name: 'Авангард', source: 'correction' });
  assert.equal(resolve('Рынок', [], [fixed, { ...fixed, approved: 'Food Line' }]), undefined);
  assert.equal(resolve('Рынок', [], [{ ...fixed, approved: 'Удалённый поставщик' }]), undefined);
});

test('a single similar name is suggested, two similar names are not', () => {
  for (const name of ['ИП Озодов', 'ИП Оздоев', 'ИП Оздоев А.М.', 'Пчёлка']) {
    assert.deepEqual(resolve(name), { name: 'ИП Оздоев (Пчелка)', source: 'similar' }, name);
  }
  assert.deepEqual(resolve('ООО Авангард'), { name: 'Авангард', source: 'similar' });
  assert.deepEqual(resolve('Fast Food'), { name: 'Fast Food Market', source: 'similar' });
  assert.equal(resolve('Бойня'), undefined);
  assert.equal(resolve('Food'), undefined);
  assert.equal(resolve('ООО'), undefined);
  assert.equal(resolve('ИП Магомедов'), undefined);
});

test('usual items name the supplier only when the photo does not', () => {
  const history = [
    { approved: 'Авангард', items: ['Сода', 'Перец', 'Соль'] },
    { approved: 'Food Line', items: ['Рис', 'Соль'] }
  ];
  assert.deepEqual(resolve('Не указан', ['Сода', 'Перец', 'Мука'], history), { name: 'Авангард', source: 'items' });
  assert.equal(resolve('Ферма Юга', ['Сода', 'Перец'], history), undefined, 'a readable new supplier stays');
  assert.deepEqual(resolve('Ферма Юга', ['Сода', 'Перец'], history, true), { name: 'Авангард', source: 'items' });
  assert.equal(resolve('Не указан', ['Сода'], history), undefined, 'one item is not enough');
  assert.equal(resolve('Не указан', ['Сода', 'Перец'], [...history, { approved: 'Food Line', items: ['Сода', 'Перец'] }]), undefined);
});

const kg = (containers: CatalogProduct['containers'] = []): CatalogProduct => ({ id: 'p', name: 'Товар', unit: 'кг', containers });

test('the only iiko container converts packages, a box never applies to pieces', () => {
  const bucket = { id: 'b', name: 'Ведро 2,5 кг', count: 2.5 };
  assert.deepEqual(guessPackage('Сметана', 'шт', kg([bucket])), { unitsPerPackage: 2.5, container: bucket, guess: 'container' });
  assert.equal(guessPackage('Сметана', 'шт', kg([bucket, { ...bucket, id: 'c', count: 5 }])), undefined);
  assert.equal(guessPackage('Сметана 2,5 кг', 'шт', kg([bucket]))?.guess, 'container');
  assert.equal(guessPackage('Сметана 0,5 кг', 'шт', kg([bucket])), undefined, 'the name contradicts the container');
  const box = { id: 'x', name: 'ящ-6 шт', count: 5.4 };
  const kefir = { id: 'k', name: 'Кефир', unit: 'л', containers: [box] };
  assert.equal(guessPackage('Кефир', 'шт', kefir), undefined);
  assert.equal(guessPackage('Кефир', 'бут', kefir), undefined);
  assert.equal(guessPackage('Кефир', 'ящ', kefir)?.unitsPerPackage, 5.4);
  const cups = { id: 'c', name: 'Стакан', unit: 'шт', containers: [{ id: 'p', name: 'упаковка', count: 50 }] };
  assert.equal(guessPackage('Стакан', 'уп', cups)?.unitsPerPackage, 50);
  assert.equal(guessPackage('Стакан', 'шт', cups), undefined);
  assert.equal(guessPackage('Стакан', 'бут', cups), undefined);
});

test('a single weight or volume in the line name is used in the iiko unit', () => {
  assert.deepEqual(guessPackage('Рис 20 кг', 'шт', kg()), { unitsPerPackage: 20, guess: 'name' });
  assert.equal(guessPackage('Сода 500г', 'шт', kg())?.unitsPerPackage, 0.5);
  assert.equal(guessPackage('Сметана ведро 2,5кг 20%', 'ведро', kg())?.unitsPerPackage, 2.5);
  assert.equal(guessPackage('Сметана 2,5кг 20%', 'метр', kg())?.unitsPerPackage, undefined, 'unknown source unit');
  assert.equal(guessPackage('Молоко 0.9 л', 'шт', { id: 'm', name: 'Молоко', unit: 'л' })?.unitsPerPackage, 0.9);
  for (const name of ['Молоко', 'Креветки 2х1,8 кг', 'Креветки 6*0,9 кг', 'Рыба 5-7 кг', 'Чай 0,5 л', 'Рис 20 кг и 5 кг', 'Форель за 1 кг', 'Рис 0 кг']) {
    assert.equal(guessPackage(name, 'шт', kg()), undefined, name);
  }
  assert.equal(guessPackage('Рис 20 кг', 'кг', kg()), undefined);
  assert.equal(guessPackage('Рис 20 кг', undefined, kg()), undefined);
});
