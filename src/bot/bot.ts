import { Bot, Context, GrammyError, InlineKeyboard, InputFile } from 'grammy';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, backupAdminId } from '../config.js';
import { getDatabase } from '../db/database.js';
import { isCurrentVersion } from '../workflow/invoice-version.js';
import type { TelegramInvoiceInput, TelegramInvoiceQueueEntry } from '../db/telegram-inputs.store.js';
import { DailyBackup } from '../db/backup.js';
import { InvoiceWorkflow, InvoiceReports } from '../workflow/invoice-workflow.js';
import { detectAudioMimeType } from '../gemini/recognizer.js';
import { invoiceDateInMoscow } from '../workflow/invoice-date.js';
import { clampTelegramHtml, formatDailyStats, formatQualityReport, escapeHtml } from './formatter.js';
import type { InvoiceRecord, ModelUsageStat, WarehouseType } from '../types/index.js';
import {
  closedStatusText,
  createDuplicateConfirmKeyboard,
  createEditKeyboard,
  createInvoiceEditorKeyboard,
  createInvoiceKeyboard,
  createPhotoKeyboard,
  createRejectConfirmKeyboard,
  createRejectedKeyboard,
  createSendKeyboard,
  createWarehouseKeyboard,
  downloadTelegramFile,
  editAppliedText,
  chatEditBlock,
  editPromptText,
  privateWebAppUrl,
  updateTelegramInvoiceCard,
  withEditableBlock
} from './invoice-card.js';
import {
  checkConfiguredModels,
  formatModelReportHtml,
  GeminiAutopilot,
  formatAutopilotReportHtml
} from '../gemini/model-selection.js';
import { InvoiceQueue, InvoiceProcessingError } from './invoice-queue.js';
import { registerStaffAccess } from './staff-access.js';
import { MAX_PDF_BYTES } from '../workflow/pdf-preview.js';
import type { EditInvoiceResult } from '../workflow/invoice-workflow.js';
import {
  deliverCardOnce,
  openSavedInvoice,
  presentSyncOutcome,
  refreshCardOrReopen,
  safeReact,
  sendSavedInvoiceCard,
  showDraftSearch
} from './card-delivery.js';

export interface EditSession {
  invoiceId: number;
  cardMessageId: number;
  chatId: number;
  editPromptMessageId?: number;
}

type CatalogEditCommand =
  | { kind: 'product'; index: number; query: string; remember: boolean }
  | { kind: 'package'; index: number; unitsPerPackage: number; targetUnit: 'кг' | 'г' | 'л' | 'мл'; remember: boolean }
  | { kind: 'memory'; index: number }
  | { kind: 'containers'; index: number }
  | { kind: 'forget'; index: number; packageOnly: boolean }
  | { kind: 'invalid' };

function parseCatalogEdit(text: string): CatalogEditCommand | undefined {
  const command = text.trim();
  const containers = command.match(/^тара\s+#?(\d+)$/i);
  if (containers) return { kind: 'containers', index: Number(containers[1]) - 1 };
  if (!/^(?:(?:запомнить|запомни)\s+)?(?:товар|фасовк[ау]|память)(?:\s+#?\d|$)|^забыть\s+(?:товар|фасовку)(?:\s|$)/i.test(command)) return undefined;
  const memory = command.match(/^память\s+#?(\d+)$/i);
  if (memory) return { kind: 'memory', index: Number(memory[1]) - 1 };
  const forget = command.match(/^забыть\s+(товар|фасовку)\s+#?(\d+)$/i);
  if (forget) return { kind: 'forget', index: Number(forget[2]) - 1, packageOnly: forget[1].toLowerCase() === 'фасовку' };
  const parts = command.match(/^(?:(запомнить|запомни)\s+)?(товар|фасовк[ау])\s+#?(\d+)\s*:\s*(.+)$/i);
  if (!parts) return { kind: 'invalid' };
  const index = Number(parts[3]) - 1;
  const remember = Boolean(parts[1]);
  const argument = parts[4].trim();
  if (parts[2].toLowerCase() === 'товар' && argument.length <= 120) return { kind: 'product', index, query: argument, remember };
  const packing = argument.toLowerCase().match(/^(?:(\d+)\s*(?:шт\.?|уп\.?|упаковк[аи]|упаковок|коробк[аи]|коробок|ящик(?:а|ов)?)\s*=\s*)?(\d+(?:[.,]\d+)?)\s*(кг|г|л|мл)$/);
  if (parts[2].toLowerCase() !== 'товар' && packing) {
    const unitsPerPackage = Number(packing[2].replace(',', '.')) / Number(packing[1] || 1);
    if (Number.isFinite(unitsPerPackage) && unitsPerPackage > 0) {
      return { kind: 'package', index, unitsPerPackage, targetUnit: packing[3] as 'кг' | 'г' | 'л' | 'мл', remember };
    }
  }
  return { kind: 'invalid' };
}

export { createInvoiceKeyboard, createEditKeyboard, updateTelegramInvoiceCard };

async function safeBotReact(bot: Bot, chatId: number, messageId: number, emoji: string): Promise<void> {
  try {
    await bot.api.setMessageReaction(chatId, messageId, [{ type: 'emoji', emoji: emoji as any }]);
  } catch {
    // Silently ignore if reactions are disabled in chat
  }
}

async function safeAction(
  ctx: Context,
  action: 'typing' | 'upload_photo' | 'record_voice' | 'choose_sticker'
): Promise<void> {
  try {
    await ctx.replyWithChatAction(action);
  } catch {
    // Silently ignore
  }
}

/** Invoice a chat message edits: the replied-to card or the current chat's edit session. */
function resolveEditTarget(workflow: InvoiceWorkflow, ctx: Context): number | null {
  const reply = ctx.message?.reply_to_message;
  return workflow.resolveEditTarget({
    userId: ctx.from?.id || 0,
    chatId: ctx.chat?.id || 0,
    replyTo: reply ? {
      messageId: reply.message_id,
      text: reply.from?.id === ctx.me.id ? reply.text || reply.caption : undefined
    } : undefined
  });
}

/** Answers an edit the invoice no longer accepts. The model is not asked for nothing. */
async function refuseChatEdit(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number): Promise<boolean> {
  const block = chatEditBlock(workflow, invoiceId, ctx.chat?.id);
  if (!block) return false;
  await ctx.reply(`⚠️ ${block.text}`, { reply_markup: block.keyboard });
  return true;
}

const WORK_PAGE_SIZE = 8;

/** Telegram gives a bot files up to 20 MB, and the model takes 20 MB with the encoding overhead. */
const MAX_AUDIO_BYTES = 14 * 1024 * 1024;

/** Pauses before automatic attempts to process a file again after a temporary failure. */
const INTAKE_RETRY_MINUTES = [1, 5, 15];

async function showInvoiceWork(ctx: Context, workflow: InvoiceWorkflow, canRetryFiles: boolean, page?: number): Promise<void> {
  if (!ctx.chat) return;
  const index = page ?? 0;
  const { invoices, queuedCount } = workflow.reports.getInvoiceWorkList(ctx.chat.id, WORK_PAGE_SIZE + 1, index * WORK_PAGE_SIZE);
  const keyboard = new InlineKeyboard();
  for (const invoice of invoices.slice(0, WORK_PAGE_SIZE)) {
    const action = invoice.status === 'needs_review' ? 'Проверить в iiko' :
      workflow.isSyncInProgress(invoice.id) ? 'Отправляется' : invoice.queued ? 'В очереди' : 'Проверить';
    const supplier = invoice.supplier?.replace(/\s+/g, ' ').trim() || 'Поставщик не указан';
    keyboard.text(`${action} · #${invoice.id} ${[...supplier].slice(0, 36).join('')}`, `work_invoice:${invoice.id}`).row();
  }
  if (index > 0) keyboard.text('← Назад', `work_page:${index - 1}`);
  keyboard.text('Обновить', `work_page:${index}`);
  if (invoices.length > WORK_PAGE_SIZE) keyboard.text('Дальше →', `work_page:${index + 1}`);
  keyboard.row().text('Отправленные', 'sent_page:0');
  if (canRetryFiles) keyboard.row().text('Повторить распознавание', 'retry_inputs');

  const lines = ['<b>Накладные в работе</b>'];
  if (queuedCount > 0) lines.push(`Файлов в очереди на распознавание — ${queuedCount}.`);
  if (invoices.length > 0) lines.push('Откройте карточку, чтобы продолжить.');
  else if (index > 0) lines.push('На этой странице больше нет накладных.');
  else if (queuedCount > 0) lines.push('Карточки появятся после распознавания.');
  else lines.push('В этом чате нет незавершённых накладных. Отправьте фото, PDF или голосовое сообщение.');
  const options = { parse_mode: 'HTML' as const, reply_markup: keyboard };
  const text = lines.join('\n\n');
  if (page === undefined) {
    await ctx.reply(text, options);
    return;
  }
  try {
    await ctx.editMessageText(text, options);
  } catch (err) {
    if (!(err instanceof GrammyError && err.description.includes('message is not modified'))) throw err;
  }
}

async function showSentInvoices(ctx: Context, workflow: InvoiceWorkflow, page?: number): Promise<void> {
  if (!ctx.chat) return;
  const index = page ?? 0;
  const invoices = workflow.reports.getSentInvoices(ctx.chat.id, WORK_PAGE_SIZE + 1, index * WORK_PAGE_SIZE);
  const shown = invoices.slice(0, WORK_PAGE_SIZE);
  const keyboard = new InlineKeyboard();
  const lines = ['<b>Отправленные в iiko</b>'];
  for (const [position, invoice] of shown.entries()) {
    const supplier = invoice.supplier?.replace(/\s+/g, ' ').trim() || 'Поставщик не указан';
    lines.push(`<b>#${invoice.id}</b> · ${escapeHtml(invoice.date || '')} · ${escapeHtml([...supplier].slice(0, 36).join(''))}\n`
      + `${invoice.total_calculated.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽ · iiko ${escapeHtml(invoice.iiko_document_id || '—')}`);
    if (position && position % 4 === 0) keyboard.row();
    keyboard.text(`#${invoice.id}`, `work_invoice:${invoice.id}`);
  }
  if (!shown.length) lines.push(index ? 'На этой странице больше нет накладных.' : 'Отправленных накладных пока нет.');
  else lines.push('Откройте накладную, чтобы сверить или изменить черновик.');
  if (index > 0 || invoices.length > WORK_PAGE_SIZE) keyboard.row();
  if (index > 0) keyboard.text('← Назад', `sent_page:${index - 1}`);
  if (invoices.length > WORK_PAGE_SIZE) keyboard.text('Дальше →', `sent_page:${index + 1}`);

  const options = { parse_mode: 'HTML' as const, reply_markup: keyboard };
  if (page === undefined) {
    await ctx.reply(lines.join('\n\n'), options);
    return;
  }
  try {
    await ctx.editMessageText(lines.join('\n\n'), options);
  } catch (err) {
    if (!(err instanceof GrammyError && err.description.includes('message is not modified'))) throw err;
  }
}

// --- Callback action handlers ---

async function handleToggleWh(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number, target?: WarehouseType): Promise<void> {
  if (!target && workflow.hasWarehouseSplit(invoiceId)) {
    await ctx.answerCallbackQuery({ text: 'Позиции разложены по двум складам. Выберите общий склад или оставьте как есть.' });
    await ctx.editMessageReplyMarkup({ reply_markup: createWarehouseKeyboard(invoiceId) }).catch(() => {});
    return;
  }
  const res = workflow.toggleWarehouse(invoiceId, target);
  if (!res.success || !res.cardText) {
    await ctx.answerCallbackQuery({ text: res.error || 'Ошибка смены склада' });
    return;
  }

  const keyboard = createInvoiceKeyboard(invoiceId, !!res.hasPhoto, privateWebAppUrl(ctx.chat?.id),
    workflow.canUndo(invoiceId), workflow.getInvoiceVersion(invoiceId) || undefined, ctx.chat?.id);
  try {
    await ctx.editMessageText(res.cardText, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  } catch {
    // Message text unchanged
  }
  const whName = res.newWarehouse === 'household' ? 'Хоз склад' : 'Склад Кухня';
  await ctx.answerCallbackQuery({ text: `Все позиции теперь на складе: ${whName}` });
}

async function handleViewPhoto(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number): Promise<void> {
  const sheets = workflow.photoSheets(invoiceId);
  if (!sheets.length) {
    await ctx.answerCallbackQuery({ text: 'Фото для этой накладной не найдено' });
    return;
  }

  await ctx.answerCallbackQuery().catch(() => {});
  for (const [index, sheet] of sheets.entries()) {
    const label = sheets.length > 1 ? `, лист ${index + 1} из ${sheets.length}` : '';
    if (!await sendSheetPhoto(ctx, workflow, sheet, `🖼 <b>Оригинал фото к накладной #${invoiceId}${label}</b>`)) {
      await ctx.reply(`Не удалось открыть оригинал накладной #${invoiceId}${label}. Попробуйте ещё раз позже.`);
    }
  }
}

async function sendSheetPhoto(ctx: Context, workflow: InvoiceWorkflow, sheet: number, caption: string): Promise<boolean> {
  const pdf = await workflow.originalPdf(sheet);
  if (pdf) {
    try {
      await ctx.replyWithDocument(new InputFile(pdf, `Накладная ${sheet}.pdf`), { caption, parse_mode: 'HTML' });
      return true;
    } catch (err) {
      console.warn(`[Bot] Не удалось отправить PDF накладной #${sheet}:`, err);
    }
  }
  const localPath = workflow.getPhotoPath(sheet);
  for (const candidate of [localPath ? new InputFile(localPath) : null, workflow.getPhotoFileId(sheet)]) {
    if (!candidate) continue;
    try {
      await ctx.replyWithPhoto(candidate, { caption, parse_mode: 'HTML' });
      return true;
    } catch (err) {
      console.warn(`[Bot] Не удалось показать фото накладной #${sheet}:`, err);
    }
  }
  // Telegram refuses to send a file as a photo by its id, but sends it as the file it was.
  const fileId = workflow.getPhotoFileId(sheet);
  return Boolean(fileId && await ctx.replyWithDocument(fileId, { caption, parse_mode: 'HTML' }).catch(() => undefined));
}

/** Buttons under an applied edit: undo, further edits and, when possible, sending. */
function editedKeyboard(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number, cardUpdated = true): InlineKeyboard {
  return createEditKeyboard(invoiceId, workflow.canUndo(invoiceId), privateWebAppUrl(ctx.chat?.id), cardUpdated,
    workflow.sendableVersion(invoiceId));
}

function isCardMessage(ctx: Context, invoice: InvoiceRecord): boolean {
  return !invoice.card_message_id || invoice.card_message_id === ctx.callbackQuery?.message?.message_id;
}

/** The pressed message becomes the card, so the result appears where the user looks; the old card loses its buttons. */
async function takeOverCard(ctx: Context, workflow: InvoiceWorkflow, invoice: InvoiceRecord): Promise<void> {
  const pressed = ctx.callbackQuery?.message?.message_id;
  const previous = invoice.card_message_id;
  if (!pressed || !ctx.chat || !previous || previous === pressed || invoice.telegram_chat_id !== ctx.chat.id) return;
  workflow.updateInvoiceTelegramMessage(invoice.id, ctx.chat.id, pressed);
  await ctx.api.editMessageReplyMarkup(ctx.chat.id, previous, { reply_markup: new InlineKeyboard() }).catch(() => {});
}

async function askAboutDuplicate(
  ctx: Context, workflow: InvoiceWorkflow, invoiceId: number, version: string, duplicateId: number
): Promise<void> {
  const state = workflow.sendQueue.has(duplicateId) ? 'в очереди на отправку' : 'уже отправлялась в iiko';
  await ctx.answerCallbackQuery({
    text: `Похоже на дубль накладной #${duplicateId} (${state}): тот же поставщик и похожий состав. Отправляйте, только если это другая поставка.`,
    show_alert: true
  });
  await ctx.editMessageReplyMarkup({ reply_markup: createDuplicateConfirmKeyboard(invoiceId, version, duplicateId) }).catch(() => {});
}

async function handleConfirm(
  ctx: Context,
  workflow: InvoiceWorkflow,
  invoiceId: number,
  expectedVersion?: string,
  duplicateAccepted = false
): Promise<void> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) {
    await ctx.answerCallbackQuery({ text: 'Накладная не найдена' });
    return;
  }

  const { status, raw_json } = card.domain.invoice;
  if ((status === 'pending' || status === 'confirmed') && (expectedVersion === undefined || !isCurrentVersion(raw_json, expectedVersion))) {
    await ctx.answerCallbackQuery({ text: 'Накладная изменилась. Сверьте актуальную карточку и подтвердите ещё раз.' });
    await refreshCardOrReopen(ctx, workflow, invoiceId);
    return;
  }

  const duplicateId = duplicateAccepted ? undefined : workflow.findSentDuplicate(invoiceId);
  if (duplicateId) {
    await askAboutDuplicate(ctx, workflow, invoiceId, card.version, duplicateId);
    return;
  }

  const [result] = await Promise.all([
    workflow.confirmAndSync(invoiceId, expectedVersion),
    showSyncProgress(ctx, invoiceId),
    takeOverCard(ctx, workflow, card.domain.invoice)
  ]);
  if (result.success || result.partial || result.alreadySynced || result.rejected || result.requiresReview || result.queued) {
    finishInvoiceSession(ctx, workflow, invoiceId);
  }
  await presentSyncOutcome(ctx, workflow, card, result);
}

async function showSyncProgress(ctx: Context, invoiceId: number): Promise<void> {
  await ctx.answerCallbackQuery({ text: 'Проверяю накладную перед отправкой...' }).catch(() => {});
  await ctx.editMessageReplyMarkup({
    reply_markup: new InlineKeyboard().text('⏳ Отправляю в iikoWeb...', `busy:${invoiceId}`)
  }).catch(() => {});
}

async function handleCancelSend(ctx: Context, bot: Bot, workflow: InvoiceWorkflow, invoiceId: number): Promise<void> {
  if (!workflow.sendQueue.cancel(invoiceId)) {
    await ctx.answerCallbackQuery({ text: workflow.isSyncInProgress(invoiceId)
      ? 'Накладная уже отправляется в iiko.' : 'Накладной уже нет в очереди.' });
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Отправка отменена' });
  await updateTelegramInvoiceCard(bot, workflow, invoiceId);
}

/** One tap must not lose an invoice: ask first, the card text stays as it was. */
async function handleRejectAsk(ctx: Context, invoiceId: number): Promise<void> {
  await ctx.answerCallbackQuery({ text: 'Отклонить накладную?' });
  await ctx.editMessageReplyMarkup({ reply_markup: createRejectConfirmKeyboard(invoiceId) }).catch(() => {});
}

/** The user declined to reject or to send: the message gets its usual buttons back. */
async function handleKeepInvoice(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number): Promise<void> {
  await ctx.answerCallbackQuery({ text: 'Накладная осталась в работе' });
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card || !['pending', 'confirmed'].includes(card.domain.invoice.status)) return;
  await ctx.editMessageReplyMarkup({
    reply_markup: isCardMessage(ctx, card.domain.invoice)
      ? createInvoiceKeyboard(
        invoiceId, card.hasPhoto, privateWebAppUrl(ctx.chat?.id), workflow.canUndo(invoiceId), card.version, ctx.chat?.id)
      : editedKeyboard(ctx, workflow, invoiceId)
  }).catch(() => {});
}

async function handleReject(
  ctx: Context,
  workflow: InvoiceWorkflow,
  invoiceId: number
): Promise<void> {
  const rejectRes = workflow.rejectInvoice(invoiceId);
  if (!rejectRes.success) {
    await ctx.answerCallbackQuery({ text: rejectRes.error || 'Ошибка отклонения накладной' });
    return;
  }
  const card = workflow.getInvoiceCard(invoiceId);

  finishInvoiceSession(ctx, workflow, invoiceId);
  await safeReact(ctx, '🗑');
  await ctx.answerCallbackQuery({ text: 'Накладная отклонена' });

  const baseText = card ? card.cardText : (ctx.callbackQuery?.message?.text ? escapeHtml(ctx.callbackQuery.message.text) : '');
  const replyMarkup = createRejectedKeyboard({ id: invoiceId }, card?.hasPhoto);
  try {
    await ctx.editMessageText(`${clampTelegramHtml(baseText, 3500)}\n\n${closedStatusText({})}`, {
      parse_mode: 'HTML',
      reply_markup: replyMarkup
    });
  } catch {
    await ctx.reply(`❌ <b>Накладная #${invoiceId} отклонена.</b>`, { parse_mode: 'HTML', reply_markup: replyMarkup });
  }
}

async function handleRestore(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number): Promise<void> {
  const result = workflow.restoreInvoice(invoiceId);
  if (!result.success) {
    await ctx.answerCallbackQuery({ text: result.error });
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Накладная снова в работе' });
  const card = workflow.getInvoiceCard(invoiceId);
  if (card) await takeOverCard(ctx, workflow, card.domain.invoice);
  await refreshCardOrReopen(ctx, workflow, invoiceId);
}

async function handleIikoReview(ctx: Context, bot: Bot, workflow: InvoiceWorkflow, invoiceId: number, token?: string): Promise<void> {
  if (!token || !workflow.allowIikoRetry(invoiceId, token)) {
    await ctx.answerCallbackQuery({ text: 'Эта проверка устарела. Откройте актуальную карточку.' });
    return;
  }
  const kitchen = workflow.getInvoiceCard(invoiceId)?.domain.invoice.iiko_kitchen_document;
  await ctx.answerCallbackQuery({ text: kitchen
    ? 'Можно повторить отправку хозсклада из карточки.'
    : 'Повтор разрешён. Нажмите «Создать в iiko», чтобы отправить накладную.' });
  await refreshCardOrReopen(ctx, workflow, invoiceId, bot);
}

const OUTDATED_CHECK = 'Эта проверка устарела. Откройте актуальную карточку.';

async function handleFindDraft(ctx: Context, bot: Bot, workflow: InvoiceWorkflow, invoiceId: number, token?: string): Promise<void> {
  const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
  if (!token || invoice?.status !== 'needs_review' || token !== invoice.iiko_attempt_token) {
    await ctx.answerCallbackQuery({ text: OUTDATED_CHECK });
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Ищу черновик в iiko...' });
  await takeOverCard(ctx, workflow, invoice);
  const search = await workflow.draftSearch.run(invoiceId);
  if (search) await showDraftSearch(bot, workflow, { invoiceId, search, notify: false });
}

async function handleLinkDraft(
  ctx: Context, bot: Bot, workflow: InvoiceWorkflow, invoiceId: number, token?: string, number?: string
): Promise<void> {
  const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
  if (!token || !number || invoice?.status !== 'needs_review' || token !== invoice.iiko_attempt_token) {
    await ctx.answerCallbackQuery({ text: OUTDATED_CHECK });
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Сверяю черновик с iiko...' });
  if (await workflow.linkFoundDraft(invoiceId, token, number)) {
    await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
    await openSavedInvoice(ctx, workflow, String(invoiceId));
    return;
  }
  // The draft is not the same any more: the card shows what iiko answers now.
  const search = workflow.draftSearch.last(invoiceId, token);
  if (search) await showDraftSearch(bot, workflow, { invoiceId, search, notify: false });
}

/** The question is known by its text, so an answer works after a restart of the bot too. */
const NUMBER_REQUEST = /^Ответьте на это сообщение номером черновика .* для накладной #(\d+)/;

async function handleTypedDraft(
  ctx: Context, workflow: InvoiceWorkflow, invoiceId: number, token: string | undefined, number: string, anyway = false
): Promise<void> {
  const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
  const here = invoice && (!invoice.telegram_chat_id || invoice.telegram_chat_id === ctx.chat?.id);
  const result = here && token && number ? await workflow.linkTypedDraft(invoiceId, token, number, anyway) : undefined;
  if (!result || (!result.linked && !result.check)) {
    await ctx.reply(OUTDATED_CHECK);
    return;
  }
  if (result.linked) {
    if (invoice?.card_message_id && ctx.chat) {
      await ctx.api.editMessageReplyMarkup(ctx.chat.id, invoice.card_message_id, { reply_markup: new InlineKeyboard() }).catch(() => {});
    }
    await openSavedInvoice(ctx, workflow, String(invoiceId));
    return;
  }

  const check = result.check!;
  const shown = `№<code>${escapeHtml(number)}</code>`;
  if (check.status === 'taken') {
    await ctx.reply(`⚠️ Документ ${shown} уже записан за другой накладной. Проверьте номер в iikoWeb и ответьте ещё раз.`, { parse_mode: 'HTML' });
    return;
  }
  const reason = check.status === 'different'
    ? `Документ ${shown} отличается от накладной #${invoiceId}:\n`
      + check.differences.slice(0, 6).map(line => `• ${escapeHtml(line)}`).join('\n')
      + (check.differences.length > 6 ? `\n• и ещё ${check.differences.length - 6}` : '')
    : check.status === 'absent'
      ? `Среди документов, созданных ботом, ${shown} не нашёл. Проверьте номер в iikoWeb и ответьте ещё раз.`
      : `Не удалось сверить ${shown} с iiko: ${check.status === 'unavailable' ? escapeHtml(check.reason) : ''}`;
  const data = `typed_draft:${invoiceId}:${token}:${number}`;
  const canSave = !number.includes(':') && Buffer.byteLength(data) <= 64;
  await ctx.reply(`⚠️ ${reason}\n\nНомер пока не записан.${canSave ? ' Если он верный, запишите его кнопкой: накладная станет отправленной.' : ''}`, {
    parse_mode: 'HTML',
    reply_markup: canSave ? new InlineKeyboard().text(`Записать №${number}`, data) : undefined
  });
}

async function requestIikoDocumentNumber(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number, token: string): Promise<void> {
  const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
  if (invoice?.status !== 'needs_review' || token !== invoice.iiko_attempt_token || workflow.isSyncInProgress(invoiceId)) {
    await ctx.answerCallbackQuery({ text: 'Эта проверка устарела. Откройте актуальную карточку.' });
    return;
  }
  await ctx.answerCallbackQuery();
  await ctx.reply(`Ответьте на это сообщение номером черновика из iikoWeb для накладной #${invoiceId}.`, {
    reply_markup: { force_reply: true, input_field_placeholder: invoice.iiko_document_id || 'Номер черновика' }
  });
}

async function handleUndo(
  ctx: Context,
  workflow: InvoiceWorkflow,
  invoiceId: number,
  bot: Bot
): Promise<void> {
  const res = workflow.undoEdit(invoiceId);
  if (!res.success || !res.cardText) {
    await ctx.answerCallbackQuery({ text: res.message || 'Нет сохраненных правок для отмены' });
    return;
  }

  await safeReact(ctx, '↩️');

  // Update the real card using updateTelegramInvoiceCard with stored card_message_id
  await updateTelegramInvoiceCard(bot, workflow, invoiceId);

  // If callback was clicked from an edit prompt (not the card itself), update the prompt message without replacing it with card
  const card = workflow.getInvoiceCard(invoiceId);
  const cardMsgId = card?.domain.invoice.card_message_id;
  const clickedMsgId = ctx.callbackQuery?.message?.message_id;

  if (clickedMsgId && cardMsgId && clickedMsgId !== cardMsgId && res.editableText) {
    try {
      await ctx.editMessageText(
        withEditableBlock(`↩️ <b>Правка отменена!</b> Накладная #${invoiceId} возвращена к предыдущему состоянию.\n\n${workflow.getInvoiceSummary(invoiceId)}`,
          res.editableText, 'Текущий состав'),
        {
          parse_mode: 'HTML',
          reply_markup: editedKeyboard(ctx, workflow, invoiceId)
        }
      );
    } catch {}
  }

  await ctx.answerCallbackQuery({ text: 'Предыдущая правка отменена!' });
}

async function handleEditStart(
  ctx: Context,
  workflow: InvoiceWorkflow,
  invoiceId: number
): Promise<void> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) {
    await ctx.answerCallbackQuery({ text: 'Накладная не найдена' });
    return;
  }

  const block = chatEditBlock(workflow, invoiceId, ctx.chat?.id);
  if (block) {
    await ctx.answerCallbackQuery({ text: block.text, show_alert: true });
    return;
  }

  const promptMsg = await ctx.reply(
    editPromptText(invoiceId, card.editableText, ctx.chat?.id),
    {
      parse_mode: 'HTML',
      reply_markup: createEditKeyboard(invoiceId, workflow.canUndo(invoiceId), privateWebAppUrl(ctx.chat?.id))
    }
  );

  const session: EditSession = {
    invoiceId,
    cardMessageId: ctx.callbackQuery?.message?.message_id || 0,
    chatId: ctx.chat?.id || 0,
    editPromptMessageId: promptMsg.message_id
  };

  const userId = ctx.from?.id || 0;
  workflow.editSessions.save(userId, session);

  await safeReact(ctx, '✍️');
  await ctx.answerCallbackQuery({ text: 'Режим редактирования открыт' });
}

async function handleDeletePicker(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number, notice?: string): Promise<void> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card || card.domain.data.items.length === 0) {
    await ctx.answerCallbackQuery({ text: 'В накладной нет строк для удаления' });
    return;
  }

  const kb = new InlineKeyboard();
  const { version } = card;
  card.domain.data.items.forEach((item, idx) => {
    kb.text(`🗑 #${idx + 1} ${item.name.slice(0, 16)} (${item.qty} * ${item.price})`, `del_item:${invoiceId}:${idx}:${version}`).row();
  });
  kb.text('🔙 Назад', `edit_refresh:${invoiceId}`);

  try {
    await ctx.editMessageText('🗑 <b>Выберите позицию для удаления:</b>', {
      parse_mode: 'HTML',
      reply_markup: kb
    });
  } catch {}
  await ctx.answerCallbackQuery(notice ? { text: notice } : undefined);
}

async function handleDeleteItem(
  ctx: Context,
  workflow: InvoiceWorkflow,
  invoiceId: number,
  itemIdx: number,
  version: string | undefined,
  bot: Bot
): Promise<void> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) {
    await ctx.answerCallbackQuery({ text: 'Накладная не найдена' });
    return;
  }
  if (version === undefined || !isCurrentVersion(card.domain.invoice.raw_json, version)) {
    await handleDeletePicker(ctx, workflow, invoiceId, 'Список устарел. Выберите строку в обновлённом списке.');
    return;
  }
  const res = workflow.deleteItem(invoiceId, itemIdx);
  if (!res.success || !res.removedItem || !res.editableText) {
    await ctx.answerCallbackQuery({ text: res.error || 'Ошибка удаления позиции' });
    return;
  }

  // Update main card message in-place
  await updateTelegramInvoiceCard(bot, workflow, invoiceId);

  try {
    await ctx.editMessageText(
      withEditableBlock(`🗑 Позиция <b>«${escapeHtml(res.removedItem.name)}»</b> удалена из накладной #${invoiceId}.\n\n${workflow.getInvoiceSummary(invoiceId)}`,
        res.editableText, 'Текущий состав накладной'),
      {
        parse_mode: 'HTML',
        reply_markup: editedKeyboard(ctx, workflow, invoiceId)
      }
    );
  } catch {}
  await ctx.answerCallbackQuery({ text: 'Позиция удалена' });
}

async function handleEditRefresh(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number): Promise<void> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) {
    await ctx.answerCallbackQuery({ text: 'Накладная не найдена' });
    return;
  }

  try {
    await ctx.editMessageText(
    editPromptText(invoiceId, card.editableText, ctx.chat?.id),
      {
        parse_mode: 'HTML',
        reply_markup: createEditKeyboard(invoiceId, workflow.canUndo(invoiceId), privateWebAppUrl(ctx.chat?.id))
      }
    );
  } catch {}
  await ctx.answerCallbackQuery();
}

function finishInvoiceSession(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number): void {
  const userId = ctx.from?.id || 0;
  const session = workflow.editSessions.get(userId);
  if (session?.invoiceId === invoiceId && session.chatId === ctx.chat?.id) {
    workflow.editSessions.delete(userId);
  }
}

async function handleFinishEdit(ctx: Context, workflow: InvoiceWorkflow, invoiceId: number): Promise<void> {
  finishInvoiceSession(ctx, workflow, invoiceId);
  const sendVersion = workflow.sendableVersion(invoiceId);
  const text = [`✅ <b>Правка накладной #${invoiceId} завершена.</b>`, sendVersion && workflow.getInvoiceSummary(invoiceId)]
    .filter(Boolean).join('\n\n');
  try {
    await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: createSendKeyboard(invoiceId, sendVersion) });
  } catch {}
  await ctx.answerCallbackQuery({ text: 'Готово!' });
}

export function formatModelsOverview(stats: ModelUsageStat[]): string {
  const lines: string[] = [
    '🤖 <b>Настройка моделей Gemini ресторана «Бейни»</b>',
    '',
    '🎯 <b>Подбор моделей по типам задач:</b>',
    `• 📸 <b>Фото накладных (чеки):</b>\n  <code>${config.gemini.photoModels.map(escapeHtml).join(', ')}</code>`,
    `• 🎙 <b>Голосовые заказы (аудио):</b>\n  <code>${config.gemini.voiceModels.map(escapeHtml).join(', ')}</code>`,
    `• ⚡️ <b>Сложные чеки (каскадная эскалация):</b>\n  <code>${config.gemini.complexModels.map(escapeHtml).join(', ')}</code>`,
    ''
  ];

  if (stats.length > 0) {
    lines.push('📊 <b>Статистика распознаваний из базы:</b>');
    for (const s of stats) {
      lines.push(`• <code>${escapeHtml(s.model)}</code>: <b>${s.count}</b> накладных`);
    }
    lines.push('');
  } else {
    lines.push('📊 <i>Статистика: накладных с фиксацией модели пока нет в базе.</i>\n');
  }

  lines.push('💡 <i>Вы можете проверить онлайн-статус и отклик моделей прямо сейчас:</i>');
  return lines.join('\n');
}

async function handleCheckModelsCallback(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery({ text: 'Автопилот проверяет модели в Google API...' });
  try {
    try {
      await ctx.editMessageText('🚀 <b>Автопилот выполняет бенчмарк моделей в Google API...</b>\n<i>Замеряю задержку и проверяю reasoning...</i>', {
        parse_mode: 'HTML'
      });
    } catch {
      // ignore placeholder edit failure
    }

    const autopilot = GeminiAutopilot.getInstance();
    const plan = await autopilot.refresh(true);
    const text = formatAutopilotReportHtml(plan);
    const kb = new InlineKeyboard()
      .text('🔄 Обновить автопилот', 'check_models')
      .text('📋 К статистике', 'models_overview');

    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      reply_markup: kb
    });
  } catch (err: any) {
    if (err.message?.includes('message is not modified')) {
      return;
    }
    const retryKb = new InlineKeyboard()
      .text('🔄 Повторить попытку', 'check_models')
      .text('📋 К статистике', 'models_overview');
    try {
      await ctx.editMessageText(`❌ <b>Ошибка проверки моделей:</b> ${escapeHtml(err.message || String(err))}`, {
        parse_mode: 'HTML',
        reply_markup: retryKb
      });
    } catch {
      await ctx.reply(`❌ <b>Ошибка проверки моделей:</b> ${escapeHtml(err.message || String(err))}`, {
        parse_mode: 'HTML',
        reply_markup: retryKb
      });
    }
  }
}

async function handleModelsOverviewCallback(ctx: Context, reports: InvoiceReports): Promise<void> {
  await ctx.answerCallbackQuery();
  const stats = reports.getModelStats();
  const text = formatModelsOverview(stats);
  const kb = new InlineKeyboard().text('🚀 Статус автопилота', 'check_models');
  try {
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      reply_markup: kb
    });
  } catch (err: any) {
    if (!err.message?.includes('message is not modified')) {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb });
    }
  }
}

// --- Main bot factory ---

const backupsByApi = new WeakMap<Bot['api'], DailyBackup>();

/**
 * Database backup: a silent daily copy on the server and a Telegram document on /backup.
 * One instance per bot, so the two never overlap.
 */
export function createTelegramBackup(api: Bot['api'], adminId: number): DailyBackup {
  const existing = backupsByApi.get(api);
  if (existing) return existing;
  const backup = new DailyBackup({
    db: getDatabase(),
    chatId: adminId,
    hourMsk: config.backup.hourMsk,
    tmpDir: path.join(path.dirname(config.db.path), 'backups'),
    dailyDir: path.join(path.dirname(config.db.path), 'backups', 'daily'),
    // Without sound: the copy is made at night.
    onFailure: async reason => {
      await api.sendMessage(adminId, `⚠️ Резервная копия базы не создаётся: ${reason}\n\nБот пробовал дважды и повторит завтра. Проверьте место на диске сервера. Копию можно запросить командой /backup.`,
        { disable_notification: true });
    },
    sender: {
      async sendDocument(chatId, filePath, caption) {
        // Buffer, not a path: no read stream keeps the temp file open after sending
        await api.sendDocument(chatId, new InputFile(fs.readFileSync(filePath), path.basename(filePath)), { caption });
      }
    }
  });
  backupsByApi.set(api, backup);
  return backup;
}

export function createBot(workflowInstance?: InvoiceWorkflow) {
  if (!config.telegram.token) {
    throw new Error('TELEGRAM_TOKEN не найден в .env');
  }

  const bot = new Bot(config.telegram.token);
  const workflow = workflowInstance || new InvoiceWorkflow();
  const reports = workflow.reports;

  const invoiceQueue = new InvoiceQueue({
    workflow,
    api: bot.api,
    interTaskDelayMs: 2500,
    progressIntervalMs: 4000,
    onInvoiceReady: (task, result) => deliverCardOnce(workflow, result.invoiceId, async () => {
      if (workflow.findInvoiceByTelegramInput(task.chatId, task.messageId)?.card_message_id) return;
      const keyboard = createInvoiceKeyboard(
        result.invoiceId,
        result.hasPhoto,
        privateWebAppUrl(task.chatId),
        workflow.canUndo(result.invoiceId),
        result.version,
        task.chatId
      );
      await safeBotReact(bot, task.chatId, task.messageId, '⚡');
      const sentMsg = await bot.api.sendMessage(task.chatId, result.cardText, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      workflow.updateInvoiceTelegramMessage(result.invoiceId, task.chatId, sentMsg.message_id);
      if (result.version && result.version !== workflow.getInvoiceVersion(result.invoiceId)) {
        await updateTelegramInvoiceCard(bot, workflow, result.invoiceId);
      }
    })
  });

  const intake = workflow.telegramInputs;
  const pendingWork = new Map<number, Promise<void>>();
  const retryTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** The chat message that shows the progress of a file; every attempt reuses it. */
  const statusMessages = new Map<number, number>();

  /** Files of the chat that wait for a retry and are not being processed right now. */
  function waitingInputs(chatId?: number): TelegramInvoiceQueueEntry[] {
    return intake.pending().filter(input => input.chatId === chatId && !pendingWork.has(input.id)
      && !workflow.findInvoiceByTelegramInput(input.chatId, input.messageId)?.card_message_id);
  }

  function schedulePendingInvoice(input: TelegramInvoiceQueueEntry, attempt = 0): Promise<void> {
    const active = pendingWork.get(input.id);
    if (active) return active;
    const retry = retryTimers.get(input.id);
    if (retry) clearTimeout(retry);
    retryTimers.delete(input.id);

    const work = Promise.resolve().then(async () => {
      const { chatId, messageId, type, fileId } = input;
      const saved = workflow.findInvoiceByTelegramInput(chatId, messageId);
      if (saved) {
        if (!saved.card_message_id) {
          const card = workflow.getInvoiceCard(saved.id);
          if (!card) throw new Error(`Не удалось открыть сохранённую накладную #${saved.id}`);
          await deliverCardOnce(workflow, saved.id, () => sendSavedInvoiceCard(bot.api, workflow, chatId, card));
        }
      } else {
        const media = () => {
          void safeBotReact(bot, chatId, messageId, type === 'photo' ? '👀' : '👂');
          return downloadTelegramFile(bot.api, fileId, type === 'photo' ? 'фото' : 'аудио');
        };
        const source = {
          chatId, messageId, userId: input.userId ?? undefined, statusMessageId: statusMessages.get(input.id),
          retry: attempt < INTAKE_RETRY_MINUTES.length
            ? { inMinutes: INTAKE_RETRY_MINUTES[attempt] } : { callbackData: `retry_input:${input.id}` }
        };
        try {
          if (type === 'photo') {
            await invoiceQueue.enqueuePhoto({ ...source, photoBuffer: media, photoFileId: fileId, caption: input.caption ?? undefined });
          } else {
            await invoiceQueue.enqueueVoice({ ...source, audioBuffer: media });
          }
        } catch (err) {
          if (err instanceof InvoiceProcessingError && err.statusMessageId) statusMessages.set(input.id, err.statusMessageId);
          if (!(err instanceof InvoiceProcessingError && err.notified && !err.retryable)) throw err;
          if (workflow.findInvoiceByTelegramInput(chatId, messageId)) throw err;
          intake.markFailed(input.id);
          statusMessages.delete(input.id);
          return;
        }
      }
      intake.remove(input.id);
      statusMessages.delete(input.id);
    }).catch(err => {
      console.warn(`[InvoiceQueue] Задание #${input.id} сохранено для восстановления:`, err);
      if (attempt < INTAKE_RETRY_MINUTES.length) {
        const timer = setTimeout(() => { void schedulePendingInvoice(input, attempt + 1); }, INTAKE_RETRY_MINUTES[attempt] * 60_000);
        timer.unref();
        retryTimers.set(input.id, timer);
      }
    }).finally(() => pendingWork.delete(input.id));

    pendingWork.set(input.id, work);
    return work;
  }

  async function resumePendingInvoices(): Promise<void> {
    await Promise.all(intake.pending().map(input => schedulePendingInvoice(input)));
  }

  async function acceptInvoiceInput(ctx: Context, input: TelegramInvoiceInput): Promise<void> {
    let pending: TelegramInvoiceQueueEntry;
    try {
      pending = intake.add(input);
    } catch (err) {
      console.error('[InvoiceQueue] Не удалось сохранить новое задание:', err);
      await ctx.reply('Не удалось добавить накладную в очередь. Отправьте её ещё раз.');
      return;
    }
    if (pending.failed) return;
    void schedulePendingInvoice(pending);
    if (input.type === 'photo' && input.userId && workflow.editSessions.get(input.userId)?.chatId === input.chatId) {
      workflow.editSessions.delete(input.userId);
    }
  }

  const activeInputs = new Set<string>();
  async function receiveOnce(ctx: Context, processMessage: () => Promise<void>): Promise<void> {
    const chatId = ctx.chat?.id;
    const messageId = ctx.message?.message_id;
    if (!chatId || !messageId) return processMessage();
    const key = `${chatId}:${messageId}`;
    if (activeInputs.has(key)) return;
    activeInputs.add(key);
    try {
      const pending = intake.get(chatId, messageId);
      if (pending) {
        if (!pending.failed) void schedulePendingInvoice(pending);
        return;
      }
      const saved = workflow.findInvoiceByTelegramInput(chatId, messageId);
      if (saved) {
        if (!saved.card_message_id) await openSavedInvoice(ctx, workflow, String(saved.id));
        return;
      }
      await processMessage();
    } finally {
      activeInputs.delete(key);
    }
  }

  // Access control comes first: nothing below runs for strangers
  registerStaffAccess(bot, workflow);

  // /start command
  bot.command('start', async (ctx) => {
    await ctx.reply(
      '<b>Накладные ресторана «Бейни»</b>\n\n' +
      'Отправьте фото или PDF накладной либо продиктуйте её голосом.\n' +
      'Проверьте карточку и нажмите <b>«Создать в iiko»</b>. Бот создаст черновик для проведения в iikoWeb.\n\n' +
      'В разделе «В работе» можно вернуться к незавершённым накладным.',
      { parse_mode: 'HTML', reply_markup: new InlineKeyboard()
        .text('Новая накладная', 'new_invoice').text('В работе', 'work_open') }
    );
  });

  async function startNewInvoice(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const userId = ctx.from?.id;
    if (userId && workflow.editSessions.get(userId)?.chatId === chatId) workflow.editSessions.delete(userId);
    await ctx.reply('Отправьте фото или PDF накладной либо продиктуйте голосом поставщика, позиции, количество и цены.');
  }

  bot.command('new', startNewInvoice);
  bot.callbackQuery('new_invoice', async ctx => {
    await ctx.answerCallbackQuery();
    await startNewInvoice(ctx);
  });
  bot.command('work', ctx => showInvoiceWork(ctx, workflow, waitingInputs(ctx.chat.id).length > 0));
  bot.callbackQuery('retry_inputs', async ctx => {
    const inputs = waitingInputs(ctx.chat?.id);
    await ctx.answerCallbackQuery({ text: inputs.length ? 'Распознаю ещё раз' : 'Файлов для повтора нет.' });
    for (const input of inputs) void schedulePendingInvoice(input);
    await showInvoiceWork(ctx, workflow, false, 0);
  });
  bot.callbackQuery(/^retry_input:(\d+)$/, async ctx => {
    const input = intake.pending().find(entry => entry.id === Number(ctx.match[1]) && entry.chatId === ctx.chat?.id);
    if (!input) {
      await ctx.answerCallbackQuery({ text: 'Файла уже нет в очереди. Готовые накладные — в /work.' });
      return;
    }
    if (pendingWork.has(input.id)) {
      await ctx.answerCallbackQuery({ text: 'Накладная уже распознаётся.' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Распознаю ещё раз' });
    const messageId = ctx.callbackQuery.message?.message_id;
    if (messageId) statusMessages.set(input.id, messageId);
    void schedulePendingInvoice(input);
  });
  bot.command('sent', ctx => showSentInvoices(ctx, workflow));
  bot.callbackQuery(/^sent_page:(\d{1,8})$/, async ctx => {
    await ctx.answerCallbackQuery();
    await showSentInvoices(ctx, workflow, Number(ctx.match[1]));
  });
  bot.callbackQuery('work_open', async ctx => {
    await ctx.answerCallbackQuery();
    await showInvoiceWork(ctx, workflow, waitingInputs(ctx.chat?.id).length > 0);
  });
  bot.callbackQuery(/^work_page:(\d{1,8})$/, async ctx => {
    await ctx.answerCallbackQuery();
    await showInvoiceWork(ctx, workflow, waitingInputs(ctx.chat?.id).length > 0, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^work_invoice:(\d+)$/, async ctx => {
    await ctx.answerCallbackQuery();
    await openSavedInvoice(ctx, workflow, ctx.match[1]);
  });

  bot.callbackQuery(/^open_editor:(\d+)$/, async ctx => {
    const invoiceId = Number(ctx.match[1]);
    const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
    if (!ctx.chat || ctx.chat.id >= 0 || !invoice || invoice.telegram_chat_id !== ctx.chat.id) {
      await ctx.answerCallbackQuery({ text: 'Накладная в этом чате не найдена.' });
      return;
    }

    const isEditable = invoice.status === 'pending' || invoice.status === 'confirmed';
    const keyboard = createInvoiceEditorKeyboard(invoiceId, ctx.from.id, isEditable);
    if (!keyboard) {
      await ctx.answerCallbackQuery({ text: 'Редактор сейчас недоступен.' });
      return;
    }
    try {
      await ctx.api.sendMessage(ctx.from.id, `Накладная #${invoiceId}`, { reply_markup: keyboard });
    } catch (err) {
      if (!(err instanceof GrammyError) || ![400, 403].includes(err.error_code)) throw err;
      await ctx.answerCallbackQuery({
        text: 'Откройте личный чат с ботом и нажмите «Запустить». Затем снова нажмите кнопку на накладной.',
        show_alert: true
      });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Кнопка редактора отправлена в личный чат с ботом.' });
  });

  bot.command('invoice', ctx => openSavedInvoice(ctx, workflow, ctx.match.trim()));
  bot.hears(/^\/invoice_(\d+)(?:@(\w+))?$/i, async (ctx, next) => {
    if (ctx.match[2] && ctx.match[2].toLowerCase() !== ctx.me.username.toLowerCase()) return next();
    await openSavedInvoice(ctx, workflow, ctx.match[1]);
  });

  // /help command
  bot.command('help', async (ctx) => {
    await ctx.reply(
      'ℹ️ <b>Что умеет бот</b>\n\n' +
      '<b>Накладная</b>\n' +
      '• Пришлите фото, PDF от поставщика (одна накладная в файле, до 10 страниц) или наговорите накладную голосом: «Бойня, 10 кг говядины по 600 на кухню». Фото можно слать пачкой, каждое разбирается отдельно.\n' +
      '• Проверьте карточку и нажмите «Создать в iiko». Бот создаёт только черновик, проводит его человек в iikoWeb.\n' +
      '• 🔄 Склад переносит все позиции: Кухня ⇄ Хоз. Склад одной строки меняет правка <code>1: склад хоз</code>. 🖼 Фото показывает оригинал.\n\n' +
      '<b>Правка текстом или голосом</b> (кнопка «Правка в чате», в группе ответьте на карточку)\n' +
      '• <code>1: 10 кг * 45</code> — количество и цена строки 1\n' +
      '• <code>1: 12 кг</code>, <code>1: цена 50</code> — только одно значение\n' +
      '• <code>удалить 2</code> — убрать строку\n' +
      '• <code>+ Чеснок 2 кг по 300</code> — добавить строку\n' +
      '• <code>поставщик: Ферма</code>, <code>дата: 14.12.2026</code>, <code>склад: хоз</code>\n' +
      '• Товар iiko и фасовка: <code>товар 1: Куриное филе</code>, <code>тара 1</code>, <code>фасовка 1: 10 кг</code>. С приставкой «запомнить» правило сохранится для этого поставщика, <code>память 1</code> покажет его, <code>забыть фасовку 1</code> уберёт.\n\n' +
      '<b>Команды</b>\n' +
      '/work — накладные в работе\n' +
      '/sent — отправленные в iiko\n' +
      '/history — последние накладные\n' +
      '/today — сводка за день: суммы, поставщики, что ещё не отправлено\n' +
      '/stats — что чаще всего приходится править\n' +
      '/refresh — обновить справочники iiko\n' +
      '/export — выгрузка в CSV для Excel\n' +
      '/app — Mini App, сенсорный редактор\n' +
      '/new — начать новую накладную',
      { parse_mode: 'HTML' }
    );
  });

  // /models command
  bot.command('models', async (ctx) => {
    const autopilot = GeminiAutopilot.getInstance();
    const plan = autopilot.getPlan();
    const text = formatAutopilotReportHtml(plan);
    const kb = new InlineKeyboard()
      .text('🔄 Обновить автопилот', 'check_models')
      .text('📋 Статистика накладных', 'models_overview');
    await ctx.reply(text, {
      parse_mode: 'HTML',
      reply_markup: kb
    });
  });

  // /app or /webapp command
  bot.command(['app', 'webapp'], async (ctx) => {
    if (!config.webapp.enabled) {
      await ctx.reply('Редактор Mini App отключён. Правки можно отправить в чат с ботом.');
      return;
    }
    if (ctx.chat.type !== 'private') {
      const dmUrl = privateWebAppUrl(ctx.from?.id);
      if (ctx.from?.id && dmUrl && dmUrl.startsWith('https://')) {
        try {
          const kb = new InlineKeyboard().webApp('📱 Открыть кабинет накладных', dmUrl);
          await ctx.api.sendMessage(ctx.from.id, '📱 <b>Личный кабинет накладных «Бейни»</b>', {
            parse_mode: 'HTML',
            reply_markup: kb
          });
          await ctx.reply('📱 Кнопка Mini App отправлена вам в личный чат с ботом.');
          return;
        } catch (err) {
          if (!(err instanceof GrammyError) || ![400, 403].includes(err.error_code)) throw err;
        }
      }
      await ctx.reply('Откройте /app в личном чате с ботом (предварительно нажмите «Запустить»). Здесь можно править накладную текстом или голосом.');
      return;
    }
    const webappUrl = privateWebAppUrl(ctx.chat.id);
    if (webappUrl && webappUrl.startsWith('https://')) {
      const kb = new InlineKeyboard().webApp('📱 Открыть редактор накладных', webappUrl);
      await ctx.reply(
        '📱 <b>Telegram Mini App (WebApp)</b>\n\n' +
        'Сенсорный редактор накладных ресторана «Бейни»:\n' +
        '• Быстрое изменение количеств (+ / −)\n' +
        '• Правка цен и автоматический пересчет сумм\n' +
        '• Смена склада (Кухня 🍽 ⇄ Хоз склад 🏠)\n' +
        '• Добавление и удаление позиций\n' +
        '• Сопоставление с номенклатурой iiko\n\n' +
        '<i>Нажмите кнопку ниже, чтобы открыть приложение:</i>',
        {
          parse_mode: 'HTML',
          reply_markup: kb
        }
      );
    } else {
      const localPort = config.webapp.port;
      await ctx.reply(
        'ℹ️ <b>Telegram Mini App редактор</b>\n\n' +
        `Локальный веб-сервер Mini App активен на порту <code>${localPort}</code>.\n\n` +
        '<b>Почему кнопка недоступна внутри Telegram?</b>\n' +
        'Telegram требует обязательный публичный <b>HTTPS-адрес</b> (политика безопасности Telegram запрещает открытие <code>http://localhost</code> внутри мессенджера).\n\n' +
        '<b>Как подключить за 1 минуту:</b>\n' +
        '1️⃣ <b>В облаке (Amvera):</b> укажите в переменных окружения:\n' +
        '<code>WEBAPP_URL=https://&lt;домен-amvera&gt;</code>\n\n' +
        '2️⃣ <b>При локальном запуске (на ПК):</b> запустите бесплатный туннель:\n' +
        `<code>npx localtunnel --port ${localPort}</code>\n` +
        'и скопируйте полученную ссылку в <code>.env</code> в переменную <code>WEBAPP_URL</code>.\n\n' +
        `<i>Для проверки прямо сейчас в браузере на этом ПК: <a href="http://localhost:${localPort}/webapp">http://localhost:${localPort}/webapp</a></i>`,
        { parse_mode: 'HTML' }
      );
    }
  });

  // /refresh command: force refresh iiko references (suppliers, goods, prepared, services)
  bot.command('refresh', async (ctx) => {
    const statusMsg = await ctx.reply('🔄 <i>Обновляю справочники iiko (поставщики, товары, заготовки, услуги)...</i>', {
      parse_mode: 'HTML'
    });
    try {
      const refs = await workflow.refreshIikoReferences();
      const goods = refs.catalogProducts.filter(p => !p.type || p.type === 'GOODS').length;
      const prepared = refs.catalogProducts.filter(p => p.type === 'PREPARED').length;
      const services = refs.catalogProducts.filter(p => p.type === 'SERVICE').length;
      const withTare = refs.catalogProducts.filter(p => p.containers?.length).length;
      const issueLine = refs.refreshIssue ? `\n⚠️ <i>${escapeHtml(refs.refreshIssue)}</i>` : '';
      const header = refs.refreshFailed
        ? '⚠️ <b>Не удалось полностью обновить справочники iiko (показан кэш)</b>'
        : '✅ <b>Справочники iiko обновлены</b>';
      const text =
        `${header}\n\n` +
        `• Поставщиков: <b>${refs.suppliers.length}</b>\n` +
        `• Номенклатура всего: <b>${refs.catalogProducts.length}</b>\n` +
        `  — Товары: ${goods}\n` +
        `  — Заготовки: ${prepared}\n` +
        `  — Услуги: ${services}\n` +
        `• Позиций с тарой: ${withTare}${issueLine}`;
      await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, text, { parse_mode: 'HTML' }).catch(async () => {
        await ctx.reply(text, { parse_mode: 'HTML' });
      });
    } catch (err: any) {
      const text = `❌ Не удалось обновить справочники iiko: ${escapeHtml(err?.message || String(err))}`;
      await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, text, { parse_mode: 'HTML' }).catch(async () => {
        await ctx.reply(text, { parse_mode: 'HTML' });
      });
    }
  });

  // /today command
  const dayReply = (day?: string) => {
    const today = invoiceDateInMoscow();
    const stats = reports.getDailyStats(day && day < today ? day : today);
    const keyboard = new InlineKeyboard();
    for (const offset of [-1, 1]) {
      const other = new Date(Date.parse(`${stats.date}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
      const label = `${other.slice(8)}.${other.slice(5, 7)}`;
      if (other <= today) keyboard.text(offset < 0 ? `‹ ${label}` : `${label} ›`, `today:${other}`);
    }
    if (stats.openCount || stats.reviewCount) keyboard.row().text('В работе', 'work_open');
    return { text: formatDailyStats(stats, stats.date === today), options: { parse_mode: 'HTML' as const, reply_markup: keyboard } };
  };
  bot.command('today', async (ctx) => {
    const { text, options } = dayReply();
    await ctx.reply(text, options);
  });
  bot.callbackQuery(/^today:(\d{4}-\d{2}-\d{2})$/, async ctx => {
    await ctx.answerCallbackQuery();
    const { text, options } = dayReply(ctx.match[1]);
    try {
      await ctx.editMessageText(text, options);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('message is not modified'))) throw err;
    }
  });

  // /stats [days]: how often recognition needs corrections and what fails
  const statsReply = (days: number) => ({
    text: formatQualityReport(workflow.qualityReport(days)),
    options: {
      parse_mode: 'HTML' as const,
      reply_markup: new InlineKeyboard().text('7 дней', 'stats:7').text('30 дней', 'stats:30').text('Год', 'stats:365')
    }
  });
  bot.command('stats', async (ctx) => {
    const days = Math.min(365, Math.max(1, Number.parseInt(ctx.match, 10) || 30));
    const { text, options } = statsReply(days);
    await ctx.reply(text, options);
  });
  bot.callbackQuery(/^stats:(7|30|365)$/, async ctx => {
    await ctx.answerCallbackQuery();
    const { text, options } = statsReply(Number(ctx.match[1]));
    try {
      await ctx.editMessageText(text, options);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('message is not modified'))) throw err;
    }
  });

  // /history command
  bot.command('history', async (ctx) => {
    const recent = reports.getRecentInvoices(10, undefined, ctx.chat.id);
    if (recent.length === 0) {
      await ctx.reply('📭 В базе пока нет сохраненных накладных.');
      return;
    }

    const lines = ['📜 <b>История последних накладных:</b>', ''];
    const keyboard = new InlineKeyboard();
    for (const [index, inv] of recent.entries()) {
      let statusIcon = '⏳';
      if (inv.status === 'synced') statusIcon = '✅';
      else if (inv.status === 'rejected') statusIcon = inv.merged_into ? '📎' : '❌';
      else if (inv.status === 'needs_review') statusIcon = '⚠️';

      const docInfo = inv.iiko_document_id ? ` (iiko #${escapeHtml(inv.iiko_document_id)})` : '';
      lines.push(
        `${statusIcon} <b>#${inv.id}</b> | ${escapeHtml(inv.date)} | <b>${escapeHtml(inv.supplier)}</b> | ${inv.total_calculated.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽${docInfo}`
      );
      if (index && index % 3 === 0) keyboard.row();
      keyboard.text(`#${inv.id}`, `work_invoice:${inv.id}`);
    }

    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML', reply_markup: keyboard });
  });

  // /export command
  bot.command('export', async (ctx) => {
    const csvContent = reports.exportCsv(200);
    const bom = '\uFEFF';
    const buffer = Buffer.from(bom + csvContent, 'utf-8');
    const today = invoiceDateInMoscow();

    await ctx.replyWithDocument(new InputFile(buffer, `invoices_${today}.csv`), {
      caption: '📁 <b>Выгрузка накладных для Excel/1С</b> (позиции из 200 последних накладных, без отклонённых).',
      parse_mode: 'HTML'
    });
  });

  // /backup command: database snapshot on demand, admin only
  bot.command('backup', async (ctx) => {
    const adminId = backupAdminId();
    if (adminId === null || ctx.from?.id !== adminId) {
      await ctx.reply('⛔ Резервную копию может запросить только администратор (первый ID в ALLOWED_USER_IDS).');
      return;
    }
    const backup = createTelegramBackup(bot.api, adminId);
    if (backup.isRunning()) {
      await ctx.reply('⏳ Резервная копия уже создаётся, файл придёт через минуту.');
      return;
    }
    const ok = await backup.runOnce();
    if (!ok) {
      await ctx.reply('⚠️ Не удалось сделать резервную копию. Подробности в логе сервера.');
    }
  });

  bot.on('message:photo', ctx => receiveOnce(ctx, () => acceptInvoiceInput(ctx, {
    type: 'photo',
    chatId: ctx.chat.id,
    userId: ctx.from?.id,
    messageId: ctx.message.message_id,
    fileId: ctx.message.photo.at(-1)!.file_id,
    caption: ctx.message.caption?.trim()
  })));

  // A photo forwarded or sent "as a file" arrives as a document, not as a photo
  bot.on('message:document', ctx => receiveOnce(ctx, async () => {
    const document = ctx.message.document;
    const isImage = document.mime_type?.startsWith('image/') || /\.(jpe?g|png|webp|hei[cf])$/i.test(document.file_name ?? '');
    if (document.mime_type?.startsWith('audio/') || /\.(m4a|mp3|ogg|oga|opus|wav|aac|flac)$/i.test(document.file_name ?? '')) {
      return acceptAudio(ctx, document);
    }
    const isPdfFile = document.mime_type === 'application/pdf' || /\.pdf$/i.test(document.file_name ?? '');
    if (isPdfFile && (document.file_size ?? 0) > MAX_PDF_BYTES) {
      await ctx.reply(`Этот PDF больше ${MAX_PDF_BYTES / 1024 / 1024} МБ, бот его не прочитает. Пришлите файл с одной накладной или её фото.`);
      return;
    }
    if (!isImage && !isPdfFile) {
      await ctx.reply('Это не изображение и не PDF. Пришлите накладную фотографией, файлом JPG, PNG или PDF, либо надиктуйте её голосом.');
      return;
    }
    await acceptInvoiceInput(ctx, {
      type: 'photo',
      chatId: ctx.chat.id,
      userId: ctx.from?.id,
      messageId: ctx.message.message_id,
      fileId: document.file_id,
      caption: ctx.message.caption?.trim()
    });
  }));

  // Voice messages and audio files: an edit of the chosen invoice or a new dictated one
  bot.on('message:voice', ctx => receiveOnce(ctx, () => acceptAudio(ctx, ctx.message.voice)));
  bot.on('message:audio', ctx => receiveOnce(ctx, () => acceptAudio(ctx, ctx.message.audio)));

  async function acceptAudio(ctx: Context, file: { file_id: string; file_size?: number }): Promise<void> {
    if (!ctx.chat || !ctx.message) return;
    if ((file.file_size ?? 0) > MAX_AUDIO_BYTES) {
      await ctx.reply(`Эта запись больше ${MAX_AUDIO_BYTES / 1024 / 1024} МБ, бот её не прослушает. Пришлите запись покороче или голосовое сообщение.`);
      return;
    }
    const editInvoiceId = resolveEditTarget(workflow, ctx);

    if (editInvoiceId) {
      if (await refuseChatEdit(ctx, workflow, editInvoiceId)) return;
      await safeReact(ctx, '👂');
      await safeAction(ctx, 'record_voice');

      const statusMsg = await ctx.reply(`🎙 <i>Слушаю правку накладной #${editInvoiceId}...</i>\nЕсли это новая накладная, отправьте /new и продиктуйте ещё раз.`, {
        parse_mode: 'HTML'
      });

      try {
        const audioBuf = await downloadTelegramFile(ctx.api, file.file_id, 'аудио');
        const res = await workflow.applyVoiceEdit(editInvoiceId, audioBuf, detectAudioMimeType(audioBuf));

        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});

        if (!res.success || !res.editableText) {
          await ctx.reply(
            `⚠️ <b>Голосовая правка накладной #${editInvoiceId} не применена.</b>\n\n${escapeHtml(res.message)}\n\n` +
            `<i>Попробуйте наговорить ещё раз или отправьте текстовую команду (например: <code>1: 15 * 600</code>).</i>`,
            {
              parse_mode: 'HTML',
              reply_markup: createEditKeyboard(editInvoiceId, false, privateWebAppUrl(ctx.chat?.id))
            }
          );
          return;
        }

        // Update real card using domain.invoice.card_message_id
        const cardUpdated = await updateTelegramInvoiceCard(bot, workflow, editInvoiceId);

        await safeReact(ctx, '⚡');
        await ctx.reply(
          editAppliedText(editInvoiceId, res.message, res.editableText, cardUpdated, workflow.getInvoiceSummary(editInvoiceId)),
          {
            parse_mode: 'HTML',
            reply_markup: editedKeyboard(ctx, workflow, editInvoiceId, cardUpdated)
          }
        );
        return;
      } catch (err: any) {
        console.error('Ошибка применения голосовой правки:', err);
        try {
          await ctx.api.editMessageText(
            ctx.chat.id,
            statusMsg.message_id,
            `❌ <b>Ошибка:</b> ${escapeHtml(err.message || String(err))}`,
            { parse_mode: 'HTML' }
          );
        } catch {
          await ctx.reply(`❌ <b>Ошибка:</b> ${escapeHtml(err.message || String(err))}`, { parse_mode: 'HTML' });
        }
        return;
      }
    }

    await acceptInvoiceInput(ctx, {
      type: 'voice',
      chatId: ctx.chat.id,
      userId: ctx.from?.id,
      messageId: ctx.message.message_id,
      fileId: file.file_id
    });
  }

  const inFlightCallbacks = new Set<string>();
  const catalogChoices = new Map<number, {
    token: string; chatId: number; messageId: number; invoiceId: number; version: string;
    index: number; expiresAt: number;
    choices: Array<{ productId: string; remember: boolean } | { containerId: string; count: number; unit: string; remember: false }>;
  }>();

  const showCatalogEdit = async (ctx: Context, invoiceId: number, result: EditInvoiceResult) => {
    if (!result.success) {
      await ctx.reply(`Правка накладной #${invoiceId} не применена. ${result.message}`, {
        reply_markup: createEditKeyboard(invoiceId, workflow.canUndo(invoiceId), privateWebAppUrl(ctx.chat?.id))
      });
      return;
    }
    const cardUpdated = await updateTelegramInvoiceCard(bot, workflow, invoiceId);
    await ctx.reply(`Накладная #${invoiceId}. ${escapeHtml(result.message)}\n\n${workflow.getInvoiceSummary(invoiceId)}`, {
      parse_mode: 'HTML', reply_markup: editedKeyboard(ctx, workflow, invoiceId, cardUpdated)
    });
  };

  bot.callbackQuery(/^catalog_pick:([a-f0-9]{12}):(\d+)$/, async ctx => {
    const choice = catalogChoices.get(ctx.from.id);
    const target = choice?.choices[Number(ctx.match[2])];
    if (!choice || choice.token !== ctx.match[1] || !target || choice.chatId !== ctx.chat?.id
      || choice.messageId !== ctx.callbackQuery.message?.message_id || choice.expiresAt < Date.now()) {
      await ctx.answerCallbackQuery({ text: 'Выбор устарел. Запросите список ещё раз.' });
      return;
    }
    catalogChoices.delete(ctx.from.id);
    await ctx.answerCallbackQuery();
    const result = await workflow.editCatalogLine(choice.invoiceId, choice.index, choice.version, target);
    await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
    await showCatalogEdit(ctx, choice.invoiceId, result);
  });

  // Callback query dispatcher
  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data;
    if (data === 'check_models') {
      return handleCheckModelsCallback(ctx);
    }
    if (data === 'models_overview') {
      return handleModelsOverviewCallback(ctx, reports);
    }

    const [action, idStr, extra, version] = data.split(':');
    const invoiceId = parseInt(idStr, 10);

    if (action === 'busy') {
      await ctx.answerCallbackQuery({
        text: '⏳ Накладная отправляется в iikoWeb, пожалуйста, подождите...',
        show_alert: false
      });
      return;
    }

    if (isNaN(invoiceId)) {
      await ctx.answerCallbackQuery({ text: 'Некорректный ID накладной' });
      return;
    }

    const callbackLockKey = `${invoiceId}:${action}`;
    if (inFlightCallbacks.has(callbackLockKey) || ((action === 'confirm' || action === 'confirm_dup') && workflow.isSyncInProgress(invoiceId))) {
      await ctx.answerCallbackQuery({
        text: '⏳ Запрос уже обрабатывается, пожалуйста, подождите...',
        show_alert: false
      });
      return;
    }

    inFlightCallbacks.add(callbackLockKey);
    try {
      switch (action) {
        case 'toggle_wh':
          return await handleToggleWh(ctx, workflow, invoiceId);
        case 'set_wh':
          if (extra === 'kitchen' || extra === 'household') return await handleToggleWh(ctx, workflow, invoiceId, extra);
          await ctx.answerCallbackQuery({ text: 'Неизвестный склад' });
          return;
        case 'view_photo':
          return await handleViewPhoto(ctx, workflow, invoiceId);
        case 'undo':
          return await handleUndo(ctx, workflow, invoiceId, bot);
        case 'confirm':
          return await handleConfirm(ctx, workflow, invoiceId, extra);
        case 'confirm_dup':
          return await handleConfirm(ctx, workflow, invoiceId, extra, true);
        case 'retry_reviewed':
          return await handleIikoReview(ctx, bot, workflow, invoiceId, extra);
        case 'find_draft':
          return await handleFindDraft(ctx, bot, workflow, invoiceId, extra);
        case 'link_draft':
          return await handleLinkDraft(ctx, bot, workflow, invoiceId, extra, version);
        case 'typed_draft':
          await ctx.answerCallbackQuery({ text: 'Записываю номер...' });
          await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
          return await handleTypedDraft(ctx, workflow, invoiceId, extra, version, true);
        case 'review_found':
          return await requestIikoDocumentNumber(ctx, workflow, invoiceId, extra || '');
        case 'cancel_send':
          return await handleCancelSend(ctx, bot, workflow, invoiceId);
        case 'reject':
          return await handleRejectAsk(ctx, invoiceId);
        case 'reject_no':
        case 'confirm_no':
          return await handleKeepInvoice(ctx, workflow, invoiceId);
        case 'restore':
          return await handleRestore(ctx, workflow, invoiceId);
        case 'reject_yes':
          return await handleReject(ctx, workflow, invoiceId);
        case 'edit':
          return await handleEditStart(ctx, workflow, invoiceId);
        case 'del_picker':
          return await handleDeletePicker(ctx, workflow, invoiceId);
        case 'del_item': {
          const itemIdx = parseInt(extra, 10);
          return await handleDeleteItem(ctx, workflow, invoiceId, itemIdx, version, bot);
        }
        case 'edit_refresh':
          return await handleEditRefresh(ctx, workflow, invoiceId);
        case 'finish_edit':
          return await handleFinishEdit(ctx, workflow, invoiceId);
        default:
          await ctx.answerCallbackQuery({ text: 'Неизвестная команда' });
      }
    } finally {
      inFlightCallbacks.delete(callbackLockKey);
    }
  });

  // Text message handler for active edit sessions or direct replies
  bot.on('message:text', async (ctx, next) => {
    const question = ctx.message.reply_to_message;
    const requested = question?.from?.id === ctx.me.id ? question.text?.match(NUMBER_REQUEST) : undefined;
    if (requested) {
      const invoiceId = Number(requested[1]);
      const number = ctx.message.text.trim().replace(/^№\s*/, '');
      if (!number || number.length > 32 || /\s/.test(number)) {
        await ctx.reply('Нужен только номер документа из iikoWeb, например 0123. Ответьте им на то же сообщение.');
        return;
      }
      await safeAction(ctx, 'typing');
      await handleTypedDraft(ctx, workflow, invoiceId,
        workflow.getInvoiceCard(invoiceId)?.domain.invoice.iiko_attempt_token ?? undefined, number);
      return;
    }

    if (ctx.message.text.startsWith('/')) {
      return next();
    }

    const invoiceId = resolveEditTarget(workflow, ctx);
    const catalogEdit = parseCatalogEdit(ctx.message.text);

    if (!invoiceId) {
      const text = ctx.message.text.trim();
      const isEditCommand = catalogEdit ||
        /^\d+[\s:]/.test(text) ||
        /^удалить\s+\d+/i.test(text) ||
        /^\+\s+/i.test(text) ||
        /^(поставщик|склад|дата):/i.test(text);

      if (isEditCommand && ctx.chat.type !== 'private') {
        // Numbers are common in a group talk, so the hint is only for someone who has just opened an edit here.
        if (workflow.editSessions.get(ctx.from.id)?.chatId === ctx.chat.id) {
          await ctx.reply('Чтобы исправить накладную, ответьте на её карточку или на сообщение бота с правкой.');
        }
        return;
      }
      if (isEditCommand) {
        await ctx.reply(
          '⚠️ В этом чате не выбрана накладная для редактирования.\n' +
          'Нажмите <b>«Правка в чате»</b> под карточкой или ответьте на сообщение с накладной.',
          { parse_mode: 'HTML' }
        );
        return;
      }
      return next();
    }

    if (await refuseChatEdit(ctx, workflow, invoiceId)) return;

    if (catalogEdit) {
      if (catalogEdit.kind === 'invalid') {
        await ctx.reply('Примеры: «товар 1: Куриное филе», «фасовка 1: 10 кг», «запомнить фасовку 1: 10 кг», «забыть фасовку 1».');
        return;
      }
      const card = workflow.getInvoiceCard(invoiceId);
      const domain = card?.domain;
      const belongsHere = domain && (domain.invoice.telegram_chat_id === ctx.chat.id
        || (!domain.invoice.telegram_chat_id && ctx.chat.type === 'private' && domain.invoice.telegram_user_id === ctx.from.id));
      if (!domain || !belongsHere || !domain.data.items[catalogEdit.index]) {
        await ctx.reply('Строка накладной не найдена в этом чате. Проверьте номер в карточке.');
        return;
      }
      const version = card.version;
      if (catalogEdit.kind === 'memory') {
        await ctx.reply(await workflow.describeSupplierRule(invoiceId, catalogEdit.index, version));
        return;
      }
      if (catalogEdit.kind === 'product' || catalogEdit.kind === 'containers') {
        const token = randomBytes(6).toString('hex');
        const keyboard = new InlineKeyboard();
        const row = catalogEdit.index + 1;
        let prompt;
        let choices;
        if (catalogEdit.kind === 'containers') {
          const item = domain.data.items[catalogEdit.index];
          const product = await workflow.catalogProduct(item.iiko_product_id);
          if (!product?.unit) {
            await ctx.reply(`Выберите товар с единицей iiko командой «товар ${row}: название».`);
            return;
          }
          const unit = product.unit;
          prompt = `№${row} · ${product.name} · учёт в ${unit}.`;
          if (!product.containers?.length) {
            await ctx.reply(`${prompt} Дополнительной тары в iiko нет.`);
            return;
          }
          prompt += ' Выберите тару для пересчёта с сохранением суммы.';
          choices = product.containers.map((c, index) => {
            keyboard.text(`${[...c.name].slice(0, 40).join('')} · ${c.count} ${unit}`, `catalog_pick:${token}:${index}`).row();
            return { containerId: c.id, count: c.count, unit, remember: false as const };
          });
        } else {
          const products = await workflow.searchCatalog(catalogEdit.query);
          if (!products.length) {
            await ctx.reply('Товар не найден. Попробуйте другое название из каталога iiko.');
            return;
          }
          choices = products.map((product, index) => {
            const label = product.unit ? `${product.name} (${product.unit})` : product.name;
            keyboard.text([...label].slice(0, 60).join(''), `catalog_pick:${token}:${index}`).row();
            return { productId: product.id, remember: catalogEdit.remember };
          });
          const memory = catalogEdit.remember ? ` Выбранное соответствие будет сохранено для «${domain.data.supplier}».` : '';
          prompt = `Выберите товар для строки №${row} накладной #${invoiceId}.${memory}`;
        }
        const message = await ctx.reply(prompt, { reply_markup: keyboard });
        const now = Date.now();
        for (const [user, choice] of catalogChoices) if (choice.expiresAt < now) catalogChoices.delete(user);
        catalogChoices.set(ctx.from.id, { token, chatId: ctx.chat.id, messageId: message.message_id, invoiceId, version,
          index: catalogEdit.index, choices, expiresAt: now + 5 * 60_000 });
        return;
      }
      const result = await workflow.editCatalogLine(invoiceId, catalogEdit.index, version, catalogEdit.kind === 'forget'
        ? { forget: true, packageOnly: catalogEdit.packageOnly }
        : { unitsPerPackage: catalogEdit.unitsPerPackage, targetUnit: catalogEdit.targetUnit, remember: catalogEdit.remember });
      await showCatalogEdit(ctx, invoiceId, result);
      return;
    }

    await safeReact(ctx, '✍️');
    await safeAction(ctx, 'typing');

    const res = await workflow.applyHybridEdit(invoiceId, ctx.message.text);
    if (!res.success || !res.editableText) {
      await ctx.reply(
        `⚠️ <b>Правка накладной #${invoiceId} не применена.</b>\n\n${escapeHtml(res.message)}`,
        {
          parse_mode: 'HTML',
          reply_markup: createEditKeyboard(invoiceId, false, privateWebAppUrl(ctx.chat?.id))
        }
      );
      return;
    }

    // Update real card using domain.invoice.card_message_id
    const cardUpdated = await updateTelegramInvoiceCard(bot, workflow, invoiceId);

    await ctx.reply(
      editAppliedText(invoiceId, res.message, res.editableText, cardUpdated, workflow.getInvoiceSummary(invoiceId)),
      {
        parse_mode: 'HTML',
        reply_markup: editedKeyboard(ctx, workflow, invoiceId, cardUpdated)
      }
    );
  });

  // Telegram sends a corrected message again. Applying it would repeat the edit, so the bot only explains.
  bot.on('edited_message:text', async ctx => {
    const reply = ctx.editedMessage.reply_to_message;
    const invoiceId = workflow.resolveEditTarget({
      userId: ctx.from?.id || 0, chatId: ctx.chat.id,
      replyTo: reply ? { messageId: reply.message_id, text: reply.from?.id === ctx.me.id ? reply.text || reply.caption : undefined } : undefined
    });
    if (!invoiceId || ctx.editedMessage.text.startsWith('/')) return;
    await ctx.reply(`Исправленное сообщение бот заново не читает. Отправьте правку накладной #${invoiceId} новым сообщением.`, {
      reply_parameters: { message_id: ctx.editedMessage.message_id, allow_sending_without_reply: true }
    });
  });

  // Whatever no handler took: say so in a private chat, stay quiet in groups
  bot.on('message', async ctx => {
    if (ctx.chat.type !== 'private') return;
    const text = ctx.message.text?.trim();
    const answer = text?.startsWith('/')
      ? 'Не знаю такой команды. Список команд — /help.'
      : text
        ? 'Не понял сообщение. Пришлите фото или PDF накладной либо голосовое сообщение. Что умеет бот — /help.'
        : 'Такое сообщение бот не разбирает. Пришлите фото или PDF накладной либо голосовое сообщение. Что умеет бот — /help.';
    await ctx.reply(answer);
  });

  bot.catch(async err => {
    console.error('Неперехваченная ошибка в боте:', err);
    const { ctx } = err;
    const text = 'Не получилось выполнить действие. Попробуйте ещё раз. Если не поможет, откройте накладную заново из /work.';
    try {
      if (ctx.callbackQuery) {
        // A press answered before the failure or too long ago cannot show the alert.
        const shown = await ctx.answerCallbackQuery({ text, show_alert: true }).catch(() => false);
        if (!shown) await ctx.reply(text);
      } else if (ctx.message && (ctx.chat?.type === 'private' || ctx.message.text?.startsWith('/'))) {
        await ctx.reply(text);
      }
    } catch (failure) {
      console.error('Не удалось сообщить об ошибке:', failure instanceof Error ? failure.message : failure);
    }
  });

  return Object.assign(bot, { resumePendingInvoices });
}
