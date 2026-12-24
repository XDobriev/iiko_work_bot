import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { HeadlessPresentationAdapter } from '../src/presentation/telegram-adapter.js';
import { parseCaptionOverrides } from '../src/workflow/edit-commands.js';
import { editAppliedText, editPromptText, renderSyncOutcome } from '../src/bot/invoice-card.js';
import { InvoiceData } from '../src/types/index.js';
import type { InvoiceRecognizer } from '../src/gemini/recognizer.js';

const invoice: InvoiceData = {
  date: '16.11.2026',
  supplier: 'Ферма',
  warehouse: 'kitchen',
  total_written: null,
  items: [{ name: 'Лук', qty: 2, price: 50, sum: 100, unit: 'кг' }]
};

function setup() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({
    repo,
    iiko: new InMemoryIikoTransport({ products: [{ id: 'onion', name: 'Лук репчатый', unit: 'кг' }] }),
    presenter: new HeadlessPresentationAdapter(),
    recognizer: {} as InvoiceRecognizer,
    photosDir: './data/test_editor_photos'
  });
  return { repo, workflow };
}

// --- Save from editor --------------------------------------------------------

test('saveFromEditor remembers each line’s chosen product when no explicit mappings are sent', () => {
  const { repo, workflow } = setup();
  const { invoiceId } = repo.saveInvoice(invoice);

  const res = workflow.saveFromEditor(invoiceId, {
    data: { ...invoice, items: [{ ...invoice.items[0], qty: 3, iiko_product_name: 'Лук репчатый', iiko_product_id: 'onion' }] }
  });

  assert.equal(res.success, true);
  assert.equal(repo.getInvoice(invoiceId)?.data.items[0].qty, 3);
  assert.equal(repo.findProductMapping('Лук')?.iikoProductId, 'onion');
});

test('saveFromEditor honors an explicit mappings list (unchecked lines are not remembered)', () => {
  const { repo, workflow } = setup();
  const { invoiceId } = repo.saveInvoice(invoice);

  const res = workflow.saveFromEditor(invoiceId, {
    data: { ...invoice, supplier: 'Ферма 2', items: [{ ...invoice.items[0], iiko_product_name: 'Лук репчатый' }] },
    mappings: []
  });

  assert.equal(res.success, true);
  assert.equal(repo.findProductMapping('Лук'), null);
});

test('saveFromEditor rejects an invalid payload without touching the invoice', () => {
  const { repo, workflow } = setup();
  const { invoiceId } = repo.saveInvoice(invoice);

  const res = workflow.saveFromEditor(invoiceId, { data: { ...invoice, items: [{ name: 'Лук', qty: 1, price: 1, unit: 123 }] } });
  assert.equal(res.success, false);
  assert.match(res.success ? '' : res.message, /валидации/);
  assert.equal(repo.getInvoice(invoiceId)?.data.items[0].qty, 2);
  assert.equal(workflow.canUndo(invoiceId), false);
});

test('saving the same editor payload twice creates a single undo snapshot', () => {
  const { repo, workflow } = setup();
  const { invoiceId } = repo.saveInvoice(invoice);
  const payload = { data: { ...invoice, supplier: 'Ферма Плюс' } };

  assert.equal(workflow.saveFromEditor(invoiceId, payload).success, true);
  assert.equal(workflow.saveFromEditor(invoiceId, payload).success, true);

  assert.equal(workflow.undoEdit(invoiceId).success, true);
  assert.equal(repo.getInvoice(invoiceId)?.data.supplier, 'Ферма');
  assert.equal(workflow.canUndo(invoiceId), false, 'the repeated save must not have pushed a second snapshot');
});

test('editorView bundles invoice, references, matcher analysis and household roots', async () => {
  const { repo, workflow } = setup();
  const { invoiceId } = repo.saveInvoice(invoice);

  const view = await workflow.editorView('latest');
  assert.equal(view?.invoiceId, invoiceId);
  assert.equal(view?.data.supplier, 'Ферма');
  assert.deepEqual(view?.catalogProducts.map(p => p.id), ['onion']);
  assert.equal(view?.matcherAnalysis.items.length, 1);
  assert.ok(view?.householdRoots.includes('перчатк'));
  assert.equal(await workflow.editorView(9999), null);
});

// --- Edit target -------------------------------------------------------------

test('resolveEditTarget prefers the replied card and limits the edit session to its own chat', () => {
  const { repo, workflow } = setup();
  const a = repo.saveInvoice(invoice).invoiceId;
  const b = repo.saveInvoice(invoice).invoiceId;
  workflow.updateInvoiceTelegramMessage(b, -100, 777);

  // Reply to the card message — found by id even though the text has no "#N"
  assert.equal(workflow.resolveEditTarget({ userId: 1, chatId: -100, replyTo: { messageId: 777, text: 'что угодно' } }), b);

  // Reply to an older message that mentions the invoice
  assert.equal(workflow.resolveEditTarget({ userId: 1, chatId: -100, replyTo: { messageId: 1, text: `Редактирование накладной #${a}` } }), a);

  // Unknown id in text is ignored
  assert.equal(workflow.resolveEditTarget({ userId: 1, chatId: -100, replyTo: { messageId: 1, text: 'Накладная #424242' } }), null);

  // A direct reply targets the card, even when another session is open.
  workflow.editSessions.save(1, { invoiceId: a, cardMessageId: 5, chatId: -100 });
  assert.equal(workflow.resolveEditTarget({ userId: 1, chatId: -100, replyTo: { messageId: 777 } }), b);
  // Without a reply a group message is talk, not an edit; in a private chat it belongs to the open session.
  assert.equal(workflow.resolveEditTarget({ userId: 1, chatId: -100 }), null);
  workflow.editSessions.save(1, { invoiceId: a, cardMessageId: 5, chatId: 1 });
  assert.equal(workflow.resolveEditTarget({ userId: 1, chatId: 1 }), a);
  assert.equal(workflow.resolveEditTarget({ userId: 1, chatId: 2 }), null);
});

// --- Sync outcome in chat ----------------------------------------------------

test('Telegram editing keeps long invoice templates out of copyable text', () => {
  const longInvoice = Array.from({ length: 160 }, (_, index) =>
    `${index + 1}. Позиция с длинным названием: 1 кг * 20`).join('\n');
  for (const text of [editPromptText(7, longInvoice), editAppliedText(7, 'Готово', longInvoice, false)]) {
    assert.ok(text.length <= 4096);
    assert.match(text, /Полный список позиций доступен в Mini App/);
    assert.doesNotMatch(text, /<pre><code>/);
  }
  assert.match(editPromptText(7, '1. Лук: 1 кг * 20'), /<pre><code>1\. Лук/);
});

test('renderSyncOutcome: success replaces the card and drops buttons', () => {
  const view = renderSyncOutcome('CARD', { success: true, documentNumber: '0001', isMock: true });
  assert.equal(view.keepButtons, false);
  assert.match(view.cardText || '', /^CARD\n\n✅ <b>Создано в iiko!<\/b>\nНомер накладной: <code>0001<\/code> <i>\(демо-режим\)<\/i>/);
  assert.equal(view.reply, undefined);
});

test('renderSyncOutcome displays elapsed time for both warehouses together', () => {
  const view = renderSyncOutcome('CARD', { success: true, durationMs: 12560,
    documentNumbers: { kitchen: '0001', household: '0002' } });
  assert.match(view.cardText || '', /0001.*0002.*12,6 с/s);
});

test('renderSyncOutcome: partial split shows the kitchen document and does not offer a retry', () => {
  const view = renderSyncOutcome('CARD', {
    success: false, partial: true, isSplit: true, documentNumbers: { kitchen: 'K-1' }, message: 'хоз упал'
  });
  assert.equal(view.keepButtons, false);
  assert.match(view.cardText || '', /Частично создано.*K-1/s);
  assert.match(view.reply || '', /хоз упал/);
});

test('renderSyncOutcome asks staff to verify an uncertain draft before any retry', () => {
  const firstDraft = renderSyncOutcome('CARD', { success: false, requiresReview: true, documentNumber: '0009' });
  assert.equal(firstDraft.keepButtons, false);
  assert.equal(firstDraft.reviewButton, true);
  assert.match(firstDraft.cardText || '', /Проверьте черновик.*0009/s);

  const partial = renderSyncOutcome('CARD', {
    success: false, partial: true, requiresReview: true, documentNumbers: { kitchen: 'K-1' }
  });
  assert.equal(partial.reviewButton, true);
  assert.match(partial.cardText || '', /Результат не подтверждён.*Сначала проверьте/s);
});

test('renderSyncOutcome: unmatched lines and iiko errors keep buttons for a retry', () => {
  assert.equal(renderSyncOutcome('CARD', { success: false, unmatched: ['x'], message: 'm' }).keepButtons, true);
  const err = renderSyncOutcome('CARD', { success: false, message: '<500>', durationMs: 29156 });
  assert.equal(err.keepButtons, true);
  assert.match(err.reply || '', /&lt;500&gt;/);
  assert.match(err.reply || '', /Время попытки 29,2 с/);
});

// --- Caption overrides -------------------------------------------------------

test('parseCaptionOverrides reads warehouse and supplier from a photo caption', () => {
  assert.deepEqual(parseCaptionOverrides('Хоз склад\nПоставщик: ИП Смирнов'), { warehouse: 'household', supplier: 'ИП Смирнов' });
  assert.deepEqual(parseCaptionOverrides('кухня'), { warehouse: 'kitchen' });
  assert.deepEqual(parseCaptionOverrides('обрати внимание на мыло'), {});
  assert.deepEqual(parseCaptionOverrides(undefined), {});
});

test('renderSyncOutcome: a sync already in progress keeps the busy card and is not an iiko error', () => {
  const view = renderSyncOutcome('CARD', { success: false, inProgress: true, message: 'уже отправляется' });
  assert.equal(view.keepButtons, false);
  assert.equal(view.cardText, undefined);
  assert.equal(view.leaveMarkup, true, 'the busy keyboard of the running sync stays as is');
  assert.doesNotMatch(view.reply || '', /Ошибка iiko/);
});

test('renderSyncOutcome keeps a long card within the Telegram limit after appending the status', () => {
  const longCard = '<b>Накладная</b>\n' + 'Позиция x 1 = 100 ₽\n'.repeat(200);
  assert.ok(longCard.length > 3900 && longCard.length <= 4096);
  const view = renderSyncOutcome(longCard, {
    success: true, documentNumber: '0001', isSplit: false,
    unitWarnings: ['Единица «шт» заменена на «кг» для позиции Томаты черри']
  });
  assert.ok(view.cardText!.length <= 4096, `card is ${view.cardText!.length} chars`);
  assert.match(view.cardText!, /Создано в iiko/);
});

test('renderSyncOutcome stays within the limit and keeps the status even with many unit warnings', () => {
  const longCard = '<b>Накладная</b>\n' + 'Позиция x 1 = 100 ₽\n'.repeat(200);
  const warnings = Array.from({ length: 30 }, (_, i) => `Единица «шт» заменена на «кг» для позиции номер ${i + 1} с длинным названием`);
  const view = renderSyncOutcome(longCard, { success: true, documentNumber: '0001', unitWarnings: warnings });
  assert.ok(view.cardText!.length <= 4096, `card is ${view.cardText!.length} chars`);
  assert.match(view.cardText!, /Создано в iiko/);
  assert.match(view.cardText!, /Ещё предупреждений по единицам: 25/);
});
