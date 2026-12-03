import { Api, Bot, InlineKeyboard } from 'grammy';
import { config } from '../config.js';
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

function webAppLink(invoiceId: number, webAppUrl?: string): string | null {
  const rawUrl = webAppUrl !== undefined ? webAppUrl : config.webapp.url;
  if (!rawUrl || !rawUrl.startsWith('https://')) return null;
  return rawUrl.includes('?') ? `${rawUrl}&invoiceId=${invoiceId}` : `${rawUrl}?invoiceId=${invoiceId}`;
}

export function createInvoiceKeyboard(
  invoiceId: number,
  hasPhoto = true,
  webAppUrl?: string,
  canUndo = false
): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text('✅ Создать в iiko', `confirm:${invoiceId}`)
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

/** Re-renders the stored card message of an invoice (wherever it was sent). */
export async function updateTelegramInvoiceCard(
  bot: Bot,
  workflow: InvoiceWorkflow,
  invoiceId: number,
  cardText?: string,
  hasPhoto?: boolean
): Promise<boolean> {
  const card = workflow.getInvoiceCard(invoiceId);
  if (!card) return false;

  const chatId = card.domain.invoice.telegram_chat_id;
  const messageId = card.domain.invoice.card_message_id;
  if (!chatId || !messageId) return false;

  try {
    await bot.api.editMessageText(chatId, messageId, cardText || card.cardText, {
      parse_mode: 'HTML',
      reply_markup: createInvoiceKeyboard(
        invoiceId,
        hasPhoto !== undefined ? hasPhoto : card.hasPhoto,
        undefined,
        workflow.canUndo(invoiceId)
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
  return (
    `✏️ <b>Редактирование накладной #${invoiceId}</b>\n\n` +
    intro +
    EDIT_COMMANDS_HELP +
    `📋 <i>Кликните/тапните по тексту ниже, чтобы скопировать и отредактировать:</i>\n\n` +
    `<pre><code>${escapeHtml(editableText)}</code></pre>`
  );
}

/** Confirmation after a text/voice edit was applied. */
export function editAppliedText(invoiceId: number, message: string, editableText: string): string {
  return (
    `✅ ${escapeHtml(message)}\n\n` +
    `⬆️ <b>Карточка накладной #${invoiceId} выше обновлена!</b>\n\n` +
    `Текущий состав:\n<pre><code>${escapeHtml(editableText)}</code></pre>`
  );
}

export interface SyncOutcomeView {
  /** New text for the card message, when the card itself changes. */
  cardText?: string;
  /** Extra message to send to the chat. */
  reply?: string;
  react: string;
  /** Whether the card keeps its action buttons (retryable failure). */
  keepButtons: boolean;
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
        (hidden > 0 ? `\n<i>…и ещё ${hidden} предупреждений по единицам</i>` : '')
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
      reply: `⚠️ <b>Накладная уже была создана в iiko!</b>\n${escapeHtml(result.message || '')}`
    };
  }

  if (result.partial) {
    const kitchenDoc = escapeHtml(result.documentNumbers?.kitchen || result.documentNumber || '—');
    return {
      react: '⚠️',
      keepButtons: false,
      cardText: withStatus(fullCardText, `\n\n⚠️ <b>Частично создано в iiko!</b>\n• 🍽 Склад Кухня: <code>${kitchenDoc}</code>\n• 🏠 Хоз склад: <i>Ошибка отправки</i>\n\n<i>Накладная кухни создана в iikoWeb. Хоз склад не был добавлен во избежание дублирования.</i>`),
      reply: `⚠️ <b>Частичное создание в iiko:</b>\n\n${escapeHtml(result.message || '')}\n\n<i>Накладная «Кухня» уже создана в iikoWeb (#${kitchenDoc}). Неотправленные позиции хоз склада можно провести вручную в iikoWeb или прислать отдельным сообщением.</i>`
    };
  }

  if (result.unmatched?.length) {
    return {
      react: '⚠️',
      keepButtons: true,
      reply: `⚠️ <b>Создание в iiko заблокировано:</b>\n\n${escapeHtml(result.message || 'Обнаружены несопоставленные позиции')}\n\n<i>Откройте [📱 Редактор (Mini App)], выберите товары из номенклатуры и нажмите «Создать в iiko».</i>`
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
  const file = await api.getFile(fileId);
  if (!file.file_path) {
    throw new Error(`Не удалось получить путь к ${what} в Telegram.`);
  }
  const res = await fetch(`https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`);
  if (!res.ok) {
    throw new Error(`Ошибка загрузки ${what} из Telegram: ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}
