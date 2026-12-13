import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { OcrLabel } from '../src/gemini/ocr-evaluation.js';
import { evaluateOcrFiles } from '../src/scripts/evaluate-ocr.js';

const label: OcrLabel = {
  date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 240,
  items: [
    { name: 'Лук', unit: 'кг', qty: 1, price: 50, sum: 50, warehouse: 'kitchen' },
    { name: 'Лук', unit: 'кг', qty: 2, price: 50, sum: 100, warehouse: 'kitchen' },
    { name: 'Соль', unit: 'кг', qty: 3, price: 30, sum: 90, warehouse: 'kitchen' }
  ]
};

test('scores recognized fields on the same held-out photos and flags missed or extra lines', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-ocr-evaluate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const validation = path.join(dir, 'validation.jsonl');
  const predictions = path.join(dir, 'predictions.jsonl');
  const first = 'images/first.jpg';
  const second = 'images/second.jpg';
  fs.writeFileSync(validation, [
    { image: first, expected: label, baseline: { ...label, total_written: 241 } },
    { image: second, expected: label, baseline: { supplier: 'Ферма', items: [
      { name: 'Лук', unit: 'кг', qty: 4, price: 50 },
      { name: 'Лук', unit: 'кг', qty: 1, price: 50 },
      { name: 'Сахар', unit: 'кг', qty: 3, price: 30 }
    ] } }
  ].map(row => JSON.stringify(row)).join('\n'));

  const candidate = { ...label, date: '2026-12-08', supplier: '«ФЕРМА»', items: [...label.items].reverse() };
  fs.writeFileSync(predictions, JSON.stringify({ image: first, prediction: candidate }) + '\n');

  const result = evaluateOcrFiles(validation, predictions);
  assert.deepEqual(result.baseline.wholeInvoices, { correct: 0, total: 1 });
  assert.deepEqual(result.baseline.fields.date, { correct: 1, total: 1 });
  assert.deepEqual(result.baseline.fields.writtenTotal, { correct: 0, total: 1 });
  assert.deepEqual(result.baseline.fields.name, { correct: 5, total: 6 });
  assert.deepEqual(result.baseline.fields.quantity, { correct: 4, total: 6 });
  assert.equal(result.baseline.missingLines, 1);
  assert.equal(result.baseline.extraLines, 1);
  assert.equal(result.candidate?.observedImages, 1);
  assert.equal(result.candidate?.missingImages, 1);
  assert.deepEqual(result.candidate?.wholeInvoices, { correct: 1, total: 2 });
  assert.deepEqual(result.candidate?.fields.lineSum, { correct: 3, total: 6 });
  assert.equal(result.candidate?.missingLines, 3);

  fs.appendFileSync(predictions, JSON.stringify({ image: first, prediction: candidate }) + '\n');
  assert.throws(() => evaluateOcrFiles(validation, predictions), /несколько результатов/);
});

test('reports a zero-size baseline when the archived photo has no recorded recognition', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-ocr-no-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'validation.jsonl');
  fs.writeFileSync(file, JSON.stringify({ image: 'images/archived.jpg', expected: label }) + '\n');
  const { baseline, candidate } = evaluateOcrFiles(file);
  assert.equal(candidate, undefined);
  assert.equal(baseline.missingImages, 1);
  assert.deepEqual(baseline.fields.quantity, { correct: 0, total: 0 });
  assert.deepEqual(baseline.wholeInvoices, { correct: 0, total: 0 });
});
