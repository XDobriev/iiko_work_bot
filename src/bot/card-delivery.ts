import { Bot, Context, InlineKeyboard } from 'grammy';
import type { InvoiceCard, InvoiceWorkflow } from '../workflow/invoice-workflow.js';
import type { SyncInvoiceResult } from '../iiko/invoice-sync.js';
import { clampTelegramHtml, escapeHtml } from './formatter.js';
import {
  closedStatusText,
  createIikoResumeKeyboard,
  createIikoReviewKeyboard,
  createInvoiceKeyboard,
  createPhotoKeyboard,
  createQueuedKeyboard,
  createRejectedKeyboard,
  iikoResultKeyboard,
  privateWebAppUrl,
  queuedCardText,
  renderSyncOutcome,
  updateTelegramInvoiceCard
} from './invoice-card.js';

/**
 * Доставка карточки накладной в Telegram: где лежит карточка, как её обновить или
 * отправить заново и как показать итог отправки в iiko. Обработчики сообщают только
 * что произошло; решения «обновить, иначе отправить» и запасные варианты живут здесь.
 */

export async function safeReact(ctx: Context, emoji: string): Promise<void> {
  try {
    await ctx.react(emoji as any);
  } catch {
    // Silently ignore if reactions are disabled in chat
  }
}

const cardDeliveries = new WeakMap<InvoiceWorkflow, Map<number, Promise<void>>>();

export function deliverCardOnce(workflow: InvoiceWorkflow, invoiceId: number, send: () => Promise<void>): Promise<void> {
  let deliveries = cardDeliveries.get(workflow);
  if (!deliveries) {
    deliveries = new Map();
    cardDeliveries.set(workflow, deliveries);
  }
  const active = deliveries.get(invoiceId);
  if (active) return active;

  const work = Promise.resolve().then(send).finally(() => deliveries.delete(invoiceId));
  deliveries.set(invoiceId, work);
  return work;
}

export async function openSavedInvoice(ctx: Context, workflow: InvoiceWorkflow, number: string): Promise<void> {
  const invoiceId = /^\d+$/.test(number) ? Number(number) : NaN;
  if (!Number.isSafeInteger(invoiceId) || invoiceId < 1) {
    await ctx.reply('Укажите номер накладной, например /invoice 42.');
    return;
  }

  const card = workflow.getInvoiceCard(invoiceId);
  const chat = ctx.chat;
  if (!card || !chat) {
    await ctx.reply('Накладная в этом чате не найдена.');
    return;
  }
  const invoice = card.domain.invoice;
  const sameChat = invoice.telegram_chat_id === chat.id;
  const unbound = !invoice.telegram_chat_id && chat.type === 'private'
    && (!invoice.telegram_user_id || invoice.telegram_user_id === ctx.from?.id);
  if (!sameChat && !unbound) {
    await ctx.reply('Накладная в этом чате не найдена.');
    return;
  }

  if (workflow.isSyncInProgress(invoiceId)) {
    await ctx.reply('Накладная отправляется в iiko. Дождитесь результата.');
    return;
  }
  await deliverCardOnce(workflow, invoiceId, () => sendSavedInvoiceCard(ctx.api, workflow, chat.id, card, ctx.reply.bind(ctx)));
}

export async function sendSavedInvoiceCard(
  api: Bot['api'], workflow: InvoiceWorkflow, chatId: number, card: InvoiceCard,
  reply: Context['reply'] = (text, other, signal) => api.sendMessage(chatId, text, other, signal)
): Promise<void> {
  const invoice = card.domain.invoice;
  const invoiceId = invoice.id;
  if (invoice.status === 'rejected' || invoice.status === 'synced') {
    const status = invoice.status === 'rejected'
      ? invoice.merged_into ? closedStatusText(invoice) : '❌ <b>Отклонена</b>'
      : `✅ <b>Документ в iiko:</b> ${escapeHtml(invoice.iiko_document_id || 'создан')}`;
    await reply(`${clampTelegramHtml(card.cardText, 3500)}\n\n${status}`, {
      parse_mode: 'HTML',
      reply_markup: invoice.status === 'rejected'
        ? createRejectedKeyboard(invoiceId, card.hasPhoto)
        : createPhotoKeyboard(invoiceId, card.hasPhoto, chatId)
    });
    return;
  }

  const needsReview = invoice.status === 'needs_review';
  const kitchen = invoice.iiko_kitchen_document || undefined;
  const document = invoice.iiko_document_id || undefined;
  const queued = workflow.sendQueue.has(invoiceId);
  const review = needsReview || kitchen
    ? renderSyncOutcome(card.cardText, {
      success: false,
      requiresReview: needsReview,
      partial: Boolean(kitchen),
      documentNumber: document,
      documentNumbers: kitchen ? { kitchen, household: document } : undefined
    })
    : undefined;
  const message = await reply(queued ? queuedCardText(card.cardText, kitchen) : review?.cardText || card.cardText, {
    parse_mode: 'HTML',
    reply_markup: queued
      ? createQueuedKeyboard(invoiceId, card.hasPhoto, chatId)
      : needsReview
        ? (invoice.iiko_attempt_token ? createIikoReviewKeyboard(invoiceId, invoice.iiko_attempt_token, card.hasPhoto) : undefined)
        : kitchen
          ? createIikoResumeKeyboard(invoiceId, card.version, card.hasPhoto, chatId)
          : createInvoiceKeyboard(invoiceId, card.hasPhoto, privateWebAppUrl(chatId), workflow.canUndo(invoiceId),
            card.version, chatId)
  });
  workflow.updateInvoiceTelegramMessage(invoiceId, chatId, message.message_id);
  const latest = workflow.getInvoiceCard(invoiceId);
  if (latest?.domain.invoice.raw_json !== invoice.raw_json) {
    await updateTelegramInvoiceCard({ api }, workflow, invoiceId);
  }
  if (invoice.card_message_id && invoice.card_message_id !== message.message_id) {
    await api.editMessageReplyMarkup(chatId, invoice.card_message_id, {
      reply_markup: new InlineKeyboard()
    }).catch(() => {});
  }
}

/** Обновляет сохранённую карточку; если сообщение недоступно — отправляет карточку заново. */
export async function refreshCardOrReopen(
  ctx: Context, workflow: InvoiceWorkflow, invoiceId: number, bot: Pick<Bot, 'api'> = ctx
): Promise<void> {
  if (!await updateTelegramInvoiceCard(bot, workflow, invoiceId)) {
    await openSavedInvoice(ctx, workflow, String(invoiceId));
  }
}

/** Показывает итог отправки в iiko в карточке; если её нельзя изменить — отдельным сообщением. */
export async function presentSyncOutcome(
  ctx: Context, workflow: InvoiceWorkflow, card: InvoiceCard, result: SyncInvoiceResult
): Promise<void> {
  const invoiceId = card.domain.invoice.id;
  const current = workflow.getInvoiceCard(invoiceId) || card;
  const view = renderSyncOutcome(current.cardText, result);
  await safeReact(ctx, view.react);

  if (view.cardText) {
    const replyMarkup = iikoResultKeyboard(current, result, ctx.chat?.id);
    try {
      await ctx.editMessageText(view.cardText, { parse_mode: 'HTML', reply_markup: replyMarkup });
    } catch {
      // The card could not be edited (too old or deleted): send the same result as a new message
      try {
        await ctx.reply(view.cardText, { parse_mode: 'HTML', reply_markup: replyMarkup });
      } catch {
        if (view.queued) {
          await ctx.reply(`🕓 Накладная #${invoiceId} в очереди на отправку.`, { reply_markup: replyMarkup });
          return;
        }
        if (view.reviewButton) {
          await ctx.reply('Проверьте наличие черновика в iikoWeb. Возобновить отправку можно только после проверки.', {
            reply_markup: replyMarkup
          });
          return;
        }
        const doc = result.documentNumber || result.documentNumbers?.kitchen || '—';
        const status = result.success
          ? `✅ <b>Накладная #${invoiceId} создана в iiko.</b>`
          : `⚠️ <b>Накладная #${invoiceId} частично создана в iiko.</b>`;
        await ctx.reply(`${status}\nНомер накладной: <code>${escapeHtml(doc)}</code>`, {
          parse_mode: 'HTML', reply_markup: replyMarkup
        });
      }
    }
  } else if (!view.leaveMarkup) {
    if (view.keepButtons) {
      await refreshCardOrReopen(ctx, workflow, invoiceId).catch(() => {});
    } else {
      await ctx.editMessageReplyMarkup({
        reply_markup: createPhotoKeyboard(invoiceId, card.hasPhoto, ctx.chat?.id) || new InlineKeyboard()
      }).catch(() => {});
    }
  }

  if (view.reply) {
    await ctx.reply(view.reply, { parse_mode: 'HTML' });
  }
}
