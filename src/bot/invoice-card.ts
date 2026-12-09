import { Api, Bot, InlineKeyboard } from 'grammy';
import { config } from '../config.js';
import { invoiceVersion } from '../db/invoices.repo.js';
import type { InvoiceWorkflow, SyncInvoiceResult } from '../workflow/invoice-workflow.js';
import { escapeHtml, clampTelegramHtml } from './formatter.js';

const TELEGRAM_TEXT_LIMIT = 4096;
const MAX_UNIT_WARNINGS_SHOWN = 5;

/** Card text plus a status block, with the card shortened so the status always fits. */
function withStatus(fullCardText: string, status: string): string {
  const room = Math.min(3500, TELEGRAM_TEXT_LIMIT - status.length - 100);
  return clampTelegramHtml(fullCardText, Math.max(500, room)) + status;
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

export function createInvoiceKeyboard(
  invoiceId: number,
  hasPhoto = true,
  webAppUrl?: string,
  canUndo = false,
  version?: string
): InlineKeyboard {
  const confirmData = version ? `confirm:${invoiceId}:${version}` : `confirm:${invoiceId}`;
  const kb = new InlineKeyboard()
    .text('✅ Создать в iiko', confirmData)
    .text('❌ Отклонить', `reject:${invoiceId}`)
    .row();

  const link = webAppLink(invoiceId, webAppUrl);
  if (link) {
    kb.webApp('📱 Редактор (Mini App)', link);
  } else {
    kb.text('🎙 Наговорить / Написать правку', `edit:${invoiceId}`);
  }

  kb.text('🔄 Склад', `toggle_wh:${invoiceId}`);
  if (hasPhoto) {
    kb.text('🖼 Фото', `view_photo:${invoiceId}`);
  }

  // Row 3: quick actions (voice/text assistant & undo)
  if (link || canUndo) {
    const row3 = kb.row();
    if (link) row3.text('🎙 Наговорить / Написать правку', `edit:${invoiceId}`);
    if (canUndo) row3.text('↩️ Отменить правку', `undo:${invoiceId}`);
  }

  return kb;
}

export function createEditKeyboard(invoiceId: number, canUndo = false, webAppUrl?: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  const link = webAppLink(invoiceId, webAppUrl);
  if (link) kb.webApp('📱 Открыть в Mini App', link).row();
  if (canUndo) kb.text('↩️ Отменить правку', `undo:${invoiceId}`).row();
  kb.text('🗑 Удалить строку...', `del_picker:${invoiceId}`)
    .text('🔙 Завершить', `finish_edit:${invoiceId}`);
  return kb;
}

export function createPhotoKeyboard(invoiceId: number, hasPhoto?: boolean): InlineKeyboard | undefined {
  return hasPhoto ? new InlineKeyboard().text('🖼 Фото', `view_photo:${invoiceId}`) : undefined;
}

export function createIikoReviewKeyboard(invoiceId: number, token: string, hasPhoto = false): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text('Черновика нет', `retry_reviewed:${invoiceId}:${token}`)
    .text('Черновик найден', `review_found:${invoiceId}:${token}`);
  if (hasPhoto) keyboard.row().text('🖼 Фото', `view_photo:${invoiceId}`);
  return keyboard;
}

/** Re-renders the stored card message of an invoice (wherever it was sent). */
export async function updateTelegramInvoiceCard(
  bot: Pick<Bot, 'api'>,
  workflow: InvoiceWorkflow,
  invoiceId: number,
  cardText?: string,
  hasPhoto?: boolean
): Promise<boolean> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) return false;
  if (['synced', 'rejected', 'needs_review'].includes(card.domain.invoice.status)) return false;

  const chatId = card.domain.invoice.telegram_chat_id;
  const messageId = card.domain.invoice.card_message_id;
  if (!chatId || !messageId) return false;

  try {
    await bot.api.editMessageText(chatId, messageId, cardText || card.cardText, {
      parse_mode: 'HTML',
      reply_markup: createInvoiceKeyboard(
        invoiceId,
        hasPhoto !== undefined ? hasPhoto : card.hasPhoto,
        privateWebAppUrl(chatId),
        workflow.canUndo(invoiceId),
        invoiceVersion(card.domain.invoice.raw_json)
      )
    });
    return true;
  } catch (err) {
    console.warn(`[Bot] Не удалось обновить сообщение ${messageId} в чате ${chatId}:`, err);
    return false;
  }
}

const EDIT_COMMANDS_HELP =
  `• <code>1: 15 * 600</code> — изменить строку 1 (кол-во * цена)\n` +
  `• <code>1 15 600</code> — короткий формат (строка кол-во цена)\n` +
  `• <code>1 склад хоз</code> — перевести строку на Хоз склад\n` +
  `• <code>удалить 2</code> — удалить строку 2\n` +
  `• <code>+ Салфетки 5 * 60</code> — добавить позицию\n` +
  `• <code>поставщик: Название</code> — сменить поставщика\n\n`;

export function withEditableBlock(intro: string, editableText: string, label: string): string {
  const block = `\n\n${label}\n<pre><code>${escapeHtml(editableText)}</code></pre>`;
  if (intro.length + block.length <= TELEGRAM_TEXT_LIMIT) return intro + block;
  return clampTelegramHtml(intro, 3650) +
    '\n\nПолный список доступен в Mini App. В чате используйте точечные команды по номеру строки.';
}

/** The "how to edit" prompt shown under a card. `withExamples` adds free-text examples. */
export function editPromptText(invoiceId: number, editableText: string, withExamples = true): string {
  const intro = withExamples
    ? `🎙 <b>Наговорите голосом</b> или <b>напишите свободным текстом:</b>\n` +
      `• «Помидоры не по 200, а по 180»\n` +
      `• «Поставщик ИП Ахмедов»\n` +
      `• «Удали вторую строку и добавь перчатки 2 пачки по 150»\n\n` +
      `<i>Либо точечной командой:</i>\n`
    : `🎙 <b>Наговорите голосом</b> или <b>напишите свободным текстом</b> (например: «Помидоры не по 200, а по 180»).\n\n` +
      `<i>Либо отправьте точечную команду:</i>\n`;
  return withEditableBlock(
    `✏️ <b>Редактирование накладной #${invoiceId}</b>\n\n${intro}${EDIT_COMMANDS_HELP.trimEnd()}`,
    editableText,
    '📋 <i>Нажмите на текст ниже, чтобы скопировать и отредактировать:</i>'
  );
}

/** Confirmation after a text/voice edit was applied. */
export function editAppliedText(invoiceId: number, message: string, editableText: string, cardUpdated = true): string {
  const status = cardUpdated
    ? `⬆️ <b>Карточка накладной #${invoiceId} выше обновлена!</b>`
    : `Правка сохранена. Открыть актуальную карточку можно командой <code>/invoice ${invoiceId}</code>.`;
  return withEditableBlock(`✅ ${escapeHtml(message)}\n\n${status}`, editableText, 'Текущий состав');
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
}

/** How a sync result is shown in the chat. */
export function renderSyncOutcome(fullCardText: string, result: SyncInvoiceResult): SyncOutcomeView {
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
      cardText: withStatus(fullCardText, `\n\n✅ <b>Создано в iiko!</b>\n${docInfo}${modeNotice}${unitNotice}\n<i>Зайдите в iikoWeb и проведите документы.</i>`)
    };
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
    const householdStatus = result.requiresReview ? 'Результат не подтверждён' : 'Ошибка отправки';
    const nextStep = result.requiresReview
      ? 'Сначала проверьте документы хозсклада в iikoWeb. Если черновик есть, сверьте его позиции. Если черновика нет, отправьте хозтовары отдельной накладной.'
      : 'Позиции хозсклада можно внести вручную в iikoWeb или прислать отдельным сообщением.';
    return {
      react: '⚠️',
      keepButtons: false,
      cardText: withStatus(fullCardText, `\n\n⚠️ <b>Частично создано в iiko!</b>\n• 🍽 Склад Кухня: <code>${kitchenDoc}</code>\n• 🏠 Хоз склад: <i>${householdStatus}</i>\n\n<i>${nextStep}</i>`),
      reply: `⚠️ <b>Частичное создание в iiko:</b>\n\n${escapeHtml(result.message || '')}\n\n<i>${nextStep}</i>`
    };
  }

  if (result.requiresReview) {
    const reference = result.documentNumber ? `\nНомер черновика: <code>${escapeHtml(result.documentNumber)}</code>` : '';
    return {
      react: '⚠️',
      keepButtons: false,
      reviewButton: true,
      cardText: withStatus(fullCardText,
        `\n\n⚠️ <b>Проверьте черновик в iikoWeb</b>${reference}\nОткройте «Документы» и проверьте наличие накладной. Затем выберите результат проверки ниже.`)
    };
  }

  if (result.unmatched?.length) {
    return {
      react: '⚠️',
      keepButtons: true,
      reply: `⚠️ <b>Создание в iiko заблокировано:</b>\n\n${escapeHtml(result.message || 'Обнаружены несопоставленные позиции')}\n\n<i>Откройте редактор через /app в личном чате с ботом. Выберите товары, сохраните правки и повторите отправку.</i>`
    };
  }

  return {
    react: '⚠️',
    keepButtons: true,
    reply: `⚠️ <b>Ошибка iiko:</b> ${escapeHtml(result.message || 'Неизвестная ошибка')}`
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
