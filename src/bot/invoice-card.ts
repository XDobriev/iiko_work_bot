import { Api, Bot, InlineKeyboard } from 'grammy';
import { config } from '../config.js';
import type { InvoiceWorkflow, SentUpdateResult, SyncInvoiceResult } from '../workflow/invoice-workflow.js';
import type { SendQueueEvent } from '../workflow/send-queue.js';
import type { DraftSearch } from '../iiko/lost-draft.js';
import { escapeHtml, clampTelegramHtml } from './formatter.js';

const TELEGRAM_TEXT_LIMIT = 4096;
const MAX_UNIT_WARNINGS_SHOWN = 5;

/** Card text plus a status block, with the card shortened so the status always fits. */
function withStatus(fullCardText: string, status: string): string {
  const room = Math.min(3500, TELEGRAM_TEXT_LIMIT - status.length - 100);
  return clampTelegramHtml(fullCardText, Math.max(500, room)) + status;
}

export function queuedCardText(fullCardText: string, kitchen?: string): string {
  const done = kitchen ? `\n• 🍽 Склад Кухня: <code>${escapeHtml(kitchen)}</code> уже создан, в очереди хозсклад.` : '';
  return withStatus(fullCardText,
    `\n\n🕓 <b>В очереди на отправку</b>\nСвязи с iiko нет. Бот повторит сам в течение 2 часов и напишет результат.${done}`);
}

/**
 * The invoice card as it lives in a Telegram chat: its keyboards, the texts shown
 * around it (edit prompt, edit result, sync outcome) and keeping the stored card
 * message up to date. Pure text/keyboard builders are exported for unit tests.
 */

export function privateWebAppUrl(chatId?: number): string {
  return config.webapp.enabled && chatId !== undefined && chatId > 0 ? config.webapp.url : '';
}

function webAppLink(invoiceId: number, webAppUrl?: string): string | null {
  const rawUrl = webAppUrl !== undefined ? webAppUrl : config.webapp.url;
  const url = URL.parse(rawUrl);
  if (url?.protocol !== 'https:' || url.username || url.password) return null;
  url.searchParams.set('invoiceId', String(invoiceId));
  return url.href;
}

const SEND_LABEL = '✅ Сверено · Создать в iiko';

export function createInvoiceKeyboard(
  invoiceId: number,
  hasPhoto = true,
  webAppUrl?: string,
  canUndo = false,
  version?: string,
  chatId?: number
): InlineKeyboard {
  const confirmData = version ? `confirm:${invoiceId}:${version}` : `confirm:${invoiceId}`;
  const kb = new InlineKeyboard().text(SEND_LABEL, confirmData).row();

  const link = webAppLink(invoiceId, webAppUrl);
  const hasEditor = addEditorButton(kb, invoiceId, 'Сверить и исправить', link, chatId);
  if (!hasEditor) {
    kb.text('✏️ Правка в чате', `edit:${invoiceId}`);
  }

  kb.text('🔄 Склад', `toggle_wh:${invoiceId}`);
  if (hasPhoto) {
    kb.text('🖼 Фото', `view_photo:${invoiceId}`);
  }

  // Rejecting stays away from the send button, so it is not tapped by mistake.
  kb.row();
  if (hasEditor) kb.text('✏️ Правка в чате', `edit:${invoiceId}`);
  kb.text('❌ Отклонить', `reject:${invoiceId}`);
  if (canUndo) kb.row().text('↩️ Отменить правку', `undo:${invoiceId}`);

  return kb;
}

function addEditorButton(
  keyboard: InlineKeyboard, invoiceId: number, text: string, privateLink: string | null, chatId?: number
): boolean {
  if (privateLink) keyboard.webApp(text, privateLink);
  else if (chatId && chatId < 0 && config.webapp.enabled && webAppLink(invoiceId)) {
    keyboard.text(text, `open_editor:${invoiceId}`);
  } else return false;
  return true;
}

export function createInvoiceEditorKeyboard(invoiceId: number, chatId: number | undefined, editable: boolean): InlineKeyboard | undefined {
  const kb = new InlineKeyboard();
  const link = webAppLink(invoiceId, privateWebAppUrl(chatId));
  return addEditorButton(kb, invoiceId, editable ? 'Сверить и исправить' : 'Сверить накладную', link, chatId) ? kb : undefined;
}

/** `sendVersion` adds the send button, so an edited invoice can be sent without scrolling back to its card. */
export function createEditKeyboard(
  invoiceId: number, canUndo = false, webAppUrl?: string, cardUpdated = true, sendVersion?: string
): InlineKeyboard {
  const kb = createSendKeyboard(invoiceId, sendVersion);
  const link = webAppLink(invoiceId, webAppUrl);
  if (link) kb.webApp('📱 Открыть в Mini App', link).row();
  if (canUndo) kb.text('↩️ Отменить правку', `undo:${invoiceId}`).row();
  kb.text('🗑 Удалить строку...', `del_picker:${invoiceId}`)
    .text('🔙 Завершить', `finish_edit:${invoiceId}`);
  if (!cardUpdated) kb.row().text('Открыть карточку', `work_invoice:${invoiceId}`);
  return kb;
}

export function createPhotoKeyboard(invoiceId: number, hasPhoto?: boolean, chatId?: number): InlineKeyboard | undefined {
  const kb = createInvoiceEditorKeyboard(invoiceId, chatId, false);
  if (hasPhoto) return (kb || new InlineKeyboard()).text('🖼 Фото', `view_photo:${invoiceId}`);
  return kb;
}

export function createSendKeyboard(invoiceId: number, sendVersion?: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  return sendVersion ? kb.text(SEND_LABEL, `confirm:${invoiceId}:${sendVersion}`).row() : kb;
}

export function createDuplicateConfirmKeyboard(invoiceId: number, version: string, duplicateId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text('Это другая поставка · Создать', `confirm_dup:${invoiceId}:${version}`).row()
    .text(`Открыть #${duplicateId}`, `work_invoice:${duplicateId}`)
    .text('Не отправлять', `confirm_no:${invoiceId}`);
}

/** A rejected invoice can be looked at or returned to work; a merged sheet can only be looked at. */
export function createRejectedKeyboard(
  invoice: { id: number; merged_into?: number | null }, hasPhoto?: boolean
): InlineKeyboard | undefined {
  const kb = new InlineKeyboard();
  if (!invoice.merged_into) kb.text('↩️ Вернуть в работу', `restore:${invoice.id}`);
  if (hasPhoto) kb.text('🖼 Фото', `view_photo:${invoice.id}`);
  return kb.inline_keyboard.flat().length ? kb : undefined;
}

/** Why the invoice cannot be edited in the chat and what to do instead; undefined while it can be. */
export function chatEditBlock(
  workflow: InvoiceWorkflow, invoiceId: number, chatId?: number
): { text: string; keyboard?: InlineKeyboard } | undefined {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) return undefined;
  const { invoice } = card.domain;
  const name = `Накладная #${invoiceId}`;
  if (invoice.status === 'synced') {
    return {
      text: `${name} уже в iiko, правки из чата на неё не действуют. Пока черновик не проведён, его можно изменить в Mini App: откройте накладную и сверьте её с iiko.`,
      keyboard: createInvoiceEditorKeyboard(invoiceId, chatId, false)
    };
  }
  if (invoice.status === 'rejected') {
    return invoice.merged_into
      ? { text: `${name} объединена с накладной #${invoice.merged_into}. Исправляйте позиции там.` }
      : { text: `${name} отклонена. Чтобы исправить её, верните накладную в работу.`, keyboard: createRejectedKeyboard(invoice) };
  }
  if (invoice.status === 'needs_review') {
    return {
      text: `${name} ждёт проверки в iikoWeb. Выберите результат проверки на карточке, после этого её можно будет исправить.`,
      keyboard: new InlineKeyboard().text('Открыть карточку', `work_invoice:${invoiceId}`)
    };
  }
  if (invoice.iiko_kitchen_document) {
    return {
      text: `${name}: черновик кухни уже в iiko, остался хозсклад. Его позиции меняются в Mini App, а не в чате.`,
      keyboard: createIikoResumeKeyboard(invoiceId, card.version, false, chatId)
    };
  }
  return undefined;
}

/** Status line of a closed invoice: a sheet merged into another one was not rejected. */
export function closedStatusText(invoice: { merged_into?: number | null }): string {
  return invoice.merged_into
    ? `📎 <b>Объединена с накладной #${invoice.merged_into}.</b> Все позиции теперь там.`
    : '❌ <b>Накладная отклонена.</b>';
}

export function createRejectConfirmKeyboard(invoiceId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text('Да, отклонить', `reject_yes:${invoiceId}`)
    .text('Не отклонять', `reject_no:${invoiceId}`);
}

/** Lines of the invoice go to both warehouses, so the user picks one instead of losing the split by accident. */
export function createWarehouseKeyboard(invoiceId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text('🍽 Всё на Кухню', `set_wh:${invoiceId}:kitchen`)
    .text('🏠 Всё на Хоз склад', `set_wh:${invoiceId}:household`).row()
    .text('Оставить по складам', `confirm_no:${invoiceId}`);
}

export function createIikoReviewKeyboard(invoiceId: number, token: string, hasPhoto = false, search?: DraftSearch): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const number = search?.outcome.status === 'found' ? search.outcome.document.number : undefined;
  const link = `link_draft:${invoiceId}:${token}:${number}`;
  // Telegram accepts up to 64 bytes; a longer number is entered by hand.
  const canLink = number !== undefined && !number.includes(':') && Buffer.byteLength(link) <= 64;
  if (canLink) keyboard.text(`✅ Это он, №${number}`, link).row();
  keyboard
    .text('Черновика нет', `retry_reviewed:${invoiceId}:${token}`)
    .text(canLink ? 'Указать другой номер' : 'Черновик найден', `review_found:${invoiceId}:${token}`);
  if (!canLink) keyboard.row().text('🔎 Найти в iiko', `find_draft:${invoiceId}:${token}`);
  if (hasPhoto) keyboard.row().text('🖼 Фото', `view_photo:${invoiceId}`);
  return keyboard;
}

export function createIikoResumeKeyboard(invoiceId: number, version: string, hasPhoto = false, chatId?: number): InlineKeyboard {
  const keyboard = new InlineKeyboard().text('Отправить хозсклад в iiko', `confirm:${invoiceId}:${version}`);
  const actions = new InlineKeyboard();
  addEditorButton(actions, invoiceId, 'Исправить хозсклад', webAppLink(invoiceId, privateWebAppUrl(chatId)), chatId);
  if (hasPhoto) actions.text('🖼 Фото', `view_photo:${invoiceId}`);
  if (actions.inline_keyboard[0].length) keyboard.row(...actions.inline_keyboard[0]);
  return keyboard;
}

export function createQueuedKeyboard(invoiceId: number, hasPhoto = false, chatId?: number): InlineKeyboard {
  const keyboard = new InlineKeyboard().text('Отменить отправку', `cancel_send:${invoiceId}`);
  const actions = new InlineKeyboard();
  addEditorButton(actions, invoiceId, 'Сверить и исправить', webAppLink(invoiceId, privateWebAppUrl(chatId)), chatId);
  if (hasPhoto) actions.text('🖼 Фото', `view_photo:${invoiceId}`);
  if (actions.inline_keyboard[0].length) keyboard.row(...actions.inline_keyboard[0]);
  return keyboard;
}

export function iikoResultKeyboard(
  card: NonNullable<ReturnType<InvoiceWorkflow['getInvoiceCard']>>, result: SyncInvoiceResult, chatId?: number, search?: DraftSearch
): InlineKeyboard | undefined {
  const { id } = card.domain.invoice;
  if (result.queued) return createQueuedKeyboard(id, card.hasPhoto, chatId);
  if (result.requiresReview && result.reviewToken) return createIikoReviewKeyboard(id, result.reviewToken, card.hasPhoto, search);
  if (result.partial && !result.requiresReview) return createIikoResumeKeyboard(id, card.version, card.hasPhoto, chatId);
  return createPhotoKeyboard(id, card.hasPhoto, chatId);
}

export async function showMiniAppIikoResult(
  bot: Pick<Bot, 'api'>, workflow: InvoiceWorkflow, invoiceId: number, result: SyncInvoiceResult
): Promise<void> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) return;
  const search = workflow.draftSearch.last(invoiceId, result.reviewToken);
  const view = renderSyncOutcome(card.cardText, result, search);
  const { telegram_chat_id: chatId, card_message_id: messageId } = card.domain.invoice;
  if (!view.cardText || !chatId) return;
  const options = { parse_mode: 'HTML' as const, reply_markup: iikoResultKeyboard(card, result, chatId, search) };
  if (messageId) {
    try {
      await bot.api.editMessageText(chatId, messageId, view.cardText, options);
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('message is not modified')) return;
    }
  }
  const message = await bot.api.sendMessage(chatId, view.cardText, options);
  workflow.updateInvoiceTelegramMessage(invoiceId, chatId, message.message_id);
}

/** Re-renders the stored card message of an invoice (wherever it was sent). */
export async function updateTelegramInvoiceCard(
  bot: Pick<Bot, 'api'>,
  workflow: InvoiceWorkflow,
  invoiceId: number
): Promise<boolean> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) return false;
  if (['synced', 'rejected', 'needs_review'].includes(card.domain.invoice.status)) return false;
  const { telegram_chat_id: chatId, card_message_id: messageId, iiko_kitchen_document: kitchen } = card.domain.invoice;
  if (!chatId || !messageId) return false;

  const { version } = card;
  const queued = workflow.sendQueue.has(invoiceId);
  const partial = kitchen ? renderSyncOutcome(card.cardText,
    { success: false, partial: true, documentNumbers: { kitchen } }) : undefined;
  const text = queued ? queuedCardText(card.cardText, kitchen || undefined) : partial?.cardText || card.cardText;
  const keyboard = queued
    ? createQueuedKeyboard(invoiceId, card.hasPhoto, chatId)
    : kitchen
      ? createIikoResumeKeyboard(invoiceId, version, card.hasPhoto, chatId)
      : createInvoiceKeyboard(invoiceId, card.hasPhoto, privateWebAppUrl(chatId), workflow.canUndo(invoiceId), version, chatId);
  try {
    await bot.api.editMessageText(chatId, messageId, text, { parse_mode: 'HTML', reply_markup: keyboard });
    return true;
  } catch (err) {
    console.warn(`[Bot] Не удалось обновить сообщение ${messageId} в чате ${chatId}:`, err);
    return false;
  }
}

/** Tells the chat that an invoice was rejected or merged from the Mini App. */
export async function showMiniAppInvoiceRejected(
  bot: Pick<Bot, 'api'>, workflow: InvoiceWorkflow, invoiceId: number
): Promise<void> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) return;
  const { telegram_chat_id: chatId, card_message_id: messageId } = card.domain.invoice;
  if (!chatId) return;
  const status = closedStatusText(card.domain.invoice);
  const text = `${clampTelegramHtml(card.cardText, 3500)}\n\n${status}`;
  const reply_markup = createRejectedKeyboard(card.domain.invoice, card.hasPhoto);
  if (messageId) {
    try {
      await bot.api.editMessageText(chatId, messageId, text, { parse_mode: 'HTML', reply_markup });
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('message is not modified')) return;
    }
  }
  await bot.api.sendMessage(chatId, `<b>#${invoiceId}</b> · ${status}`, { parse_mode: 'HTML', reply_markup }).catch(() => {});
}

/** Tells the chat that drafts of a sent invoice were rewritten from the Mini App. */
export async function showSentUpdate(
  bot: Pick<Bot, 'api'>, workflow: InvoiceWorkflow, invoiceId: number, result: SentUpdateResult
): Promise<void> {
  const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
  if (!invoice?.telegram_chat_id) return;
  const total = (result.total ?? 0).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  await bot.api.sendMessage(invoice.telegram_chat_id,
    `✏️ <b>Накладная #${invoiceId} изменена в iiko.</b>\nЧерновик: <code>${escapeHtml((result.numbers || []).join(', '))}</code>\nПозиций: ${result.lineCount ?? 0} на ${total} ₽`, {
      parse_mode: 'HTML',
      ...(invoice.card_message_id
        ? { reply_parameters: { message_id: invoice.card_message_id, allow_sending_without_reply: true } } : {})
    });
}

/** Tells the chat what the send queue did: the card is updated and a new message raises a notification. */
export async function showSendQueueEvent(
  bot: Pick<Bot, 'api'>, workflow: InvoiceWorkflow, event: SendQueueEvent
): Promise<void> {
  const { invoiceId } = event;
  const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
  if (!invoice?.telegram_chat_id) return;
  const name = `Накладная #${invoiceId}`;
  let text: string;

  if (event.kind === 'expired') {
    await updateTelegramInvoiceCard(bot, workflow, invoiceId);
    text = `⚠️ <b>${name} не отправлена.</b>\nСвязь с iiko не восстановилась за 2 часа. Нажмите кнопку отправки на карточке, чтобы поставить её в очередь снова.`;
  } else {
    const result: SyncInvoiceResult = event.kind === 'result' ? event.result
      : { success: false, requiresReview: true, reviewToken: event.reviewToken };
    const card = workflow.getInvoiceCard(invoiceId)!;
    if (renderSyncOutcome(card.cardText, result).cardText) await showMiniAppIikoResult(bot, workflow, invoiceId, result);
    else await updateTelegramInvoiceCard(bot, workflow, invoiceId);

    if (result.success) {
      text = `✅ <b>${name} создана в iiko.</b>\nНомер: <code>${escapeHtml(result.documentNumber || '')}</code>`;
    } else if (result.queued) {
      text = `🕓 <b>${name}:</b> черновик кухни №<code>${escapeHtml(result.documentNumbers?.kitchen || '—')}</code> создан, хозсклад остаётся в очереди.`;
    } else if (result.requiresReview) {
      text = `⚠️ <b>${name}: проверьте документы в iikoWeb</b> и выберите результат на карточке.`;
    } else {
      text = `⚠️ <b>${name} не отправлена.</b>\n${escapeHtml(result.message || 'Ошибка отправки в iiko')}`;
    }
  }

  await bot.api.sendMessage(invoice.telegram_chat_id, text, {
    parse_mode: 'HTML',
    ...(invoice.card_message_id
      ? { reply_parameters: { message_id: invoice.card_message_id, allow_sending_without_reply: true } } : {})
  });
}

export function withEditableBlock(intro: string, editableText: string, label: string): string {
  const block = `\n\n${label}\n<pre><code>${escapeHtml(editableText)}</code></pre>`;
  if (intro.length + block.length <= TELEGRAM_TEXT_LIMIT) return intro + block;
  return clampTelegramHtml(intro, 3650) +
    '\n\nПолный список позиций доступен в Mini App.';
}

/** The "how to edit" prompt shown under a card. */
export function editPromptText(invoiceId: number, editableText: string, chatId?: number): string {
  return withEditableBlock(
    `✏️ <b>Редактирование накладной #${invoiceId}</b>\n\n` +
      (chatId && chatId < 0 ? 'Ответьте на это сообщение текстом или голосом:\n' : 'Напишите или наговорите правку:\n') +
      '<code>1: 10 кг * 45</code> — количество и цена строки 1\n' +
      '<code>1: 12 кг</code>, <code>1: цена 50</code> — одно значение\n' +
      '<code>удалить 2</code> — убрать строку 2\n' +
      '<code>+ Чеснок 2 кг по 300</code> — добавить строку\n' +
      '<code>поставщик: …</code>, <code>дата: …</code>, <code>склад: хоз</code>\n' +
      'Выбор товара iiko и фасовка — в /help.',
    editableText,
    '📋 <i>Нажмите на текст ниже, чтобы скопировать и отредактировать:</i>'
  );
}

/** Confirmation after a text/voice edit was applied. `summary` is HTML: the total and the open checks. */
export function editAppliedText(
  invoiceId: number, message: string, editableText: string, cardUpdated = true, summary = ''
): string {
  const status = cardUpdated
    ? `⬆️ <b>Карточка накладной #${invoiceId} выше обновлена!</b>`
    : 'Правка сохранена.';
  const text = [`✅ ${escapeHtml(message)}`, summary, status].filter(Boolean).join('\n\n');
  // The card above already shows the lines; the full text is only needed when the card could not be updated.
  return cardUpdated ? clampTelegramHtml(text) : withEditableBlock(text, editableText, 'Текущий состав');
}

export interface SyncOutcomeView {
  /** New text for the card message, when the card itself changes. */
  cardText?: string;
  /** Extra message to send to the chat. */
  reply?: string;
  react: string;
  /** Whether the card keeps its action buttons (retryable failure). */
  keepButtons: boolean;
  reviewButton?: boolean;
  /** Leave the card's keyboard untouched (another sync of this invoice is still running). */
  leaveMarkup?: boolean;
  queued?: boolean;
}

const searchTime = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });

/** What the search for a lost draft found and what to do next, as HTML. */
export function draftSearchText({ outcome, at }: DraftSearch): string {
  const list = (numbers: string[]) => numbers.map(n => `№<code>${escapeHtml(n)}</code>`).join(', ');
  const time = `\n<i>Искал в ${searchTime.format(at)} МСК.</i>`;
  switch (outcome.status) {
    case 'found': {
      const { number, lineCount, sum, posted } = outcome.document;
      return `🔎 <b>Нашёл ${posted ? 'проведённый документ' : 'черновик'} №<code>${escapeHtml(number)}</code></b>: `
        + `${lineCount} поз. на ${sum.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽.\n`
        + `Поставщик, дата, склад и строки совпадают. Если это он, подтвердите кнопкой ниже.${time}`;
    }
    case 'incomplete':
      return `🔎 <b>В iiko есть черновик ${list(outcome.numbers)} без позиций.</b>\n`
        + `Похоже, связь пропала до сохранения строк. Удалите его в iikoWeb и нажмите «Черновика нет», чтобы отправить накладную заново.${time}`;
    case 'different':
      return `🔎 <b>Точного совпадения нет.</b> У ${list(outcome.numbers)} другие строки или реквизиты. Сверьте в iikoWeb.${time}`;
    case 'many':
      return `🔎 <b>Подходят несколько черновиков:</b> ${list(outcome.numbers)}. Сверьте их в iikoWeb и укажите номер через «Черновик найден».${time}`;
    case 'none':
      return `🔎 <b>Похожий черновик в iiko не нашёл.</b> Перед повторной отправкой сверьте «Документы» в iikoWeb.${time}`;
    case 'unavailable':
      return `🔎 <b>Поискать в iiko не удалось:</b> ${escapeHtml(outcome.reason)}.${time}`;
  }
}

/** How a sync result is shown in the chat. */
export function renderSyncOutcome(fullCardText: string, result: SyncInvoiceResult, search?: DraftSearch): SyncOutcomeView {
  const found = result.requiresReview && search ? `\n\n${draftSearchText(search)}` : '';
  const timing = result.durationMs == null || result.isMock ? ''
    : `\n${result.success ? 'Отправка в iiko заняла' : 'Время попытки'} ${(result.durationMs / 1000).toFixed(1).replace('.', ',')} с`;
  if (result.success) {
    const modeNotice = result.isMock ? ' <i>(демо-режим)</i>' : '';
    const warnings = result.unitWarnings || [];
    const hidden = warnings.length - MAX_UNIT_WARNINGS_SHOWN;
    const unitNotice = warnings.length
      ? `\n` + warnings.slice(0, MAX_UNIT_WARNINGS_SHOWN).map(w => `⚠️ ${escapeHtml(w)}`).join('\n') +
        (hidden > 0 ? `\n<i>Ещё предупреждений по единицам: ${hidden}</i>` : '')
      : '';
    const docInfo = result.documentNumbers?.kitchen && result.documentNumbers?.household
      ? `Номера накладных (раздельно по складам):\n• 🍽 Склад Кухня: <code>${escapeHtml(result.documentNumbers.kitchen)}</code>\n• 🏠 Хоз склад: <code>${escapeHtml(result.documentNumbers.household)}</code>`
      : `Номер накладной: <code>${escapeHtml(result.documentNumber || '')}</code>`;
    return {
      react: '✅',
      keepButtons: false,
      cardText: withStatus(fullCardText, `\n\n✅ <b>Создано в iiko!</b>\n${docInfo}${modeNotice}${timing}${unitNotice}\n<i>Зайдите в iikoWeb и проведите документы.</i>`)
    };
  }

  if (result.queued) {
    return { react: '👌', keepButtons: false, queued: true, cardText: queuedCardText(fullCardText, result.documentNumbers?.kitchen) };
  }

  if (result.inProgress) {
    return {
      react: '⏳',
      keepButtons: false,
      leaveMarkup: true,
      reply: `⏳ <b>Накладная уже отправляется в iiko.</b> Дождитесь результата, повторно нажимать не нужно.`
    };
  }

  if (result.alreadySynced) {
    return {
      react: '⚠️',
      keepButtons: false,
      reply: `⚠️ <b>Накладная уже была отправлена в iiko.</b>${result.documentNumber ? `\n${escapeHtml(result.documentNumber)}` : ''}`
    };
  }

  if (result.rejected) {
    return { react: '⚠️', keepButtons: false, reply: escapeHtml(result.message || 'Накладная отклонена.') };
  }

  if (result.partial) {
    const kitchenDoc = escapeHtml(result.documentNumbers?.kitchen || result.documentNumber || '—');
    const householdDoc = result.documentNumbers?.household;
    const householdStatus = result.requiresReview
      ? `Результат не подтверждён${householdDoc ? ` · №${escapeHtml(householdDoc)}` : ''}`
      : 'Ожидает отправки';
    const nextStep = result.requiresReview
      ? 'Сначала проверьте документы хозсклада в iikoWeb. Затем выберите результат проверки ниже.'
      : 'Кнопка ниже отправляет только позиции хозсклада.';
    return {
      react: '⚠️',
      keepButtons: false,
      reviewButton: result.requiresReview,
      cardText: withStatus(fullCardText, `\n\n⚠️ <b>Частично создано в iiko!</b>\n• 🍽 Склад Кухня: <code>${kitchenDoc}</code>\n• 🏠 Хоз склад: <i>${householdStatus}</i>\n\n<i>${nextStep}</i>${found}`),
      reply: result.message ? `⚠️ <b>Частичное создание в iiko:</b>\n\n${escapeHtml(result.message)}${timing}` : undefined
    };
  }

  if (result.requiresReview) {
    const reference = result.documentNumber ? `\nНомер черновика: <code>${escapeHtml(result.documentNumber)}</code>` : '';
    return {
      react: '⚠️',
      keepButtons: false,
      reviewButton: true,
      cardText: withStatus(fullCardText,
        `\n\n⚠️ <b>Проверьте черновик в iikoWeb</b>${reference}\nОткройте «Документы» и проверьте наличие накладной. Затем выберите результат проверки ниже.${found}`)
    };
  }

  if (result.problems?.length) {
    return {
      react: '⚠️',
      keepButtons: true,
      reply: `⚠️ <b>Накладная не отправлена. Исправьте:</b>\n${result.problems.map(p => `• ${escapeHtml(p)}`).join('\n')}\n\n<i>Нажмите «Сверить и исправить» под карточкой (или «Правка в чате») и отправьте ещё раз.</i>`
    };
  }

  if (result.unmatched?.length) {
    return {
      react: '⚠️',
      keepButtons: true,
      reply: `⚠️ <b>Создание в iiko заблокировано:</b>\n\n${escapeHtml(result.message || 'Обнаружены несопоставленные позиции')}\n\n<i>Нажмите «Сверить и исправить» под карточкой, выберите товары iiko и отправьте ещё раз.</i>`
    };
  }

  return {
    react: '⚠️',
    keepButtons: true,
    reply: `⚠️ <b>Ошибка iiko:</b> ${escapeHtml(result.message || 'Неизвестная ошибка')}${timing}`
  };
}

/** Downloads a Telegram file (photo, voice) into memory. */
export async function downloadTelegramFile(api: Api, fileId: string, what: 'фото' | 'аудио'): Promise<Buffer> {
  const signal = AbortSignal.timeout(60_000);
  try {
    // grammY accepts native abort signals at runtime but declares the polyfill type.
    const file = await api.getFile(fileId, signal as unknown as Parameters<Api['getFile']>[1]);
    if (!file.file_path) throw new Error(`Не удалось получить путь к ${what} в Telegram.`);
    const res = await fetch(`https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`, { signal });
    if (!res.ok) throw new Error(`Ошибка загрузки ${what} из Telegram: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (signal.aborted) throw new Error(`Telegram не успел загрузить ${what}. Отправьте его ещё раз.`);
    throw err;
  }
}
