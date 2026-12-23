import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBot } from '../src/bot/bot.js';
import { showMiniAppInvoiceRejected } from '../src/bot/invoice-card.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { prepareOcrDataset } from '../src/scripts/prepare-ocr-dataset.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData } from '../src/types/index.js';

const from = { id: config.telegram.allowedUserIds[0] ?? 123, is_bot: false, first_name: 'Сотрудник' };
const chat = { id: from.id, type: 'private' as const, first_name: from.first_name };
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
const sheet = (name: string, price: number): InvoiceData => ({
  date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: price,
  items: [{ name, qty: 1, price, sum: price, unit: 'кг', warehouse: 'kitchen' }]
});

function setup(t: TestContext, dbPath = ':memory:') {
  const photosDir = mkdtempSync(join(tmpdir(), 'iiko-merged-'));
  t.after(() => rmSync(photosDir, { recursive: true, force: true }));
  const db = getDatabase(dbPath === ':memory:' ? dbPath : join(photosDir, dbPath));
  const repo = new InvoicesRepository(db);
  let recognized = 0;
  const recognizer = {
    recognize: async () => { recognized++; return sheet('Перечитано', 1); },
    recognizeVoice: async () => { throw new Error('unused'); },
    recognizeEdit: async () => { throw new Error('unused'); },
    recognizeVoiceEdit: async () => { throw new Error('unused'); }
  };
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko: new InMemoryIikoTransport(), photosDir });
  const save = (name: string, price: number, photo = true) => {
    const data = sheet(name, price);
    const { invoiceId } = repo.saveInvoice(data, { chatId: chat.id, userId: from.id, cardMessageId: 50,
      ...(photo ? { photoFileId: `file-${name}`, recognitionSource: data } : {}) });
    if (photo) writeFileSync(join(photosDir, `${invoiceId}.jpg`), jpeg);
    return invoiceId;
  };
  return { db, repo, workflow, photosDir, save, recognized: () => recognized };
}

test('a merged invoice keeps the photos of all its sheets', t => {
  const { workflow, save } = setup(t);
  const [first, second, third] = [save('Лук', 100), save('Мясо', 200), save('Сыр', 300)];
  assert.deepEqual(workflow.editorInvoice(first)?.photoSheets, [first]);
  // The second sheet already carries the third one: the whole chain must follow it.
  assert.equal(workflow.mergeInvoices(second, third).success, true);
  assert.equal(workflow.mergeInvoices(first, second).success, true);
  const editor = workflow.editorInvoice(first)!;
  assert.deepEqual(editor.photoSheets, [first, second, third]);
  assert.equal(editor.merged, true);
  assert.equal(workflow.editorInvoice(second)?.mergedInto, first);
  assert.equal(workflow.editorInvoice(third)?.mergedInto, first);
});

test('a voice invoice merged with a photo sheet gets that photo', t => {
  const { workflow, save } = setup(t);
  const voice = save('Лук', 100, false);
  const photo = save('Мясо', 200);
  assert.equal(workflow.getInvoiceCard(voice)?.hasPhoto, false);
  workflow.mergeInvoices(voice, photo);
  assert.equal(workflow.getInvoiceCard(voice)?.hasPhoto, true);
  assert.deepEqual(workflow.editorInvoice(voice)?.photoSheets, [photo]);
});

test('recognizing a merged invoice again is refused instead of dropping the other sheets', async t => {
  const { repo, workflow, save, recognized } = setup(t);
  const [first, second] = [save('Лук', 100), save('Мясо', 200)];
  workflow.mergeInvoices(first, second);
  const result = await workflow.reprocessPhotoInvoice(first);
  assert.equal(result.success, false);
  assert.match(result.message, /нескольких листов/);
  assert.equal(recognized(), 0);
  assert.deepEqual(repo.getInvoiceData(first)?.items.map(item => item.name), ['Лук', 'Мясо']);
});

test('the chat calls a merged sheet merged, not rejected', async t => {
  const { workflow, save } = setup(t);
  const [first, second] = [save('Лук', 100), save('Мясо', 200)];
  workflow.mergeInvoices(first, second);
  const texts: string[] = [];
  const bot = createBot(workflow);
  bot.botInfo = { id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot' } as any;
  bot.api.config.use(async (_prev, _method, payload: any) => {
    if (payload.text) texts.push(payload.text);
    return { ok: true, result: { message_id: 60 } } as any;
  });
  await showMiniAppInvoiceRejected(bot, workflow, second);
  const command = `/invoice ${second}`;
  await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 0, from, chat, text: command,
    entities: [{ type: 'bot_command', offset: 0, length: 8 }] } });
  await bot.handleUpdate({ update_id: 2, message: { message_id: 2, date: 0, from, chat, text: '/history',
    entities: [{ type: 'bot_command', offset: 0, length: 8 }] } });
  assert.equal(texts.length, 3);
  for (const text of texts.slice(0, 2)) {
    assert.match(text, new RegExp(`Объединена с накладной #${first}`));
    assert.doesNotMatch(text, /отклонена/i);
  }
  assert.match(texts[2], new RegExp(`📎 <b>#${second}</b>`));
});

test('the photo button in the chat sends every sheet', async t => {
  const { workflow, save } = setup(t);
  const [first, second] = [save('Лук', 100), save('Мясо', 200)];
  workflow.mergeInvoices(first, second);
  const captions: string[] = [];
  const bot = createBot(workflow);
  bot.botInfo = { id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot' } as any;
  bot.api.config.use(async (_prev, method, payload: any) => {
    if (method === 'sendPhoto') captions.push(payload.caption);
    return { ok: true, result: { message_id: 60 } } as any;
  });
  await bot.handleUpdate({ update_id: 1, callback_query: { id: 'photo', from, chat_instance: 'test', data: `view_photo:${first}`,
    message: { message_id: 50, date: 0, from: bot.botInfo, chat, text: 'Накладная' } } });
  assert.equal(captions.length, 2);
  assert.match(captions[0], /лист 1 из 2/i);
  assert.match(captions[1], /лист 2 из 2/i);
});

test('the invoice list tells merged sheets from rejected ones', t => {
  const { workflow, save } = setup(t);
  const [first, second] = [save('Лук', 100), save('Мясо', 200)];
  workflow.mergeInvoices(first, second);
  const list = workflow.getRecentInvoicesWithData(10);
  assert.equal(list.find(entry => entry.id === second)?.mergedInto, first);
  assert.equal(list.find(entry => entry.id === first)?.mergedInto, undefined);
});

test('/stats counts a merged invoice once and does not call its sheets corrections', t => {
  const { repo, workflow, save } = setup(t);
  const [first, second] = [save('Лук', 100), save('Мясо', 200)];
  workflow.mergeInvoices(first, second);
  repo.updateInvoiceStatus(first, 'synced', '0901');
  const report = workflow.qualityReport(30);
  assert.deepEqual([report.recognized, report.sent, report.rejected, report.added, report.clean], [1, 1, 0, 0, 1]);
});

test('merged invoices stay out of the recognition dataset', t => {
  const { db, repo, workflow, photosDir, save } = setup(t, 'invoices.db');
  const [first, second] = [save('Лук', 100), save('Мясо', 200)];
  workflow.mergeInvoices(first, second);
  repo.updateInvoiceStatus(first, 'synced', '0901');
  db.close();
  assert.equal(prepareOcrDataset({ dbPath: join(photosDir, 'invoices.db'), photosDir }).approvedInvoices, 0);
});
