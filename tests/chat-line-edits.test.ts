import test from 'node:test';
import assert from 'node:assert/strict';
import { formatEditableInvoice, parseInvoiceEditText } from '../src/workflow/edit-commands.js';
import type { InvoiceData } from '../src/types/index.js';

const line = (name: string, qty: number, price: number, unit = 'кг') =>
  ({ name, qty, price, sum: qty * price, unit, warehouse: 'kitchen' as const, iiko_product_id: `id-${name}`, iiko_product_name: name });
const invoice = (): InvoiceData => ({
  date: '20.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
  items: [line('Говядина', 10, 600), line('Лук', 5, 30), line('Молоко 3.2%', 10, 50, 'л'), line('Сыр', 2, 500), line('Масло', 3, 700)]
});
const names = (data?: InvoiceData) => data?.items.map(item => item.name);
const row = (data: InvoiceData | undefined, index: number) => {
  const item = data!.items[index];
  return [item.name, item.qty, item.unit, item.price, item.sum];
};

test('one named line changes only that line', () => {
  for (const text of ['Лук 6 кг * 30', 'Лук: 6 * 30', 'лук 6 = 180', 'Лук 6 кг по 30 руб', '#2: 6 * 30', '№2: 6 * 30', 'строка 2: 6 * 30',
    '2. Лук — 6 кг × 30 = 180 ₽']) {
    const result = parseInvoiceEditText(text, invoice());
    assert.equal(result.success, true, `${text}: ${result.message}`);
    assert.deepEqual(names(result.data), names(invoice()), text);
    assert.deepEqual(row(result.data, 1), ['Лук', 6, 'кг', 30, 180], text);
    assert.equal(result.data!.items[1].iiko_product_id, 'id-Лук', `${text}: the product stays bound`);
  }
});

test('several lines change only the lines they name', () => {
  for (const text of ['1. Говядина: 12 кг * 600\n2. Лук: 6 кг * 30', 'Говядина 12 кг * 600\nЛук 6 кг * 30', '1: 12 * 600\n2: 6 * 30']) {
    const result = parseInvoiceEditText(text, invoice());
    assert.equal(result.success, true, `${text}: ${result.message}`);
    assert.equal(result.data!.items.length, 5, text);
    assert.deepEqual([row(result.data, 0)[1], row(result.data, 1)[1], row(result.data, 2)[1]], [12, 6, 10], text);
    assert.match(result.message, /1, 2/);
  }
  const mixed = parseInvoiceEditText('Поставщик: Рынок\n2: 6 * 30\n+ Морковь 2 кг * 40', invoice());
  assert.equal(mixed.data?.supplier, 'Рынок');
  assert.deepEqual(names(mixed.data), [...names(invoice())!, 'Морковь']);
});

test('several details can be changed in one message', () => {
  const data = { ...invoice(), supplier_guess: { name: 'Ферма', source: 'items' as const } };
  const result = parseInvoiceEditText('Поставщик: Рынок\nСклад: Хоз', data);
  assert.equal(result.success, true, result.message);
  assert.equal(result.data!.supplier, 'Рынок');
  assert.equal(result.data!.supplier_guess, undefined);
  assert.deepEqual(names(result.data), names(invoice()));
  assert.ok(result.data!.items.every(item => item.warehouse === 'household'));
});

test('a line the invoice does not have is asked about, nothing is replaced', () => {
  const unknown = parseInvoiceEditText('Морковь 6 кг * 30', invoice());
  assert.equal(unknown.success, false);
  assert.equal(unknown.isDeterministicError, true);
  assert.match(unknown.message, /нет строки «Морковь»[\s\S]*\+ Морковь 6 кг \* 30/);

  const similar = parseInvoiceEditText('Молоко 12 л * 55', invoice());
  assert.equal(similar.success, false);
  assert.match(similar.message, /3[^\n]*«Молоко 3\.2%»/);

  const twice = invoice();
  twice.items.push(line('Лук', 1, 40));
  const ambiguous = parseInvoiceEditText('Лук 6 кг * 30', twice);
  assert.equal(ambiguous.success, false);
  assert.match(ambiguous.message, /2, 6/);

  const stale = parseInvoiceEditText('2. Сыр: 3 кг * 500', invoice());
  assert.equal(stale.success, false);
  assert.match(stale.message, /«Сыр»[^\n]*4/);

  // A sentence is not a line: the model reads it.
  const sentence = parseInvoiceEditText('поменяй лук на 6 кг * 30', invoice());
  assert.equal(sentence.success, false);
  assert.notEqual(sentence.isDeterministicError, true);
});

test('the whole template still replaces the list', () => {
  const template = formatEditableInvoice(invoice()).split('\n').filter(text => !/Сыр|Масло/.test(text)).join('\n');
  const result = parseInvoiceEditText(template, invoice());
  assert.deepEqual(names(result.data), ['Говядина', 'Лук', 'Молоко 3.2%']);
  assert.equal(result.data!.items[2].iiko_product_id, 'id-Молоко 3.2%');
  const empty = parseInvoiceEditText('Лук 6 кг * 30\nСыр 2 кг * 500', { ...invoice(), items: [] });
  assert.deepEqual(names(empty.data), ['Лук', 'Сыр']);
});

test('a name with digits or signs is told from the quantity', () => {
  for (const [text, name, qty, unit, price] of [
    ['+ Молоко 3.2% 10 л * 50', 'Молоко 3.2%', 10, 'л', 50],
    ['+ Молоко 3,2% 10 л по 50', 'Молоко 3,2%', 10, 'л', 50],
    ['+ Кока-Кола 0.5л 24 шт * 60', 'Кока-Кола 0.5л', 24, 'шт', 60],
    ['+ Мука в/с 50 кг * 40', 'Мука в/с', 50, 'кг', 40],
    ['+ Масло 72.5% 180г 5 шт. 90', 'Масло 72.5% 180г', 5, 'шт', 90],
    ['+ Яйцо С1 30 шт = 300 руб', 'Яйцо С1', 30, 'шт', 10],
    ['добавить Сметана 2 кг * 300', 'Сметана', 2, 'кг', 300],
    ['добавь Сметана 2 кг * 300', 'Сметана', 2, 'кг', 300]
  ] as const) {
    const result = parseInvoiceEditText(text, invoice());
    assert.equal(result.success, true, `${text}: ${result.message}`);
    assert.equal(result.data!.items.length, 6, text);
    assert.deepEqual(row(result.data, 5).slice(0, 4), [name, qty, unit, price], text);
  }
  const renamed = parseInvoiceEditText('3: Молоко 2.5% 12 л * 55', invoice());
  assert.deepEqual(row(renamed.data, 2), ['Молоко 2.5%', 12, 'л', 55, 660]);
  // The quantity must not be taken from the price.
  const total = parseInvoiceEditText('1: Говядина 12 кг * 600 = 7200', invoice());
  assert.deepEqual(row(total.data, 0), ['Говядина', 12, 'кг', 600, 7200]);
  assert.equal(parseInvoiceEditText('1: Говядина 12 кг 600 = 7200', invoice()).success, false);
});

test('one value of a line can be changed alone', () => {
  for (const [text, qty, price, sum] of [
    ['1: 12 кг', 12, 600, 7200], ['1 12кг', 12, 600, 7200], ['1: 500 г', 0.5, 600, 300],
    ['1: цена 650', 10, 650, 6500], ['1 цена 650 руб', 10, 650, 6500], ['1: цена: 650', 10, 650, 6500],
    ['1: количество 12', 12, 600, 7200], ['1 кол-во 12 кг', 12, 600, 7200], ['1: сумма 5000', 10, 500, 5000],
    ['1 - 12 кг * 650', 12, 650, 7800], ['1. 12 кг по 650 руб', 12, 650, 7800], ['1: 12 кг по 650 руб/кг', 12, 650, 7800]
  ] as const) {
    const result = parseInvoiceEditText(text, invoice());
    assert.equal(result.success, true, `${text}: ${result.message}`);
    assert.deepEqual(row(result.data, 0), ['Говядина', qty, 'кг', price, sum], text);
    assert.equal(result.data!.items.length, 5, text);
  }
});

test('an unclear single value is refused with an example', () => {
  for (const text of ['1: 12', '1: 12 шт', '1: цена', '1: цена дорого', '1: количество 0', '1: количество 12 шт']) {
    const result = parseInvoiceEditText(text, invoice());
    assert.equal(result.success, false, text);
    assert.equal(result.isDeterministicError, true, text);
    assert.match(result.message, /1: 12 кг/, text);
  }
  const add = parseInvoiceEditText('+ Мука в/с 50', invoice());
  assert.equal(add.success, false);
  assert.match(add.message, /\+ Томаты 5 кг \* 180/);
  for (const text of ['добавь пометку, что накладная срочная', 'добавь пометку срочно\n1: 12 кг']) {
    const sentence = parseInvoiceEditText(text, invoice());
    assert.equal(sentence.success, false, text);
    assert.notEqual(sentence.isDeterministicError, true, text);
  }
});

test('grams of a line kept in grams stay grams', () => {
  const data = { ...invoice(), items: [line('Соль', 125, 2, 'г'), line('Лук', 5, 30)] };
  assert.deepEqual(row(parseInvoiceEditText('1. Соль: 130 г * 2', data).data, 0), ['Соль', 130, 'г', 2, 260]);
});
