import test from 'node:test';
import assert from 'node:assert/strict';
import { formatInvoiceMessage, formatInvoiceSummary } from '../src/bot/formatter.js';
import { GeminiInvoiceRecognizer } from '../src/gemini/recognizer.js';
import { parseInvoiceEditText } from '../src/workflow/edit-commands.js';
import { completeInvoiceDate, invoiceDateIssue } from '../src/workflow/invoice-date.js';
import type { HistoricalComparison, InvoiceData } from '../src/types/index.js';

const calm: HistoricalComparison = {
  isDuplicate: false, priceComparisons: [], totalPriceDelta: 0, mathDiscrepancy: false, discrepancyDiff: 0
};
const invoice = (date: string): InvoiceData => ({
  date, supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
  items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', iiko_product_id: 'p', iiko_product_name: 'Лук' }]
});

test('a date without a year gets the latest year that is not in the future', () => {
  const january = new Date('2027-01-03T09:00:00Z');
  assert.equal(completeInvoiceDate('30.12', january), '30.12.2026');
  assert.equal(completeInvoiceDate('2.1', january), '02.01.2027');
  assert.equal(completeInvoiceDate('08.01', january), '08.01.2027', 'a delivery of the coming week');
  assert.equal(completeInvoiceDate('02.01', new Date('2026-12-30T09:00:00Z')), '02.01.2027');
  assert.equal(completeInvoiceDate('14.12.26', january), '14.12.2026');
  assert.equal(completeInvoiceDate('29.02', january), '29.02.2024');
  for (const raw of ['14.12.2026', '2026-12-14', '31.02', 'вчера', '']) assert.equal(completeInvoiceDate(raw, january), raw);
  // 22:30 UTC on 31 December is already January in Moscow.
  assert.equal(completeInvoiceDate('08.01', new Date('2026-12-31T22:30:00Z')), '08.01.2027');
});

test('an unusual date is named', () => {
  const now = new Date('2026-12-24T09:00:00Z');
  for (const date of ['24.12.2026', '31.12.2026', '25.06.2026', '2026-12-01']) assert.equal(invoiceDateIssue(date, now), undefined, date);
  assert.match(invoiceDateIssue('24.01.2027', now)!, /24\.01\.2027.*ещё не наступила/);
  assert.match(invoiceDateIssue('20.12.2062', now)!, /ещё не наступила/);
  assert.match(invoiceDateIssue('20.12.2016', now)!, /20\.12\.2016.*полугода/);
  assert.match(invoiceDateIssue('вчера', now)!, /«вчера» не читается/);
  assert.match(invoiceDateIssue('', now)!, /Не указана дата/);
});

test('the card and the summary warn about an unusual date', () => {
  const now = new Date('2026-12-24T09:00:00Z');
  assert.match(formatInvoiceMessage(1, invoice('20.12.2062'), calm, [], { now }), /Проверьте[\s\S]*20\.12\.2062/);
  assert.match(formatInvoiceSummary(invoice('20.12.2016'), calm, [], now), /Проверьте[\s\S]*20\.12\.2016/);
  assert.doesNotMatch(formatInvoiceMessage(1, invoice('20.12.2026'), calm, [], { now }), /Проверьте/);
  assert.doesNotMatch(formatInvoiceMessage(1, invoice('20.12.2016'), calm, [], { now, sent: true }), /Проверьте/);
  assert.match(formatInvoiceMessage(1, invoice('<b>'), calm, [], { now }), /«&lt;b&gt;» не читается/);
});

test('a date edit works without a year', () => {
  const short = parseInvoiceEditText('дата: 14.12', invoice('20.12.2026'));
  assert.equal(short.data?.date, completeInvoiceDate('14.12'));
  assert.match(short.data!.date, /^14\.12\.\d{4}$/);
  assert.equal(parseInvoiceEditText('дата: 14.12.26', invoice('20.12.2026')).data?.date, '14.12.2026');
  assert.equal(parseInvoiceEditText('дата: 31.02', invoice('20.12.2026')).isDeterministicError, true);
});

test('the model leaves the year out and the recognizer adds it', async t => {
  const prompt = GeminiInvoiceRecognizer.buildRecognitionPrompt();
  assert.doesNotMatch(prompt, /текущий год/);
  assert.match(prompt, /год[^\n]*не указан[^\n]*ДД\.ММ/);
  const reply = { ...invoice('30.12'), items: [{ name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }] };
  t.mock.method(globalThis, 'fetch', async () => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } }));
  const recognizer = new GeminiInvoiceRecognizer('test-key', ['model-1']);
  const data = await recognizer.recognizeVoice(Buffer.from('x'), 'audio/ogg');
  assert.equal(data.date, completeInvoiceDate('30.12'));
});
