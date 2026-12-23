import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createBot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { GeminiInvoiceRecognizer } from '../src/gemini/recognizer.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { MAX_PDF_BYTES, renderPdf } from '../src/workflow/pdf-preview.js';
import type { InvoiceData } from '../src/types/index.js';
import { makePdf } from './helpers/pdf.js';
import { webAppFetch } from './helpers/webapp-request.js';

const from = { id: config.telegram.allowedUserIds[0] ?? 123, is_bot: false, first_name: 'Закупщик' };
const chat = { id: from.id, type: 'private' as const, first_name: from.first_name };
const invoice = (): InvoiceData => ({
  date: '14.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 450,
  items: [{ name: 'Лук', qty: 10, unit: 'кг', price: 45, sum: 450 }]
});

/** Decodes the PNG just enough to look at its size and at the share of dark pixels in a horizontal band. */
function readPng(png: Buffer) {
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 0 ? 1 : 3;
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (width * channels + 1));
  const dark = (fromRow: number, toRow: number) => {
    let count = 0;
    for (let y = Math.floor(fromRow * height); y < Math.floor(toRow * height); y++) {
      assert.equal(raw[y * (width * channels + 1)], 0, 'rows are stored without a filter');
      for (let x = 0; x < width; x++) if (raw[y * (width * channels + 1) + 1 + x * channels] < 100) count++;
    }
    return count;
  };
  return { width, height, dark };
}

function setup(t: TestContext) {
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-pdf-'));
  t.after(() => fs.rmSync(photosDir, { recursive: true, force: true }));
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const recognizer = new GeminiInvoiceRecognizer();
  const recognize = t.mock.method(recognizer, 'recognize', async (_file: Buffer) => invoice());
  const repo = new InvoicesRepository(db);
  const workflow = new InvoiceWorkflow({ repo, recognizer, iiko: new InMemoryIikoTransport({ demo: true }), photosDir });
  const bot = createBot(workflow);
  bot.botInfo = {
    id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot', can_join_groups: true,
    can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false
  };
  const sent: Array<{ method: string; payload: any }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload });
    return { ok: true, result: method === 'getFile' ? { file_path: 'docs/file.pdf' } : { message_id: 500 + sent.length, date: 0, chat } } as any;
  });
  let update = 0;
  const sendFile = (file: Buffer, document: object = {}) => {
    t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(file)));
    return bot.handleUpdate({ update_id: ++update, message: { message_id: 700 + update, date: 0, from, chat, document: {
      file_id: 'doc', file_unique_id: 'u', file_name: 'УПД 15.PDF', mime_type: 'application/pdf', file_size: file.length, ...document } } });
  };
  const tap = (data: string) => bot.handleUpdate({ update_id: ++update,
    callback_query: { id: String(update), from, chat_instance: 'x', data,
      message: { message_id: 50, date: 0, from: bot.botInfo, chat, text: 'Накладная' } } });
  const until = async (pattern: RegExp) => {
    const found = () => sent.find(call => pattern.test(String(call.payload.text ?? '')));
    for (let i = 0; i < 250 && !found(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(found(), `${pattern}: ${JSON.stringify(sent.map(call => call.payload.text))}`);
  };
  const process = (file: Buffer) => workflow.processPhotoInvoice({ photoBuffer: file, photoFileId: 'doc', chatId: chat.id, userId: from.id });
  return { photosDir, repo, workflow, recognize, sent, sendFile, tap, until, process };
}

test('every page of a PDF is drawn one under another', async () => {
  const one = readPng(await renderPdf(makePdf(['INVOICE'])));
  assert.ok(one.width >= 1000, 'text stays readable when zoomed');
  assert.ok(Math.abs(one.height / one.width - 842 / 595) < 0.02);
  assert.ok(one.dark(0, 0.3) > 500, 'the text is drawn');
  assert.equal(one.dark(0.4, 0.95), 0, 'the background is white');

  const three = readPng(await renderPdf(makePdf(['ONE', 'TWO', 'THREE'])));
  for (const page of [0, 1, 2]) assert.ok(three.dark(page / 3, (page + 0.3) / 3) > 300, `page ${page + 1}`);
  assert.ok(three.width * three.height <= 8_100_000);
  const ten = readPng(await renderPdf(makePdf(Array(10).fill('PAGE'))));
  assert.ok(ten.width * ten.height <= 8_100_000, 'a long file does not take all the memory');
});

test('files the bot cannot read are explained in plain words', async () => {
  await assert.rejects(renderPdf(makePdf(['SECRET'], { encrypted: true })), /защищён паролем/);
  await assert.rejects(renderPdf(Buffer.from('%PDF-1.4\nброшено на середине')), /Не удалось открыть PDF/);
  await assert.rejects(renderPdf(makePdf(Array(11).fill('PAGE'))), /11 страниц/);
  assert.ok(readPng(await renderPdf(makePdf(['AFTER']))).dark(0, 0.3) > 300, 'a bad file does not break the next one');
});

test('a PDF from the chat becomes an invoice, the model gets the file itself', async t => {
  const { recognize, sendFile, until, sent, photosDir } = setup(t);
  const file = makePdf(['UPD', 'PAGE 2']);
  await sendFile(file);
  await until(/Накладная #\d+/);
  assert.deepEqual(recognize.mock.calls[0].arguments[0], file);
  assert.deepEqual(fs.readdirSync(photosDir).sort(), ['1.pdf', '1.png']);
  assert.equal(sent.some(call => /не изображение/.test(String(call.payload.text))), false);
});

test('a PDF is recognized by its name when Telegram does not know the type', async t => {
  const { sendFile, until } = setup(t);
  await sendFile(makePdf(['UPD']), { mime_type: 'application/octet-stream' });
  await until(/Накладная #\d+/);
});

test('a protected PDF is refused without asking the model', async t => {
  const { recognize, repo, sendFile, until } = setup(t);
  await sendFile(makePdf(['SECRET'], { encrypted: true }));
  await until(/защищён паролем/);
  assert.equal(recognize.mock.callCount(), 0);
  assert.equal(repo.getInvoice(1), null);
});

test('a PDF that is too big is refused before it is downloaded', async t => {
  const { recognize, sent, sendFile } = setup(t);
  await sendFile(makePdf(['BIG']), { file_size: MAX_PDF_BYTES + 1 });
  assert.match(sent.find(call => call.method === 'sendMessage')?.payload.text, /больше 14 МБ/);
  assert.equal(sent.some(call => call.method === 'getFile'), false);
  assert.equal(recognize.mock.callCount(), 0);
});

test('the Mini App shows the pages as a picture, also after the local copy is gone', async t => {
  const { workflow, process, photosDir } = setup(t);
  const file = makePdf(['UPD']);
  const { invoiceId } = await process(file);
  const request = webAppFetch(createWebAppRequestHandler(workflow, { requireAuth: false, downloadInvoicePhoto: async () => file }));
  const show = async () => {
    const response = await request(`/api/invoice/${invoiceId}/photo`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    return readPng(Buffer.from(await response.arrayBuffer()));
  };
  assert.ok((await show()).dark(0, 0.3) > 300);
  for (const name of fs.readdirSync(photosDir)) fs.unlinkSync(path.join(photosDir, name));
  assert.ok((await show()).dark(0, 0.3) > 300);
});

test('the photo button in the chat sends the original PDF', async t => {
  const { process, sent, tap, photosDir } = setup(t);
  const { invoiceId } = await process(makePdf(['UPD']));
  await tap(`view_photo:${invoiceId}`);
  assert.equal(sent.some(call => call.method === 'sendPhoto'), false);
  assert.equal(sent.find(call => call.method === 'sendDocument')?.payload.document.filename, `Накладная ${invoiceId}.pdf`);

  sent.length = 0;
  for (const name of fs.readdirSync(photosDir)) fs.unlinkSync(path.join(photosDir, name));
  await tap(`view_photo:${invoiceId}`);
  assert.ok(sent.some(call => call.payload.document === 'doc' || call.payload.photo === 'doc'), 'falls back to the file in Telegram');
});

test('recognizing again reads the original PDF, not the picture of its pages', async t => {
  const { workflow, recognize, process, photosDir } = setup(t);
  const file = makePdf(['UPD', 'PAGE 2']);
  const { invoiceId } = await process(file);
  const rotated = fs.readFileSync(path.join(photosDir, `${invoiceId}.png`));
  for (const photoBuffer of [undefined, rotated]) {
    const result = await workflow.reprocessPhotoInvoice(invoiceId, { photoBuffer });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(recognize.mock.calls.at(-1)?.arguments[0], file);
  }
  assert.deepEqual(fs.readdirSync(photosDir).sort(), [`${invoiceId}.pdf`, `${invoiceId}.png`]);
});

test('Gemini receives the PDF as a PDF and reads all its pages', async t => {
  const recognizer = new GeminiInvoiceRecognizer('test-key', ['gemini-test']);
  const bodies: any[] = [];
  t.mock.method(recognizer as any, 'executeGenerateContent', async (body: any) => { bodies.push(body); return invoice(); });
  await recognizer.recognize(makePdf(['UPD']));
  await recognizer.recognize(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  const [pdf, photo] = bodies.map(body => body.contents[0].parts);
  assert.equal(pdf[1].inline_data.mime_type, 'application/pdf');
  assert.match(pdf[0].text, /со всех страниц/);
  assert.equal(photo[1].inline_data.mime_type, 'image/jpeg');
  assert.doesNotMatch(photo[0].text, /со всех страниц/);
});

test('a unit price rounded to kopecks in a PDF is not reported as a conflict, a real one is', async t => {
  const { workflow, recognize, process } = setup(t);
  const lines = (): InvoiceData => ({ ...invoice(), total_written: 1834.56, items: [
    { name: 'Сыр', qty: 7, unit: 'кг', price: 176.37, sum: 1234.56 }, // 7 × 176,37 = 1234,59
    { name: 'Лук', qty: 10, unit: 'кг', price: 54.55, sum: 600 }      // the price before VAT
  ] });
  recognize.mock.mockImplementation(async () => lines());
  const { invoiceId, data } = await process(makePdf(['UPD']));
  const check = (items: InvoiceData['items']) => {
    assert.deepEqual(items.map(item => item.sum), [1234.56, 600]);
    assert.ok(Math.abs(items[0].price - 1234.56 / 7) < 1e-9);
    assert.equal(items[1].price, 54.55);
  };
  check(data.items);
  const again = await workflow.reprocessPhotoInvoice(invoiceId);
  check(again.data!.items);

  const photo = await process(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  assert.equal(photo.data.items[0].price, 176.37, 'a photo may hide a misread digit, so it is still checked by hand');
  const photoAgain = await workflow.reprocessPhotoInvoice(photo.invoiceId);
  assert.deepEqual(photoAgain.data!.items.map(item => item.sum), [1234.56, 600], 'reading a photo again keeps the printed sums too');
});
