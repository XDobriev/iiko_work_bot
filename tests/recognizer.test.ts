import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectImageMimeType,
  GEMINI_INVOICE_RESPONSE_SCHEMA,
  GEMINI_PHOTO_RESPONSE_SCHEMA,
  GeminiInvoiceRecognizer
} from '../src/gemini/recognizer.js';
import { InvoiceDataSchema } from '../src/types/index.js';

test('detectImageMimeType detects JPEG, PNG, WEBP and falls back to JPEG', () => {
  // JPEG magic bytes: FF D8 FF
  const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  assert.strictEqual(detectImageMimeType(jpegBuf), 'image/jpeg');

  // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.strictEqual(detectImageMimeType(pngBuf), 'image/png');

  // WEBP: RIFF + 4 bytes + WEBP
  const webpBuf = Buffer.from('RIFF1234WEBPVP8 ', 'ascii');
  assert.strictEqual(detectImageMimeType(webpBuf), 'image/webp');

  // Unknown buffer -> fallback to image/jpeg
  const unknownBuf = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  assert.strictEqual(detectImageMimeType(unknownBuf), 'image/jpeg');
});

test('GEMINI_INVOICE_RESPONSE_SCHEMA defines required schema fields', () => {
  assert.strictEqual(GEMINI_INVOICE_RESPONSE_SCHEMA.type, 'OBJECT');
  assert.ok(GEMINI_INVOICE_RESPONSE_SCHEMA.properties.date);
  assert.ok(GEMINI_INVOICE_RESPONSE_SCHEMA.properties.supplier);
  assert.equal(GEMINI_PHOTO_RESPONSE_SCHEMA.properties.supplier_invoice_number.type, 'STRING');
  assert.ok(GEMINI_INVOICE_RESPONSE_SCHEMA.properties.warehouse);
  assert.ok(GEMINI_INVOICE_RESPONSE_SCHEMA.properties.items);
  assert.deepStrictEqual(GEMINI_INVOICE_RESPONSE_SCHEMA.required, ['date', 'supplier', 'warehouse', 'items']);
});

test('a disputed quantity triggers another photo reading even when both readings have the same total', async t => {
  const recognizer = new GeminiInvoiceRecognizer('fake-key', {
    photoModels: ['fast-lite'], complexModels: ['deep-pro']
  });
  const source = { date: '15.11.2026', supplier: 'Ферма', supplier_invoice_number: ' 00А-27/3 ', warehouse: 'kitchen', total_written: 240 };
  const prompts: string[] = [];
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    prompts.push(body.contents[0].parts[0].text);
    assert.deepEqual(body.generationConfig.responseSchema, GEMINI_PHOTO_RESPONSE_SCHEMA);
    models.push(new URL(input).pathname.split('/').pop()?.split(':')[0] || '');
    const item = models.length === 1
      ? { name: 'Лук', unit: 'кг', qty: 20, price: 12, sum: 240, ocr_uncertain_fields: ['qty'] }
      : { name: 'Лук', unit: 'кг', qty: 2, price: 120, sum: 240, ocr_uncertain_fields: [] };
    const text = JSON.stringify({ ...source, ocr_uncertain_fields: [], items: [item] });
    return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
  });

  const result = await recognizer.recognize(Buffer.from([0xff, 0xd8, 0xff]));
  assert.deepEqual(models, ['fast-lite', 'deep-pro']);
  assert.equal(result.supplier_invoice_number, '00А-27/3');
  assert.match(prompts[1], /Прочитай накладную заново с изображения/);
  assert.equal(result.items[0].qty, 20);
  assert.equal(result.items[0].sum, 240);
  assert.deepEqual(result.items[0].ocr_uncertain_fields, ['qty', 'price']);
});

test('a repeat reading cannot pick its own disputed grand total to win a comparison', async t => {
  const recognizer = new GeminiInvoiceRecognizer('fake-key', ['mock-reader']);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    const text = JSON.stringify({
      date: '15.11.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: calls === 1 ? 200 : 300,
      items: [{ name: 'Лук', unit: 'кг', qty: calls === 1 ? 2 : 6, price: 50, sum: calls === 1 ? 100 : 300 }]
    });
    return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
  });
  const result = await recognizer.recognize(Buffer.from([0xff, 0xd8, 0xff]));
  assert.equal(calls, 2);
  assert.equal(result.total_written, 200);
  assert.equal(result.items[0].qty, 2);
  assert.deepEqual(result.ocr_uncertain_fields, ['total_written']);
  assert.deepEqual(result.items[0].ocr_uncertain_fields, ['qty', 'sum']);
});

test('InvoiceDataSchema validates compliant JSON and gracefully sanitizes fields', () => {
  const validJson = {
    date: '14.11.2026',
    supplier: 'Бойня',
    warehouse: 'kitchen',
    items: [
      { name: 'Говядина', qty: 10, price: 600, sum: 6000, unit: 'кг' }
    ],
    total_written: 6000,
    notes: 'Оплата наличными'
  };

  const parsed = InvoiceDataSchema.parse(validJson);
  assert.strictEqual(parsed.supplier, 'Бойня');
  assert.strictEqual(parsed.items.length, 1);
  assert.strictEqual(parsed.items[0].sum, 6000);

  // Sanitizes warehouse aliases
  const household = InvoiceDataSchema.parse({ ...validJson, warehouse: 'Хоз склад (бытовая химия)' });
  assert.strictEqual(household.warehouse, 'household');

  const kitchen = InvoiceDataSchema.parse({ ...validJson, warehouse: 'Продуктовый склад' });
  assert.strictEqual(kitchen.warehouse, 'kitchen');

  // Non-object input rejects
  assert.throws(() => {
    InvoiceDataSchema.parse(null);
  });
  assert.throws(() => {
    InvoiceDataSchema.parse('not a valid json object');
  });
});

test('GeminiInvoiceRecognizer configures candidate models properly', () => {
  const recCustom = new GeminiInvoiceRecognizer('fake-key', ['custom-model-1', 'custom-model-2']);
  assert.deepStrictEqual(recCustom.getCandidateModels(), ['custom-model-1', 'custom-model-2']);

  const recSingle = new GeminiInvoiceRecognizer('fake-key', 'single-primary-model');
  const candidates = recSingle.getCandidateModels();
  assert.strictEqual(candidates[0], 'single-primary-model');
  assert.ok(candidates.length >= 1);

  // Task-specific models via object configuration
  const recTasks = new GeminiInvoiceRecognizer('fake-key', {
    models: ['gen-1'],
    photoModels: ['photo-1', 'photo-2'],
    voiceModels: ['voice-1'],
    complexModels: ['complex-1', 'complex-2']
  });
  assert.deepStrictEqual(recTasks.getCandidateModels('photo'), ['photo-1', 'photo-2']);
  assert.deepStrictEqual(recTasks.getCandidateModels('voice'), ['voice-1']);
  assert.deepStrictEqual(recTasks.getCandidateModels('complex'), ['complex-1', 'complex-2']);
  assert.deepStrictEqual(recTasks.getCandidateModels(), ['gen-1']);
});

test('InvoiceDataSchema preserves model_used field', () => {
  const data = {
    date: '15.11.2026',
    supplier: 'Бойня',
    warehouse: 'kitchen',
    items: [{ name: 'Мясо', qty: 1, price: 500, sum: 500 }],
    model_used: 'gemini-3.5-flash (эскалация)'
  };

  const parsed = InvoiceDataSchema.parse(data);
  assert.strictEqual(parsed.model_used, 'gemini-3.5-flash (эскалация)');
});

test('Cascade escalation triggers and improves total_written discrepancy', async () => {
  const recognizer = new GeminiInvoiceRecognizer('fake-key', {
    photoModels: ['fast-lite'],
    complexModels: ['deep-pro']
  });

  const dummyImage = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  let callCount = 0;
  const modelsPassed: string[][] = [];

  (recognizer as any).executeGenerateContent = async (_body: any, _isVoice: boolean, modelsList: string[]) => {
    callCount++;
    modelsPassed.push(modelsList);

    if (callCount === 1) {
      // Primary model made a digit error (1 vs 7 on qty): 10 * 500 = 5000, but written total is 8500
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [{ name: 'Говядина', qty: 10, price: 500, sum: 5000 }],
        total_written: 8500,
        model_used: 'fast-lite'
      };
    } else {
      // Escalated model fixed the digit (17 * 500 = 8500)
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [{ name: 'Говядина', qty: 17, price: 500, sum: 8500 }],
        total_written: 8500,
        model_used: 'deep-pro'
      };
    }
  };

  const result = await recognizer.recognize(dummyImage);
  assert.strictEqual(callCount, 2, 'Should invoke escalation model');
  assert.deepStrictEqual(modelsPassed[0], ['fast-lite']);
  assert.deepStrictEqual(modelsPassed[1], ['deep-pro']);
  assert.strictEqual(result.model_used, 'deep-pro (эскалация)');
  assert.strictEqual(result.items[0].qty, 17);
  assert.strictEqual(result.items[0].sum, 8500);
});

test('Cascade escalation triggers on empty items and recovers lines', async () => {
  const recognizer = new GeminiInvoiceRecognizer('fake-key', {
    photoModels: ['fast-lite'],
    complexModels: ['deep-pro']
  });

  const dummyImage = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  let callCount = 0;

  (recognizer as any).executeGenerateContent = async () => {
    callCount++;
    if (callCount === 1) {
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [],
        total_written: null,
        model_used: 'fast-lite'
      };
    } else {
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [{ name: 'Форель', qty: 3, price: 1000, sum: 3000 }],
        total_written: 3000,
        model_used: 'deep-pro'
      };
    }
  };

  const result = await recognizer.recognize(dummyImage);
  assert.strictEqual(callCount, 2);
  assert.strictEqual(result.model_used, 'deep-pro (эскалация)');
  assert.strictEqual(result.items.length, 1);
});

test('Cascade escalation triggers on row-level math discrepancy even if total_written is null', async () => {
  const recognizer = new GeminiInvoiceRecognizer('fake-key', {
    photoModels: ['fast-lite'],
    complexModels: ['deep-pro']
  });

  const dummyImage = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  let callCount = 0;

  (recognizer as any).executeGenerateContent = async () => {
    callCount++;
    if (callCount === 1) {
      // Row math is broken: 15 * 580 != 5800
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [{ name: 'Мясо', qty: 15, price: 580, sum: 5800 }],
        total_written: null,
        model_used: 'fast-lite'
      };
    } else {
      // Escalated model fixed the row math: 15 * 580 = 8700
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [{ name: 'Мясо', qty: 15, price: 580, sum: 8700 }],
        total_written: null,
        model_used: 'deep-pro'
      };
    }
  };

  const result = await recognizer.recognize(dummyImage);
  assert.strictEqual(callCount, 2);
  assert.strictEqual(result.model_used, 'deep-pro (эскалация)');
  assert.strictEqual(result.items[0].sum, 8700);
});

test('Cascade escalation falls back to initialResult if escalation does not improve discrepancy', async () => {
  const recognizer = new GeminiInvoiceRecognizer('fake-key', {
    photoModels: ['fast-lite'],
    complexModels: ['deep-pro']
  });

  const dummyImage = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  let callCount = 0;

  (recognizer as any).executeGenerateContent = async () => {
    callCount++;
    if (callCount === 1) {
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [{ name: 'Мясо', qty: 10, price: 500, sum: 5000 }],
        total_written: 6000,
        model_used: 'fast-lite'
      };
    } else {
      // Escalation got even worse or hallucinated 0 items
      return {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [],
        total_written: 6000,
        model_used: 'deep-pro'
      };
    }
  };

  const result = await recognizer.recognize(dummyImage);
  assert.strictEqual(callCount, 2);
  assert.strictEqual(result.model_used, 'fast-lite');
  assert.strictEqual(result.items.length, 1);
});

test('voice edits use voice models and keep photo review notes', async () => {
  const recognizer = new GeminiInvoiceRecognizer('fake-key', {
    models: ['gen-model'],
    voiceModels: ['voice-whisper', 'voice-transcribe']
  });

  let taskUsed = '';
  (recognizer as any).executeEditGenerateContent = async (_body: any, task: string) => {
    taskUsed = task;
    return {
      data: {
        date: '15.11.2026',
        supplier: 'Бойня',
        warehouse: 'kitchen',
        items: [{ name: 'Мясо', qty: 2, price: 500, sum: 1000 }]
      },
      summary: 'Уточнено количество'
    };
  };

  const audioBuf = Buffer.from([0x01, 0x02, 0x03]);
  const result = await recognizer.recognizeVoiceEdit(
    {
      date: '15.11.2026', supplier: 'Бойня', warehouse: 'kitchen', total_written: null, ocr_uncertain_fields: ['supplier'],
      items: [{ name: 'Мясо', qty: 1, price: 500, sum: 500, ocr_uncertain_fields: ['price'] }]
    },
    audioBuf
  );

  assert.strictEqual(taskUsed, 'voice');
  assert.deepEqual(result.data.ocr_uncertain_fields, ['supplier']);
  assert.deepEqual(result.data.items[0].ocr_uncertain_fields, ['price']);
});

/** Answers in turn; the last one repeats. */
function answers(t: import('node:test').TestContext, ...replies: object[]) {
  const prompts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: string, init?: RequestInit) => {
    prompts.push(JSON.parse(String(init?.body)).contents[0].parts[0].text);
    const text = JSON.stringify({ date: '20.12.2026', supplier: 'Ферма', warehouse: 'kitchen', ocr_uncertain_fields: [], ...replies[Math.min(prompts.length, replies.length) - 1] });
    return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
  });
  return prompts;
}
const paperRow = (row: number, name: string, qty: number | null = 1, price: number | null = 100) =>
  ({ row, name, qty, price, sum: null, unit: 'кг', ocr_uncertain_fields: [] });
const readPhoto = () => new GeminiInvoiceRecognizer('fake-key', { photoModels: ['fast-lite'], complexModels: ['deep-pro'] })
  .recognize(Buffer.from([0xff, 0xd8, 0xff]));

test('a blank paper line is listed separately and needs no second reading', async t => {
  const prompts = answers(t, { rows_total: 3, items: [paperRow(1, 'Сыр'), paperRow(2, 'Лук', null, null), paperRow(3, 'Мясо')] });
  const result = await readPhoto();
  assert.equal(prompts.length, 1);
  assert.deepEqual(result.items.map(i => [i.name, i.qty, i.sum]), [['Сыр', 1, 100], ['Мясо', 1, 100]]);
  assert.deepEqual(result.blank_items, ['Лук']);
  assert.equal(result.ocr_uncertain_fields, undefined);
  assert.match(prompts[0], /Не переноси числа из соседних строк/);
});

test('a lost paper line is read again and the complete reading wins', async t => {
  const prompts = answers(t, { rows_total: 3, items: [paperRow(1, 'Сыр'), paperRow(3, 'Мясо')] },
    { rows_total: 3, items: [paperRow(1, 'Сыр'), paperRow(2, 'Лук'), paperRow(3, 'Мясо')] });
  const result = await readPhoto();
  assert.equal(prompts.length, 2);
  assert.deepEqual(result.items.map(i => i.name), ['Сыр', 'Лук', 'Мясо']);
  assert.equal(result.ocr_uncertain_fields, undefined);
  assert.equal('missing_rows' in result, false);
});

test('a line lost in both readings is reported for review', async t => {
  answers(t, { rows_total: 3, items: [paperRow(1, 'Сыр'), paperRow(2, 'Лук')] });
  assert.deepEqual((await readPhoto()).ocr_uncertain_fields, ['items']);
});

test('a photo with only blank lines keeps their names', async t => {
  answers(t, { rows_total: 2, items: [paperRow(1, 'Лук', null, null), paperRow(2, 'Укроп', null, null)] });
  const result = await readPhoto();
  assert.deepEqual([result.items, result.blank_items], [[], ['Лук', 'Укроп']]);
});

test('a skipped number the second reading explains as a blank line is not a lost line', async t => {
  answers(t, { rows_total: 3, items: [paperRow(1, 'Сыр'), paperRow(3, 'Мясо')] },
    { rows_total: 3, items: [paperRow(1, 'Сыр'), paperRow(2, 'Лук', null, null), paperRow(3, 'Мясо')] });
  const result = await readPhoto();
  assert.deepEqual([result.items.length, result.blank_items, result.ocr_uncertain_fields], [2, ['Лук'], undefined]);
});
