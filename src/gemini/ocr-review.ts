import { normalizeName } from '../db/invoices.repo.js';
import { OCR_INVOICE_FIELDS, OCR_ITEM_FIELDS, type InvoiceData } from '../types/index.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';
import { roundMoney } from '../workflow/invoice-rules.js';

function normalizedField(field: string, value: string | number | null | undefined) {
  if (typeof value === 'string') {
    if (field === 'supplier_invoice_number') return value.trim();
    return field === 'date' ? normalizeInvoiceDate(value) ?? value.trim() : normalizeName(value);
  }
  return typeof value === 'number' && field !== 'qty' ? roundMoney(value) : value;
}

export function mergeOcrReview(chosen: InvoiceData, other: InvoiceData, flagDifferences = false): void {
  const otherHasItemFlags = other.items.some(item => item.ocr_uncertain_fields?.length);
  if (!flagDifferences && !other.ocr_uncertain_fields?.length && !otherHasItemFlags) return;
  const header = new Set([...(chosen.ocr_uncertain_fields ?? []), ...(other.ocr_uncertain_fields ?? [])]);
  if (flagDifferences) {
    for (const field of OCR_INVOICE_FIELDS) {
      if (field !== 'items' && normalizedField(field, chosen[field]) !== normalizedField(field, other[field])) header.add(field);
    }
  }

  // Only attach row-specific differences when the two readings kept the same line order.
  const aligned = chosen.items.length === other.items.length &&
    chosen.items.every((item, index) => normalizeName(item.name) === normalizeName(other.items[index].name));
  if (!aligned) {
    if (flagDifferences || otherHasItemFlags) header.add('items');
  } else {
    for (const [index, item] of chosen.items.entries()) {
      const alternate = other.items[index];
      const fields = new Set([...(item.ocr_uncertain_fields ?? []), ...(alternate.ocr_uncertain_fields ?? [])]);
      if (flagDifferences) {
        for (const field of OCR_ITEM_FIELDS) {
          if (normalizedField(field, item[field]) !== normalizedField(field, alternate[field])) fields.add(field);
        }
      }
      if (fields.size) item.ocr_uncertain_fields = [...fields];
    }
  }
  if (header.size) chosen.ocr_uncertain_fields = [...header];
}
