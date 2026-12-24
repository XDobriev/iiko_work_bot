import test from 'node:test';
import assert from 'node:assert/strict';
import { formatInvoiceMessage as formatCard } from '../src/bot/formatter.js';
import { createInvoiceKeyboard } from '../src/bot/invoice-card.js';
import { HistoricalComparison, InvoiceData } from '../src/types/index.js';

const calm: HistoricalComparison = {
  isDuplicate: false, priceComparisons: [], totalPriceDelta: 0, mathDiscrepancy: false, discrepancyDiff: 0
};
const item = (name: string, extra: Partial<InvoiceData['items'][number]> = {}) =>
  ({ name, qty: 2, price: 100, sum: 200, unit: 'кг', iiko_product_id: name, iiko_product_name: name, ...extra });
const invoice = (items: InvoiceData['items'], extra: Partial<InvoiceData> = {}): InvoiceData =>
  ({ date: '02.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items, ...extra });
/** The invoices are dated December 2026: the warning about an old date must not appear as time goes by. */
const formatInvoiceMessage = (id: number, data: InvoiceData, comparison: HistoricalComparison,
  products?: Parameters<typeof formatCard>[3], options?: { sent?: boolean }) =>
  formatCard(id, data, comparison, products, { ...options, now: new Date('2026-12-10T09:00:00Z') });
const rows = (count: number) => Array.from({ length: count }, (_, i) => item(`Товар ${i + 1}`));

test('a clean invoice is a header with the total and one line per item', () => {
  const card = formatInvoiceMessage(7, invoice([item('Томаты'), item('Лук')]), calm);
  assert.deepEqual(card.split('\n'), [
    '📋 <b>Накладная #7</b> · <b>400 ₽</b>',
    '🚛 Ферма',
    '📅 02.12.2026',
    '🍽 Склад Кухня',
    '',
    '<b>1.</b> Томаты — 2 кг × 100 = <b>200 ₽</b>',
    '<b>2.</b> Лук — 2 кг × 100 = <b>200 ₽</b>'
  ]);
});

test('every problem sits in one block above the items', () => {
  const card = formatInvoiceMessage(7, invoice([
    item('Томаты', { iiko_product_id: undefined, iiko_product_name: undefined }),
    item('Лук', { sum: 250 })
  ], { total_written: 500, ocr_uncertain_fields: ['supplier'] }),
  { ...calm, isDuplicate: true, duplicateInvoiceId: 3, mathDiscrepancy: true, discrepancyDiff: 50 });

  const block = card.slice(card.indexOf('⚠️ <b>Проверьте</b>'), card.indexOf('<b>1.</b>'));
  assert.equal(card.match(/⚠️/g)?.length, 1);
  for (const expected of [/дубль.*#3/i, /На чеке 500 ₽, по строкам 450 ₽ \(разница 50 ₽\)/,
    /№2: сумма 250 ₽, а 2 × 100 = 200 ₽/, /Нет привязки к iiko: №1/, /Сверка с фото: поставщик/]) {
    assert.match(block, expected);
  }
});

test('the iiko name is repeated only when it differs, and price changes stay with their line', () => {
  const card = formatInvoiceMessage(7, invoice([
    item('Томаты', { iiko_product_name: '|Т| Помидор' }),
    item('Лук', { iiko_product_name: '|Т| Лук' })
  ]), { ...calm, priceComparisons: [{ name: 'Лук', currentPrice: 100, currentQty: 2, currentSum: 200,
    previousPrice: 80, previousDate: '01.11.2026', deltaRub: 20, deltaPercent: 25, trend: 'up' }] });

  assert.match(card, /<b>1\.<\/b> Томаты[^\n]*\n {3}↳ iiko: Помидор\n<b>2\.<\/b> Лук[^\n]*\n {3}↳ 🔺 \+20 ₽ \(\+25%\) к 01\.11\.2026$/);
  assert.doesNotMatch(card, /Номенклатура|Проверьте/);
});

test('container choices appear only when the units cannot be converted', () => {
  const products = [{ id: 'Кефир', name: 'Кефир', unit: 'л', containers: [{ id: 'c', name: 'бутылка', count: 0.9 }] }];
  const mismatched = formatInvoiceMessage(7, invoice([item('Кефир', { unit: 'шт' })]), calm, products);
  assert.match(mismatched, /№1: в iiko учёт в л, в накладной шт\. Тара: бутылка · 0,9 л — отправьте «тара 1»/);
  const matching = formatInvoiceMessage(7, invoice([item('Кефир', { unit: 'мл' })]), calm, products);
  assert.doesNotMatch(matching, /тара/i);
});

test('a long list is folded, a sent one sooner and without warnings', () => {
  assert.doesNotMatch(formatInvoiceMessage(7, invoice(rows(8)), calm), /blockquote/);
  assert.match(formatInvoiceMessage(7, invoice(rows(9)), calm), /<blockquote expandable><b>1\.<\/b>[\s\S]*<b>9\.<\/b>[\s\S]*<\/blockquote>/);

  const sent = formatInvoiceMessage(7, invoice(rows(4), { total_written: 1 }),
    { ...calm, isDuplicate: true, mathDiscrepancy: true, discrepancyDiff: 799 }, [], { sent: true });
  assert.match(sent, /<blockquote expandable>/);
  assert.doesNotMatch(sent, /⚠️/);
});

test('a very long invoice keeps room for the send status and says how many lines are hidden', () => {
  const card = formatInvoiceMessage(7, invoice(rows(200)), calm);
  assert.ok(card.length <= 3500, `card is ${card.length} chars`);
  assert.match(card, /…и ещё \d+ поз\. — откройте редактор/);
  assert.match(card, /<\/blockquote>/);
});

test('the reject button is not next to the send button', () => {
  const labels = createInvoiceKeyboard(7, true, 'https://example.com', true).inline_keyboard
    .map(row => row.map(button => button.text));
  assert.deepEqual(labels, [
    ['✅ Сверено · Создать в iiko'],
    ['Сверить и исправить', '🔄 Склад', '🖼 Фото'],
    ['✏️ Правка в чате', '❌ Отклонить'],
    ['↩️ Отменить правку']
  ]);
});
