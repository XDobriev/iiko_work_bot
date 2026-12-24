import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../src/bot/bot.js';
import { showDraftSearch } from '../src/bot/card-delivery.js';
import { config } from '../src/config.js';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InMemoryIikoTransport, type IikoDraft } from '../src/iiko/transport.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import type { DraftSearchEvent } from '../src/workflow/draft-search.js';
import type { InvoiceData } from '../src/types/index.js';

const from = { id: config.telegram.allowedUserIds[0] ?? 123, is_bot: false, first_name: 'Сотрудник' };
const chat = { id: from.id, type: 'private' as const, first_name: from.first_name };
const botInfo = {
  id: 100, is_bot: true, first_name: 'Бейни', username: 'test_bot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false
} as const;
const CARD = 50;
const onion = { name: 'Лук', qty: 2, price: 100, sum: 200, unit: 'кг', warehouse: 'kitchen' as const, iiko_product_id: 'onion', iiko_product_name: 'Лук' };
const gloves = { name: 'Перчатки', qty: 1, price: 50, sum: 50, unit: 'уп', warehouse: 'household' as const, iiko_product_id: 'gloves', iiko_product_name: 'Перчатки' };

/** What iiko kept although the bot got no answer. */
type Lost = 'whole' | 'empty' | 'nothing';

function setup(t: TestContext) {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const state = { lose: undefined as Lost | undefined, only: undefined as string | undefined };
  const iiko: InMemoryIikoTransport = new InMemoryIikoTransport({
    suppliers: ['Ферма'],
    products: [{ id: 'onion', name: 'Лук', unit: 'кг', type: 'GOODS' }, { id: 'gloves', name: 'Перчатки', unit: 'уп', type: 'GOODS' }],
    failDraft: draft => {
      if (!state.lose || (state.only && draft.data.warehouse !== state.only)) return undefined;
      if (state.lose !== 'nothing') store(draft, state.lose === 'empty');
      return { message: 'Нет связи с iiko', requiresReview: true };
    }
  });
  let lostCount = 0;
  const store = (draft: IikoDraft, empty = false, status = 'DRAFT') => {
    const id = `lost-${++lostCount}`;
    iiko.documents.set(id, { id, number: `09${60 + lostCount}`, status, editable: true, ...iiko.contentOf(empty ? { ...draft, lines: [] } : draft) });
    return iiko.documents.get(id)!;
  };
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const save = (overrides: Partial<InvoiceData> = {}) => repo.saveInvoice({
    date: '23.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: null, items: [onion], ...overrides
  }, { chatId: chat.id, userId: from.id, cardMessageId: CARD }).invoiceId;
  const lose = async (kind: Lost, overrides: Partial<InvoiceData> = {}, only?: string) => {
    const id = save(overrides);
    Object.assign(state, { lose: kind, only });
    assert.equal((await workflow.confirmAndSync(id)).requiresReview, true);
    state.lose = undefined;
    return id;
  };
  const invoice = (id: number) => repo.getInvoice(id)!.invoice;

  const bot = createBot(workflow);
  bot.botInfo = botInfo;
  const sent: Array<{ method: string; payload: any }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload });
    return { ok: true, result: { message_id: 500 + sent.length } } as any;
  });
  let update = 0;
  const tap = (data: string) => bot.handleUpdate({
    update_id: ++update,
    callback_query: { id: String(update), from, chat_instance: 'test', data,
      message: { message_id: CARD, date: 0, chat, text: 'Накладная', from: botInfo } }
  });
  const last = (method: string) => sent.filter(call => call.method === method).at(-1)?.payload;
  return { repo, iiko, workflow, save, lose, store, invoice, bot, sent, tap, last };
}

const actions = (payload: any): string[] => (payload?.reply_markup?.inline_keyboard?.flat() ?? []).map((b: any) => b.callback_data);
const button = (payload: any, name: string) => actions(payload).find(data => data?.split(':')[0] === name);

// --- What the search finds -----------------------------------------------------

test('the draft of a lost answer is found by supplier, date, warehouse and lines', async t => {
  const { workflow, lose } = setup(t);
  const id = await lose('whole');
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome,
    { status: 'found', document: { id: 'lost-1', number: '0961', sum: 200, lineCount: 1, posted: false } });
});

test('a posted document is found too', async t => {
  const { iiko, workflow, lose } = setup(t);
  const id = await lose('whole');
  iiko.documents.get('lost-1')!.status = 'PROCESSED';
  const outcome = (await workflow.draftSearch.run(id))!.outcome;
  assert.ok(outcome.status === 'found' && outcome.document.posted);
});

test('a draft that iiko created without lines is not offered as the finished one', async t => {
  const { workflow, lose } = setup(t);
  const id = await lose('empty');
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome, { status: 'incomplete', numbers: ['0961'] });
});

test('a draft with other lines, date or supplier is not taken for the lost one', async t => {
  const { iiko, workflow, lose } = setup(t);
  const id = await lose('whole');
  const document = iiko.documents.get('lost-1')!;
  document.lines[0] = { ...document.lines[0], qty: 3, sum: 300 };
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome, { status: 'different', numbers: ['0961'] });
  document.date = '2026-12-22';
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome, { status: 'none' });
});

test('drafts of other invoices and deleted ones are skipped', async t => {
  const { iiko, workflow, save, lose } = setup(t);
  assert.equal((await workflow.confirmAndSync(save())).success, true);
  const id = await lose('nothing');
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome, { status: 'none' });
  const second = await lose('whole');
  iiko.documents.get('lost-1')!.status = 'DELETED';
  assert.deepEqual((await workflow.draftSearch.run(second))?.outcome, { status: 'none' });
});

test('two equal drafts are left to the person', async t => {
  const { iiko, workflow, lose } = setup(t);
  const id = await lose('whole');
  iiko.documents.set('copy', { ...structuredClone(iiko.documents.get('lost-1')!), id: 'copy', number: '0999' });
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome, { status: 'many', numbers: ['0961', '0999'] });
});

test('when iiko returned the number only that document counts', async t => {
  const { iiko, repo, workflow, lose } = setup(t);
  const id = await lose('empty');
  repo.updateInvoiceStatus(id, 'needs_review', '0961');
  iiko.documents.set('other', { ...structuredClone(iiko.documents.get('lost-1')!), ...iiko.contentOf({
    data: { date: '23.12.2026', supplier: 'Ферма', warehouse: 'kitchen', items: [onion] } as InvoiceData, lines: [{ ...onion, productId: 'onion' }]
  }), id: 'other', number: '0999' });
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome, { status: 'incomplete', numbers: ['0961'] });
  iiko.documents.delete('lost-1');
  assert.deepEqual((await workflow.draftSearch.run(id))?.outcome, { status: 'none' });
});

test('no answer from iiko is not reported as a missing draft', async t => {
  const { iiko, workflow, lose } = setup(t);
  const id = await lose('whole');
  iiko.listBotDocuments = async () => { throw new Error('fetch failed'); };
  assert.equal((await workflow.draftSearch.run(id))?.outcome.status, 'unavailable');
});

test('only an invoice that waits for a check is searched', async t => {
  const { workflow, save } = setup(t);
  assert.equal(await workflow.draftSearch.run(save()), undefined);
});

test('for a split invoice the search looks for the unconfirmed warehouse', async t => {
  const { iiko, workflow, lose, invoice } = setup(t);
  const id = await lose('whole', { items: [onion, gloves] }, 'household');
  assert.ok(invoice(id).iiko_kitchen_document);
  const outcome = (await workflow.draftSearch.run(id))!.outcome;
  assert.ok(outcome.status === 'found');
  assert.equal(iiko.documents.get(outcome.document.id)!.storageId, 'household');
});

// --- Background attempts -------------------------------------------------------

function background(t: TestContext) {
  const context = setup(t);
  const timers: Array<{ fn: () => void; ms: number }> = [];
  context.workflow.draftSearch.setTimer = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const events: DraftSearchEvent[] = [];
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
  const fire = async () => { timers.at(-1)!.fn(); await settle(); };
  return { ...context, timers, events, fire, start: () => context.workflow.draftSearch.start(async event => { events.push(event); }) };
}

test('after a lost answer the bot searches by itself, three times at most', async t => {
  const { lose, start, timers, events, fire } = background(t);
  start();
  const id = await lose('nothing');
  await fire();
  await fire();
  await fire();
  assert.deepEqual(timers.map(timer => timer.ms), [5_000, 60_000, 300_000]);
  assert.deepEqual(events.map(e => [e.invoiceId, e.search.outcome.status, e.notify]), [[id, 'none', false], [id, 'none', false], [id, 'none', false]]);
});

test('a draft found on a later attempt raises a notification and ends the search', async t => {
  const { iiko, lose, start, timers, events, fire } = background(t);
  start();
  await lose('whole');
  const document = iiko.documents.get('lost-1')!;
  iiko.documents.delete('lost-1');
  await fire();
  iiko.documents.set('lost-1', document);
  await fire();
  assert.deepEqual(events.map(e => [e.search.outcome.status, e.notify]), [['none', false], ['found', true]]);
  assert.equal(timers.length, 2);
});

test('after a restart unfinished checks are searched again', async t => {
  const { lose, start, timers, events, fire } = background(t);
  const id = await lose('whole');
  assert.equal(timers.length, 0, 'nothing runs before start');
  start();
  await fire();
  assert.deepEqual(events.map(e => [e.invoiceId, e.search.outcome.status]), [[id, 'found']]);
});

test('a check finished by hand cancels the background search', async t => {
  const { workflow, invoice, lose, start, timers, events, fire } = background(t);
  start();
  const id = await lose('whole');
  assert.equal(workflow.allowIikoRetry(id, invoice(id).iiko_attempt_token!), true);
  await fire();
  assert.deepEqual(events, []);
  assert.equal(timers.length, 1);
});

// --- Chat ----------------------------------------------------------------------

test('one press links the found draft and closes the invoice', async t => {
  const { repo, iiko, workflow, lose, invoice, tap, last } = setup(t);
  const id = await lose('whole');
  const token = invoice(id).iiko_attempt_token!;
  await tap(`find_draft:${id}:${token}`);
  const card = last('editMessageText');
  assert.match(card.text, /Нашёл черновик №<code>0961<\/code>/);
  assert.match(card.text, /1 поз\. на 200 ₽/);
  assert.equal(button(card, 'link_draft'), `link_draft:${id}:${token}:0961`);
  assert.ok(button(card, 'retry_reviewed') && button(card, 'review_found'), 'manual check stays available');

  await tap(button(card, 'link_draft')!);
  assert.equal(invoice(id).status, 'synced');
  assert.equal(invoice(id).iiko_document_id, '0961');
  assert.deepEqual(repo.getIikoDocuments(id), [{ warehouse: 'kitchen', number: '0961', documentId: 'lost-1' }]);
  assert.equal(iiko.drafts.length, 0, 'nothing is written to iiko');
  assert.equal((await workflow.checkSentInvoice(id)).documents[0].status, 'draft');
});

test('linking is refused when the draft changed or disappeared after the search', async t => {
  const { iiko, lose, invoice, tap, last } = setup(t);
  const id = await lose('whole');
  const token = invoice(id).iiko_attempt_token!;
  iiko.documents.get('lost-1')!.status = 'DELETED';
  await tap(`link_draft:${id}:${token}:0961`);
  assert.equal(invoice(id).status, 'needs_review');
  assert.match(last('editMessageText').text, /не нашёл/);
  await tap(`link_draft:${id}:0000000000000000:0961`);
  assert.equal(invoice(id).status, 'needs_review');
});

test('a found kitchen draft of a split invoice leaves the household part to send', async t => {
  const { repo, workflow, lose, invoice } = setup(t);
  const id = await lose('whole', { items: [onion, gloves] }, 'kitchen');
  const linked = await workflow.linkFoundDraft(id, invoice(id).iiko_attempt_token!, '0961');
  assert.equal(linked, true);
  assert.equal(invoice(id).status, 'confirmed');
  assert.equal(invoice(id).iiko_kitchen_document, '0961');
  assert.deepEqual(repo.getIikoDocuments(id).map(d => [d.warehouse, d.documentId]), [['kitchen', 'lost-1']]);
  const finished = await workflow.confirmAndSync(id);
  assert.equal(finished.success, true, finished.message);
  assert.match(invoice(id).iiko_document_id!, /Кухня: 0961/);
});

test('an empty draft comes with instructions and no link button', async t => {
  const { lose, invoice, tap, last } = setup(t);
  const id = await lose('empty');
  await tap(`find_draft:${id}:${invoice(id).iiko_attempt_token}`);
  const card = last('editMessageText');
  assert.match(card.text, /№<code>0961<\/code> без позиций/);
  assert.match(card.text, /Удалите/);
  assert.equal(button(card, 'link_draft'), undefined);
});

test('a background result updates the card and pings the chat only when asked', async t => {
  const { workflow, lose, bot, sent, last } = setup(t);
  const id = await lose('whole');
  const search = (await workflow.draftSearch.run(id))!;
  await showDraftSearch(bot, workflow, { invoiceId: id, search, notify: false });
  assert.equal(last('editMessageText').message_id, CARD);
  assert.ok(button(last('editMessageText'), 'link_draft'));
  assert.equal(sent.filter(call => call.method === 'sendMessage').length, 0);
  await showDraftSearch(bot, workflow, { invoiceId: id, search, notify: true });
  assert.match(last('sendMessage').text, /нашёлся черновик/i);
  assert.equal(last('sendMessage').reply_parameters.message_id, CARD);
});

test('an invoice opened again still shows what was found', async t => {
  const { workflow, lose, bot, last } = setup(t);
  const id = await lose('whole');
  await workflow.draftSearch.run(id);
  await bot.handleUpdate({ update_id: 900, message: { message_id: 900, date: 0, from, chat, text: `/invoice_${id}`,
    entities: [{ type: 'bot_command', offset: 0, length: `/invoice_${id}`.length }] } });
  assert.ok(button(last('sendMessage'), 'link_draft'));
});

// --- A number typed by hand ------------------------------------------------------

const PROMPT = (id: number) => `Ответьте на это сообщение номером черновика из iikoWeb для накладной #${id}.`;
/** The prompt may be older than the running bot: only its text is known. */
const typeNumber = (bot: ReturnType<typeof setup>['bot'], id: number, text: string, chatOfReply: object = chat) => bot.handleUpdate({
  update_id: 700 + Math.floor(Math.random() * 1e6),
  message: { message_id: 700, date: 0, from, chat: chatOfReply, text,
    reply_to_message: { message_id: 99, date: 0, from: botInfo, chat: chatOfReply, text: PROMPT(id) } }
} as any);

test('a typed number is linked at once when iiko has the same document', async t => {
  const { repo, lose, invoice, bot } = setup(t);
  const id = await lose('whole');
  await typeNumber(bot, id, '№ 0961');
  assert.equal(invoice(id).status, 'synced');
  assert.equal(invoice(id).iiko_document_id, '0961');
  assert.equal(repo.getIikoDocuments(id)[0].documentId, 'lost-1');
});

test('a typed number of another document shows the differences and waits for a decision', async t => {
  const { iiko, lose, invoice, bot, tap, last } = setup(t);
  const id = await lose('whole');
  iiko.documents.get('lost-1')!.lines[0].qty = 3;
  await typeNumber(bot, id, '0961');
  assert.equal(invoice(id).status, 'needs_review');
  const question = last('sendMessage');
  assert.match(question.text, /0961[\s\S]*отличается[\s\S]*«Лук»: в iiko 3/);
  await tap(button(question, 'typed_draft')!);
  assert.equal(invoice(id).status, 'synced');
  assert.equal(invoice(id).iiko_document_id, '0961');
});

test('a mistyped number does not close the invoice', async t => {
  const { iiko, lose, invoice, bot, last } = setup(t);
  const id = await lose('whole');
  await typeNumber(bot, id, '99999999');
  assert.equal(invoice(id).status, 'needs_review');
  assert.match(last('sendMessage').text, /99999999[\s\S]*не нашёл/);
  assert.ok(button(last('sendMessage'), 'typed_draft'));

  iiko.getDocument = async () => { throw new Error('ECONNRESET'); };
  await typeNumber(bot, id, '0961');
  assert.equal(invoice(id).status, 'needs_review');
  assert.match(last('sendMessage').text, /[Нн]е удалось сверить/);
});

test('a number that belongs to another invoice cannot be typed in', async t => {
  const { lose, invoice, bot, last } = setup(t);
  const first = await lose('whole');
  await typeNumber(bot, first, '0961');
  const second = await lose('nothing', { date: '22.12.2026' });
  await typeNumber(bot, second, '0961');
  assert.equal(invoice(second).status, 'needs_review');
  assert.match(last('sendMessage').text, /уже записан за другой накладной/);
  assert.equal(button(last('sendMessage'), 'typed_draft'), undefined);
});

test('a number is not accepted for a finished check, from another chat or as a sentence', async t => {
  const { workflow, lose, invoice, bot, last } = setup(t);
  const id = await lose('whole');
  await typeNumber(bot, id, '0961', { id: -900, type: 'group', title: 'Другой чат' });
  assert.equal(invoice(id).status, 'needs_review');
  await typeNumber(bot, id, 'не нашёл там ничего похожего на эту накладную, посмотрите сами пожалуйста');
  assert.match(last('sendMessage').text, /только номер/);
  workflow.allowIikoRetry(id, invoice(id).iiko_attempt_token!);
  await typeNumber(bot, id, '0961');
  assert.equal(invoice(id).status, 'pending');
  assert.match(last('sendMessage').text, /проверка устарела/i);
});
