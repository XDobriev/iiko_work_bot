import { roundMoney } from '../shared/amounts.js';

type Row = Record<string, unknown>;
type AmountField = 'qty' | 'price' | 'sum';

/** Empty on paper: null, missing or zero. A mark for review means something is written there. */
function readAmounts(row: Row) {
  const marks = new Set(Array.isArray(row.ocr_uncertain_fields) ? row.ocr_uncertain_fields as string[] : []);
  const value = (field: AmountField) => {
    const amount = Number(row[field] ?? 0);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
  };
  return { marks, qty: value('qty'), price: value('price'), sum: value('sum') };
}

/** Rows of the paper that never reached the answer: gaps in the numbering or a bigger row count. */
function countMissing(rows: Row[], total: unknown): number {
  const numbers = new Set(rows.map(row => row.row).filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0));
  const gaps = numbers.size ? Math.max(...numbers) - numbers.size : 0;
  const uncounted = Number.isSafeInteger(total) ? (total as number) - rows.length : 0;
  return Math.max(0, gaps, uncounted);
}

/**
 * Turns the raw photo answer into invoice lines. A line with a name but no quantity and no sum was not
 * delivered: it goes to `blank_items`. A missing price or sum is calculated here, never by the model.
 */
export function splitPhotoRows(raw: unknown): { data: unknown; missingRows: number } {
  const source = raw as Row | null;
  if (!source || typeof source !== 'object' || !Array.isArray(source.items)) return { data: raw, missingRows: 0 };
  const rows = source.items.filter((row): row is Row => Boolean(row) && typeof row === 'object');
  const items: Row[] = [];
  const blank: string[] = [];
  for (const { row: _number, ...row } of rows) {
    const { marks, qty: readQty, price: readPrice, sum: readSum } = readAmounts(row);
    if (!readQty && !readSum && !marks.has('qty') && !marks.has('sum')) {
      const name = String(row.name ?? '').trim();
      if (name) blank.push(name);
      continue;
    }
    let [qty, price, sum] = [readQty, readPrice, readSum];
    if (!qty) {
      marks.add('qty');
      if (price && sum) qty = Number((sum / price).toPrecision(10));
    }
    if (!price && qty && sum) price = sum / qty;
    if (!sum) sum = roundMoney(qty * price);
    if (!price) marks.add('price');
    if (!sum) marks.add('sum');
    items.push({ ...row, qty, price, sum, ...(marks.size ? { ocr_uncertain_fields: [...marks] } : { ocr_uncertain_fields: undefined }) });
  }
  const { rows_total, ...rest } = source;
  return {
    data: { ...rest, items, ...(blank.length ? { blank_items: [...new Set(blank)] } : {}) },
    missingRows: countMissing(rows, rows_total)
  };
}
