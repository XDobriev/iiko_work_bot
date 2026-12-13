import { z } from 'zod';
import { normalizeName } from '../db/invoices.repo.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';
import { roundMoney } from '../workflow/invoice-rules.js';

export const MAX_OCR_DATASET_PHOTO_BYTES = 20_000_000;

const warehouse = z.enum(['kitchen', 'household']);
const money = z.number().finite();
const labelLineSchema = z.object({
  name: z.string().min(1), qty: z.number().finite(), unit: z.string().optional(),
  price: money, sum: money, warehouse: warehouse.optional()
});
const labelSchema = z.object({
  date: z.string().min(1), supplier: z.string().min(1), warehouse,
  total_written: money.nullable(), items: z.array(labelLineSchema).min(1)
});

export const ocrObservationSchema = labelSchema.partial().extend({ items: z.array(labelLineSchema.partial()).default([]) });
export const ocrDatasetRowSchema = z.object({
  image: z.string().min(1), expected: labelSchema, baseline: ocrObservationSchema.optional()
});
export const ocrPredictionRowSchema = z.object({ image: z.string().min(1), prediction: ocrObservationSchema });

export type OcrLabel = z.infer<typeof labelSchema>;
export type OcrObservation = z.infer<typeof ocrObservationSchema>;
export type OcrDatasetRow = z.infer<typeof ocrDatasetRowSchema>;

type ExpectedLine = OcrLabel['items'][number];
type ObservedLine = OcrObservation['items'][number];

function normalized(value?: string): string {
  return value ? normalizeName(value) : '';
}

function sameMoney(expected: number | null, actual: number | null | undefined): boolean {
  if (expected === null || actual == null) return expected === actual;
  return roundMoney(expected) === roundMoney(actual);
}

function sameQuantity(expected: number, actual?: number): boolean {
  return actual !== undefined && Math.abs(expected - actual) < 1e-9;
}

function compareLine(expected: ExpectedLine, observed: ObservedLine | undefined, full: boolean) {
  const qty = sameQuantity(expected.qty, observed?.qty);
  const unit = Boolean(observed) && normalized(expected.unit) === normalized(observed?.unit);
  const price = sameMoney(expected.price, observed?.price);
  const sum = sameMoney(expected.sum, observed?.sum);
  const warehouseCorrect = Boolean(observed) && expected.warehouse === observed?.warehouse;
  return { qty, unit, price, sum, warehouseCorrect, correct: qty && unit && price && (!full || (sum && warehouseCorrect)) };
}

function matchLines(expected: ExpectedLine[], observed: ObservedLine[], full: boolean): Map<number, ObservedLine> {
  const unmatched = new Set(observed.keys());
  const matches = new Map<number, ObservedLine>();
  // Match exact duplicates first so a different row order doesn't turn them into errors.
  for (const exact of [true, false]) {
    for (const [index, item] of expected.entries()) {
      if (matches.has(index)) continue;
      const name = normalized(item.name);
      if (!name) continue;
      for (const candidate of unmatched) {
        const line = observed[candidate];
        if (name !== normalized(line.name) || (exact && !compareLine(item, line, full).correct)) continue;
        matches.set(index, line);
        unmatched.delete(candidate);
        break;
      }
    }
  }
  return matches;
}

function metric() { return { correct: 0, total: 0 }; }

function count(result: ReturnType<typeof metric>, correct: boolean): void {
  result.total++;
  if (correct) result.correct++;
}

export function scoreOcrDataset(rows: OcrDatasetRow[], predictions?: ReadonlyMap<string, OcrObservation>) {
  const fields = {
    supplier: metric(), date: metric(), warehouse: metric(), writtenTotal: metric(),
    name: metric(), quantity: metric(), unit: metric(), price: metric(), lineSum: metric(), lineWarehouse: metric()
  };
  const wholeInvoices = metric();
  let observedImages = 0;
  let missingLines = 0;
  let extraLines = 0;
  for (const { image, expected, baseline } of rows) {
    const prediction = predictions ? predictions.get(image) : baseline;
    if (prediction) observedImages++;
    if (!prediction && !predictions) continue;
    // Older snapshots only recorded supplier, item names, units, quantities and prices.
    const full = Boolean(predictions || (prediction?.date !== undefined &&
      prediction.warehouse !== undefined && prediction.total_written !== undefined));
    const correctSupplier = normalized(expected.supplier) === normalized(prediction?.supplier);
    const expectedDate = normalizeInvoiceDate(expected.date);
    const correctDate = expectedDate !== null && expectedDate === normalizeInvoiceDate(prediction?.date);
    const correctWarehouse = expected.warehouse === prediction?.warehouse;
    const correctTotal = sameMoney(expected.total_written, prediction?.total_written);
    count(fields.supplier, correctSupplier);
    if (full) {
      count(fields.date, correctDate);
      count(fields.warehouse, correctWarehouse);
      count(fields.writtenTotal, correctTotal);
    }

    const predictedItems = prediction?.items ?? [];
    const matches = matchLines(expected.items, predictedItems, full);
    missingLines += expected.items.length - matches.size;
    extraLines += predictedItems.length - matches.size;
    let linesCorrect = predictedItems.length === expected.items.length;
    for (const [index, item] of expected.items.entries()) {
      const match = matches.get(index);
      const observed = compareLine(item, match, full);
      count(fields.name, Boolean(match));
      count(fields.quantity, observed.qty);
      count(fields.unit, observed.unit);
      count(fields.price, observed.price);
      if (full) {
        count(fields.lineSum, observed.sum);
        count(fields.lineWarehouse, observed.warehouseCorrect);
      }
      linesCorrect &&= observed.correct;
    }
    if (full) count(wholeInvoices, correctSupplier && correctDate && correctWarehouse && correctTotal && linesCorrect);
  }
  return { images: rows.length, observedImages, missingImages: rows.length - observedImages, wholeInvoices, missingLines, extraLines, fields };
}
