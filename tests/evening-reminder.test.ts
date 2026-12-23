import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EveningReminder, type ReminderMessage } from '../src/bot/evening-reminder.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { InvoiceData } from '../src/types/index.js';

const CHAT = 123;
const MINUTE = 60_000;
/** 20:00 in Moscow. */
const EVENING = new Date('2026-12-23T17:00:00Z');

function setup(t: TestContext, start = EVENING) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    suppliers: ['Ферма'],
    products: [{ id: 'onion', name: 'Лук', unit: 'кг', type: 'GOODS' }, { id: 'gloves', name: 'Перчатки', unit: 'уп', type: 'GOODS' }]
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  let clock = start;
  let price = 100;
  const save = (overrides: Partial<InvoiceData> = {}, chatId: number | undefined = CHAT, createdAt = '2026-12-23 10:00:00') => {
    price += 10;
    const { invoiceId } = repo.saveInvoice({
      date: '23.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null,
      items: [{ name: 'Лук', qty: 1, price, sum: price, unit: 'кг', warehouse: 'kitchen', iiko_product_id: 'onion', iiko_product_name: 'Лук' }],
      ...overrides
    }, { chatId, userId: CHAT });
    db.prepare('UPDATE invoices SET created_at = ? WHERE id = ?').run(createdAt, invoiceId);
    return invoiceId;
  };
  const send = async (id: number) => {
    const result = await workflow.confirmAndSync(id);
    assert.equal(result.success, true, result.message);
    return id;
  };
  const documentOf = (id: number) => iiko.documents.get(repo.getIikoDocuments(id)[0].documentId)!;
  const messages: ReminderMessage[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const logs: string[] = [];
  let failSend = false;
  const create = () => new EveningReminder({
    workflow, hourMsk: 20, allowedUserIds: [CHAT, 456],
    send: async message => {
      if (failSend) throw new Error('Telegram недоступен');
      messages.push(message);
    },
    now: () => clock, log: m => logs.push(m),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {}
  });
  return {
    db, repo, iiko, workflow, save, send, documentOf, messages, timers, logs, create, reminder: create(),
    setClock: (next: Date) => { clock = next; }, setFailSend: (value: boolean) => { failSend = value; }
  };
}

const callbacks = (message: ReminderMessage) =>
  message.keyboard.inline_keyboard.flat().map(button => (button as { callback_data?: string }).callback_data);

test('one evening message lists unsent invoices and drafts that nobody posted', async t => {
  const { save, send, messages, reminder } = setup(t);
  const sent = await send(save({ supplier: 'Ферма' }));
  const unsent = save({ supplier: 'Рыба & Ко' });
  assert.equal(await reminder.runOnce(), true);
  assert.equal(messages.length, 1);
  const [message] = messages;
  assert.equal(message.chatId, CHAT);
  assert.match(message.text, /Не отправлены в iiko — 1/);
  assert.match(message.text, new RegExp(`#${unsent}</b> · 23\\.12\\.2026 · Рыба &amp; Ко · 120 ₽`));
  assert.match(message.text, /Черновики не проведены — 1/);
  assert.match(message.text, new RegExp(`#${sent}</b> · 23\\.12\\.2026 · Ферма · 110 ₽ · iiko №DOC-0001`));
  assert.deepEqual(callbacks(message), [`work_invoice:${unsent}`, `work_invoice:${sent}`]);
});

test('nothing is sent when every invoice is posted, rejected or deleted in iiko', async t => {
  const { repo, save, send, documentOf, messages, reminder } = setup(t);
  documentOf(await send(save())).status = 'PROCESSED';
  documentOf(await send(save())).status = 'DELETED';
  repo.updateInvoiceStatus(save(), 'rejected');
  assert.equal(await reminder.runOnce(), true);
  assert.deepEqual(messages, []);
});

test('a posted document is not read from iiko again the next day', async t => {
  const { iiko, save, send, documentOf, setClock, reminder } = setup(t);
  documentOf(await send(save())).status = 'PROCESSED';
  let reads = 0;
  const read = iiko.getDocument.bind(iiko);
  iiko.getDocument = id => { reads++; return read(id); };
  await reminder.runOnce();
  setClock(new Date(EVENING.getTime() + 24 * 60 * MINUTE));
  await reminder.runOnce();
  assert.equal(reads, 1);
});

test('a split invoice stays in the reminder until both documents are posted', async t => {
  const { iiko, save, send, messages, reminder } = setup(t);
  await send(save({ items: [
    { name: 'Лук', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen', iiko_product_id: 'onion', iiko_product_name: 'Лук' },
    { name: 'Перчатки', qty: 1, price: 50, sum: 50, unit: 'уп', warehouse: 'household', iiko_product_id: 'gloves', iiko_product_name: 'Перчатки' }
  ] }));
  assert.equal(iiko.documents.size, 2);
  [...iiko.documents.values()][0].status = 'PROCESSED';
  await reminder.runOnce();
  assert.match(messages[0].text, /Черновики не проведены — 1/);
});

test('an uncertain send asks to check iiko, a queued one is left to the queue', async t => {
  const { repo, workflow, save, messages, reminder } = setup(t);
  const uncertain = save();
  repo.reserveForIiko(uncertain, repo.getInvoice(uncertain)!.invoice.raw_json);
  assert.equal(repo.getInvoice(uncertain)!.invoice.status, 'needs_review');
  const queued = save();
  workflow.sendQueue.add(queued, repo.getInvoiceVersion(queued)!);
  await reminder.runOnce();
  assert.match(messages[0].text, new RegExp(`#${uncertain}</b>.*проверьте, создан ли черновик`));
  assert.deepEqual(callbacks(messages[0]), [`work_invoice:${uncertain}`]);
});

test('every chat gets only its own invoices, a chat without access gets nothing', async t => {
  const { save, messages, reminder } = setup(t);
  const mine = save();
  const group = save({}, -100500);
  save({}, 999);
  await reminder.runOnce();
  assert.deepEqual(messages.map(m => [m.chatId, callbacks(m)]).sort(), [
    [-100500, [`work_invoice:${group}`]], [CHAT, [`work_invoice:${mine}`]]
  ].sort());
});

test('invoices older than two weeks are not repeated', async t => {
  const { save, messages, reminder } = setup(t);
  save({}, CHAT, '2026-12-01 10:00:00');
  await reminder.runOnce();
  assert.deepEqual(messages, []);
});

test('a long list is cut and tells where the rest is', async t => {
  const { save, messages, reminder } = setup(t);
  for (let i = 0; i < 11; i++) save();
  await reminder.runOnce();
  assert.match(messages[0].text, /Не отправлены в iiko — 11/);
  assert.match(messages[0].text, /И ещё 3 — \/work/);
  assert.equal(callbacks(messages[0]).length, 8);
});

test('a restart the same evening does not repeat the reminder', async t => {
  const { save, messages, create, reminder } = setup(t);
  save();
  await reminder.runOnce();
  await create().runOnce();
  assert.equal(messages.length, 1);
});

test('when iiko does not answer the reminder waits, and the last attempt names what was not checked', async t => {
  const { iiko, save, send, messages, reminder } = setup(t);
  const sent = await send(save());
  save();
  iiko.getDocument = async () => { throw new Error('timeout'); };
  assert.equal(await reminder.runOnce(), false);
  assert.equal(messages.length, 0);
  assert.equal(await reminder.runOnce(true), true);
  assert.match(messages[0].text, /Не отправлены в iiko — 1/);
  assert.match(messages[0].text, new RegExp(`Не удалось проверить в iiko: #${sent}`));
  assert.doesNotMatch(messages[0].text, /не проведены/);
});

test('a failed Telegram send is repeated later', async t => {
  const { save, messages, setFailSend, reminder } = setup(t);
  save();
  setFailSend(true);
  assert.equal(await reminder.runOnce(), false);
  setFailSend(false);
  assert.equal(await reminder.runOnce(), true);
  assert.equal(messages.length, 1);
});

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

test('the timer waits for 20:00 in Moscow, retries twice and then plans the next day', async t => {
  const { save, setFailSend, setClock, timers, reminder } = setup(t, new Date('2026-12-23T15:00:00Z'));
  save();
  setFailSend(true);
  reminder.start();
  assert.equal(timers[0].ms, 120 * MINUTE);
  setClock(EVENING);
  for (let i = 0; i < 3; i++) {
    timers.at(-1)!.fn();
    await settle();
  }
  assert.deepEqual(timers.map(timer => timer.ms / MINUTE), [120, 15, 15, 24 * 60]);
});

test('a start shortly after 20:00 catches up, a late one waits for tomorrow', async t => {
  const { setClock, timers, create } = setup(t);
  setClock(new Date('2026-12-23T18:30:00Z'));
  create().start();
  assert.equal(timers.at(-1)!.ms, MINUTE);
  setClock(new Date('2026-12-23T20:30:00Z'));
  create().start();
  assert.equal(timers.at(-1)!.ms, 20.5 * 60 * MINUTE);
});

test('stop during a run plans nothing more', async t => {
  const { save, timers, reminder } = setup(t);
  save();
  reminder.start();
  timers[0].fn();
  reminder.stop();
  await settle();
  assert.equal(timers.length, 1);
});

test('a database created before reminders is upgraded and keeps its documents', t => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-')), 'invoices.db');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const before = getDatabase(file);
  before.exec('ALTER TABLE iiko_documents DROP COLUMN settled; DROP TABLE evening_reminders;');
  const { invoiceId } = new InvoicesRepository(before).saveInvoice({
    date: '23.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items: []
  }, { chatId: CHAT });
  before.prepare("INSERT INTO iiko_documents VALUES (?, 'kitchen', 'guid', '0001')").run(invoiceId);
  before.close();
  const after = getDatabase(file);
  const repo = new InvoicesRepository(after);
  assert.deepEqual(repo.getIikoDocuments(invoiceId), [{ warehouse: 'kitchen', number: '0001', documentId: 'guid' }]);
  repo.markDocumentsSettled(invoiceId);
  repo.markReminded(CHAT, '2026-12-23');
  after.close();
});
