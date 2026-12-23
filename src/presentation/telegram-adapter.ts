import { InvoiceData, HistoricalComparison } from '../types/index.js';
import { formatInvoiceMessage, formatInvoiceSummary } from '../bot/formatter.js';
import type { CatalogProduct } from '../iiko/matcher.js';
import { formatEditableInvoice } from '../workflow/edit-commands.js';

export interface InvoicePresentationAdapter {
  /** `sent`: the invoice is already in iiko, so there is nothing left to warn about. */
  formatCard(invoiceId: number, data: InvoiceData, comparison?: HistoricalComparison, options?: { sent?: boolean }): string;
  formatVoiceCard(invoiceId: number, data: InvoiceData, comparison?: HistoricalComparison): string;
  formatEditable(data: InvoiceData): string;
  /** The total and the open checks, for messages that offer to send without showing the whole card. */
  formatSummary(data: InvoiceData, comparison: HistoricalComparison): string;
}

const DEFAULT_COMPARISON: HistoricalComparison = {
  isDuplicate: false,
  priceComparisons: [],
  totalPriceDelta: 0,
  mathDiscrepancy: false,
  discrepancyDiff: 0
};

export class TelegramPresentationAdapter implements InvoicePresentationAdapter {
  constructor(private readonly productsForDisplay?: () => readonly CatalogProduct[]) {}

  formatCard(invoiceId: number, data: InvoiceData, comparison?: HistoricalComparison, options?: { sent?: boolean }): string {
    return formatInvoiceMessage(invoiceId, data, comparison || DEFAULT_COMPARISON, this.productsFor(data), options);
  }

  formatSummary(data: InvoiceData, comparison: HistoricalComparison): string {
    return formatInvoiceSummary(data, comparison, this.productsFor(data));
  }

  private productsFor(data: InvoiceData): readonly CatalogProduct[] | undefined {
    return data.items.some(item => item.iiko_product_id) ? this.productsForDisplay?.() : undefined;
  }

  formatVoiceCard(invoiceId: number, data: InvoiceData, comparison?: HistoricalComparison): string {
    return `🎙 <b>Голосовая накладная:</b>\n\n` + this.formatCard(invoiceId, data, comparison);
  }

  formatEditable(data: InvoiceData): string {
    return formatEditableInvoice(data);
  }
}

export class HeadlessPresentationAdapter implements InvoicePresentationAdapter {
  formatCard(invoiceId: number, data: InvoiceData): string {
    const total = (data.items || []).reduce((acc, it) => acc + (it.sum || it.qty * it.price), 0);
    return `Invoice #${invoiceId} | ${data.supplier || 'Не указан'} | ${total} ₽ (${data.warehouse || 'kitchen'})`;
  }

  formatVoiceCard(invoiceId: number, data: InvoiceData): string {
    return `[Voice Invoice] ` + this.formatCard(invoiceId, data);
  }

  formatEditable(data: InvoiceData): string {
    return (data.items || []).map((it, i) => `${i + 1}: ${it.name} ${it.qty} * ${it.price}`).join('\n');
  }

  formatSummary(data: InvoiceData): string {
    return `${data.items.length} items`;
  }
}
