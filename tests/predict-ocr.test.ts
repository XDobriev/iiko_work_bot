import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { InvoiceData } from '../src/types/index.js';
import { evaluateOcrFiles } from '../src/scripts/evaluate-ocr.js';
import { predictOcrFiles } from '../src/scripts/predict-ocr.js';

const label: InvoiceData = {
  date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 240,
  items: [{ name: 'Лук', unit: 'кг', qty: 2, price: 120, sum: 240, warehouse: 'kitchen' }]
};
const models = { photoModels: ['test-reader'], complexModels: ['test-checker'] };

function makeValidation(dir: string, count: number) {
  const validationFile = path.join(dir, 'validation.jsonl');
  fs.mkdirSync(path.join(dir, 'images'));
  const source = fs.readFileSync(path.resolve('assets', 'beyni_avatar_primary.jpg'));
  const photos = Array.from({ length: count }, (_, index) => {
    const bytes = Buffer.concat([source.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 3, index]), source.subarray(2)]);
    const id = createHash('sha256').update(bytes).digest('hex');
    const image = `images/${id}.jpg`;
    fs.writeFileSync(path.join(dir, image), bytes);
    return { image, bytes };
  });
  fs.writeFileSync(validationFile, photos.map(({ image }) => JSON.stringify({ image, expected: label, baseline: label })).join('\n'));
  return { validationFile, photos };
}

test('predictor sends only held-out photos and resumes a partial run without repeating completed requests', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-ocr-predict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { validationFile, photos } = makeValidation(dir, 2);
  const partial = path.join(dir, 'partial.jsonl');
  let firstCalls = 0;
  const firstReader = {
    async recognize(...args: [Buffer]) {
      assert.deepEqual(args, [photos[firstCalls].bytes]);
      if (++firstCalls === 2) throw new Error('Временный сбой распознавания');
      return { ...label, model_used: 'test-reader' };
    }
  };
  await assert.rejects(predictOcrFiles({ validationFile, models, recognizer: firstReader, outFile: partial }), /Временный сбой/);
  const saved = fs.readFileSync(partial, 'utf8');
  const row = JSON.parse(saved);
  assert.equal(firstCalls, 2);
  assert.equal(row.image, photos[0].image);
  assert.equal(row.modelUsed, 'test-reader');
  assert.equal(row.expected, undefined);
  assert.equal(row.baseline, undefined);

  // An interrupted final write does not invalidate complete rows before it.
  fs.appendFileSync(partial, '{"image":');
  const resumed = path.join(dir, 'resumed.jsonl');
  let resumedCalls = 0;
  const nextReader = {
    async recognize(...args: [Buffer]) {
      resumedCalls++;
      assert.deepEqual(args, [photos[1].bytes]);
      return { ...label, model_used: 'test-reader' };
    }
  };
  await assert.rejects(predictOcrFiles({ validationFile, models: { ...models, photoModels: ['other'] },
    recognizer: nextReader, resumeFile: partial, outFile: resumed }), /другой выборке или настройке модели/);
  assert.equal(resumedCalls, 0);
  assert.equal(fs.existsSync(resumed), false);

  const summary = await predictOcrFiles({ validationFile, models, recognizer: nextReader, resumeFile: partial, outFile: resumed });
  assert.deepEqual(summary, { photos: 2, reused: 1, recognized: 1 });
  assert.equal(resumedCalls, 1);
  const scores = evaluateOcrFiles(validationFile, resumed);
  assert.deepEqual(scores.candidate?.wholeInvoices, { correct: 2, total: 2 });
  assert.equal(fs.readFileSync(partial, 'utf8'), `${saved}{"image":`);
  await assert.rejects(predictOcrFiles({ validationFile, models, recognizer: nextReader, outFile: resumed }), { code: 'EEXIST' });
  assert.equal(resumedCalls, 1);
});

test('predictor refuses a changed or redirected photo before calling the recognizer', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-ocr-predict-input-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { validationFile, photos } = makeValidation(dir, 1);
  const outFile = path.join(dir, 'predictions.jsonl');
  const recognize = t.mock.fn(async () => label);
  fs.writeFileSync(path.join(dir, photos[0].image), 'different contents');
  await assert.rejects(predictOcrFiles({ validationFile, outFile, models, recognizer: { recognize } }), /изменилось/);
  assert.equal(fs.readFileSync(outFile, 'utf8'), '');

  fs.writeFileSync(validationFile, JSON.stringify({ image: '../outside.jpg', expected: label }));
  await assert.rejects(predictOcrFiles({ validationFile, outFile: path.join(dir, 'other.jsonl'), models, recognizer: { recognize } }), /prepare:ocr/);
  assert.equal(recognize.mock.callCount(), 0);
});
