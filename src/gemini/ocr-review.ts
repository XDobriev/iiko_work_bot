import { normalizeName } from '../db/invoices.repo.js';
import { OCR_INVOICE_FIELDS, OCR_ITEM_FIELDS, type InvoiceData, type InvoiceItem } from '../types/index.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';
import { roundMoney } from '../workflow/invoice-rules.js';

type OcrItemField = typeof OCR_ITEM_FIELDS[number];

function normalizedField(field: string, value: string | number | null | undefined) {
  if (typeof value === 'string') {
    if (field === 'supplier_invoice_number') return value.trim();
    return field === 'date' ? normalizeInvoiceDate(value) ?? value.trim() : normalizeName(value);
  }
  return typeof value === 'number' && field !== 'qty' ? roundMoney(value) : value;
}

/** Lines of two readings that describe the same paper row: by a unique name, then by position when the counts agree. */
function pairLines(chosen: InvoiceItem[], other: InvoiceItem[]) {
  const pairs = new Map<InvoiceItem, InvoiceItem>();
  const only = (items: InvoiceItem[], name: string) => {
    const same = items.filter(item => normalizeName(item.name) === name);
    return same.length === 1 ? same[0] : undefined;
  };
  for (const item of chosen) {
    const name = normalizeName(item.name);
    const match = only(chosen, name) && only(other, name);
    if (match) pairs.set(item, match);
  }
  const taken = new Set(pairs.values());
  if (chosen.length === other.length) {
    for (const [index, item] of chosen.entries()) {
      if (!pairs.has(item) && !taken.has(other[index])) {
        pairs.set(item, other[index]);
        taken.add(other[index]);
      }
    }
  }
  return { pairs, extra: chosen.filter(item => !pairs.has(item)), lacking: other.filter(item => !taken.has(item)) };
}

/**
 * Carries review marks from `other` to `chosen`. With `flagDifferences` the two are readings of one photo,
 * so their differences are marked too; `otherLost` is how many paper rows the other reading admits it skipped.
 */
export function mergeOcrReview(chosen: InvoiceData, other: InvoiceData, flagDifferences = false, otherLost = 0): void {
  const otherHasItemFlags = other.items.some(item => item.ocr_uncertain_fields?.length);
  if (!flagDifferences && !other.ocr_uncertain_fields?.length && !otherHasItemFlags) return;
  const header = new Set([...(chosen.ocr_uncertain_fields ?? []), ...(other.ocr_uncertain_fields ?? [])]);
  if (flagDifferences) {
    for (const field of OCR_INVOICE_FIELDS) {
      if (field !== 'items' && normalizedField(field, chosen[field]) !== normalizedField(field, other[field])) header.add(field);
    }
  }

  const mark = (item: InvoiceItem, fields: Iterable<OcrItemField>) => {
    const all = new Set([...(item.ocr_uncertain_fields ?? []), ...fields]);
    if (all.size) item.ocr_uncertain_fields = [...all];
  };
  const { pairs, extra, lacking } = pairLines(chosen.items, other.items);
  for (const [item, alternate] of pairs) {
    mark(item, alternate.ocr_uncertain_fields ?? []);
    if (flagDifferences) mark(item, OCR_ITEM_FIELDS.filter(field => normalizedField(field, item[field]) !== normalizedField(field, alternate[field])));
  }
  // Repeated names cannot be told apart, so every such line gets the mark.
  for (const lost of lacking) {
    for (const item of extra) {
      if (normalizeName(item.name) === normalizeName(lost.name)) mark(item, lost.ocr_uncertain_fields ?? []);
    }
  }

  if (flagDifferences) {
    const otherBlank = new Set(other.blank_items?.map(normalizeName));
    const blankThere = extra.filter(item => otherBlank.has(normalizeName(item.name)));
    // Numbers in a line the other reading saw empty most likely belong to a neighbour.
    for (const item of blankThere) mark(item, ['qty', 'price', 'sum']);
    if (lacking.length || extra.length - blankThere.length > otherLost) header.add('items');
    const known = new Set([...chosen.items.map(item => item.name), ...(chosen.blank_items ?? [])].map(normalizeName));
    const blank = [...(chosen.blank_items ?? []), ...(other.blank_items ?? []).filter(name => !known.has(normalizeName(name)))];
    if (blank.length) chosen.blank_items = blank;
  }
  if (header.size) chosen.ocr_uncertain_fields = [...header];
}
