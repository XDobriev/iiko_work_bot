import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { compareRecognition } from '../src/workflow/quality-report.js';
import { formatQualityReport } from '../src/bot/formatter.js';
import { createBot } from '../src/bot/bot.js';
import { InvoiceData } from '../src/types/index.js';

const line = (name: string, qty: number, price: number, extra: Partial<InvoiceData['items'][number]> = {}) =>
  ({ name, qty, price, sum: qty * price, unit: 'кг', ...extra });
const invoice = (items: InvoiceData['items'], extra: Partial<InvoiceData> = {}): InvoiceData =>
  ({ date: '02.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items, ...extra });

function setup(iiko = new InMemoryIikoTransport({ products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }] })) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko });
  return { repo, iiko, workflow };
}

/** Saves what the model read, then what was finally sent. */
function sentInvoice(repo: InvoicesRepository, read: InvoiceData, approved: InvoiceData, model = 'flash') {
  const { invoiceId } = repo.saveInvoice(read, { userId: 123, chatId: 123, recognitionSource: read, modelUsed: model });
  repo.updateInvoiceData(invoiceId, approved);
  repo.updateInvoiceStatus(invoiceId, 'synced', `DOC-${invoiceId}`);
  return invoiceId;
}

test('corrections are counted per field, ignoring order and automatic conversions', () => {
  const read = invoice([line('Томаты', 2, 100), line('Агурцы', 3, 50), line('Мусор', 1, 1),
    line('Перчатки', 2, 220, { unit: 'уп' }), line('Мука', 500, 0.1, { unit: 'г' })]);
  const approved = invoice([line('Огурцы', 3, 50), line('Томаты', 4, 100),
    line('Перчатки', 2, 220, { unit: 'шт', package_conversion: { sourceQty: 2, sourceUnit: 'уп',
      unitsPerPackage: 1, targetUnit: 'шт', supplier: 'Ферма', productId: 'g' } }),
    line('Мука', 0.5, 100), line('Соль', 1, 30), line('Перец', 1, 90)], { supplier: 'ИП Ферма' });

  assert.deepEqual(compareRecognition(read, approved), {
    lines: 5, corrected: 2, name: 1, qty: 1, price: 0, sum: 1, added: 2, removed: 1,
    supplierFixed: true, dateFixed: false
  });
});

test('the report counts clean invoices, weak suppliers and models', () => {
  const { repo, workflow } = setup();
  const clean = invoice([line('Томаты', 2, 100)]);
  sentInvoice(repo, clean, clean);
  sentInvoice(repo, invoice([line('Томаты', 2, 100), line('Лук', 1, 30)], { supplier: 'Пчелка' }),
    invoice([line('Томаты', 5, 100), line('Лук', 1, 30)], { supplier: 'Пчелка' }), 'pro');
  const rejected = repo.saveInvoice(clean, { recognitionSource: clean }).invoiceId;
  repo.updateInvoiceStatus(rejected, 'rejected');

  const report = workflow.qualityReport(30);
  assert.deepEqual([report.recognized, report.sent, report.rejected, report.clean], [3, 2, 1, 1]);
  assert.deepEqual([report.lines, report.corrected], [3, 1]);
  assert.deepEqual(report.suppliers, [{ supplier: 'Пчелка', invoices: 1, corrected: 1, lines: 2 }]);
  assert.deepEqual(report.models, [{ model: 'flash', sent: 1, clean: 1 }, { model: 'pro', sent: 1, clean: 0 }]);
});

test('send and recognition failures are recorded without secrets', async () => {
  const failures = ['Нет связи с iiko', 'Не удалось определить поставщика «Х»'];
  let attempt = 0;
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => attempt++ === 0 ? { message: failures[0], retryable: true } : failures[1]
  });
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const broken = {
    recognize: async () => { throw new Error('503 https://x/?key=SECRET123 bot42:AAAA_secret'); }
  } as any;
  const workflow = new InvoiceWorkflow({ repo, iiko, recognizer: broken });

  await assert.rejects(workflow.processPhotoInvoice({ photoBuffer: Buffer.from('x') }));
  const { invoiceId } = repo.saveInvoice(invoice([line('Томаты', 1, 1)]), { userId: 123, chatId: 123 });
  await workflow.confirmAndSync(invoiceId);
  await workflow.confirmAndSync(invoiceId);

  const byKind = Object.fromEntries(workflow.qualityReport(30).failures.map(f => [f.kind, f]));
  assert.equal(byKind.recognition_failed.events, 1);
  assert.doesNotMatch(byKind.recognition_failed.reasons[0].text, /SECRET123|AAAA_secret/);
  assert.deepEqual([byKind.send_no_connection.invoices, byKind.send_rejected.invoices], [1, 1]);
  assert.equal(byKind.send_rejected.reasons[0].text, failures[1]);
});

test('the report reads as a short message and says when nothing failed', () => {
  const { repo, workflow } = setup();
  const clean = invoice([line('Томаты', 2, 100)]);
  sentInvoice(repo, clean, clean);
  const quiet = formatQualityReport(workflow.qualityReport(30));
  assert.match(quiet, /за 30 дней/);
  assert.match(quiet, /Отправлено без правок: <b>1 из 1<\/b> \(100%\)/);
  assert.match(quiet, /Сбоев не было/);
  assert.match(quiet, /Учёт сбоев ведётся с \d{2}\.\d{2}\.\d{4}/);
  assert.doesNotMatch(quiet, /Исправлено|По поставщикам/);

  repo.recordEvent('send_no_connection', 1);
  repo.recordEvent('send_no_connection', 1);
  assert.match(formatQualityReport(workflow.qualityReport(30)), /iiko не отвечала: накладных 1, попыток 2/);
});

test('/stats answers with the report and a shorter period can be chosen', async () => {
  const { workflow } = setup();
  const bot = createBot(workflow);
  bot.botInfo = {
    id: 100, is_bot: true, first_name: 'TestBot', username: 'test_bot', can_join_groups: true,
    can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false
  };
  const sent: any[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'sendMessage') sent.push(payload);
    return { ok: true, result: method === 'sendMessage' ? { message_id: 60 } : true } as any;
  });
  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1, date: 1700000000, text: '/stats 7', entities: [{ type: 'bot_command', offset: 0, length: 6 }],
      from: { id: 123, is_bot: false, first_name: 'T' }, chat: { id: 123, type: 'private', first_name: 'T' }
    }
  });
  assert.match(sent[0].text, /за 7 дней/);
  assert.deepEqual(sent[0].reply_markup.inline_keyboard[0].map((b: any) => b.callback_data), ['stats:7', 'stats:30', 'stats:365']);
});
