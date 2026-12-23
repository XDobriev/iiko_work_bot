import { convertMetricAmount, metricUnitFactor, normalizeIikoName } from '../iiko/matcher.js';
import type { RecognitionSource } from '../db/invoices.repo.js';
import type { InvoiceData, InvoiceItem } from '../types/index.js';
import { normalizeInvoiceDate } from './invoice-date.js';
import { lineSum } from './invoice-rules.js';

export const FAILURE_KINDS = [
  'recognition_failed', 'send_no_connection', 'send_rejected', 'send_uncertain', 'send_expired', 'update_failed'
] as const;
export type FailureKind = typeof FAILURE_KINDS[number];

/** A photo invoice of the period: what the model read and what the invoice says now. */
export interface QualityRow {
  status: string;
  /** Confirmed delivery: it reached iiko and can be trusted as the right answer. */
  sent: number;
  model: string | null;
  source: string;
  approved: string;
}

export interface FailureEvent {
  kind: string;
  invoiceId: number | null;
  detail: string | null;
}

export interface Corrections {
  /** Lines the model read. */
  lines: number;
  corrected: number;
  name: number;
  qty: number;
  price: number;
  sum: number;
  added: number;
  removed: number;
  supplierFixed: boolean;
  dateFixed: boolean;
}

export interface QualityReport extends Omit<Corrections, 'supplierFixed' | 'dateFixed'> {
  days: number;
  recognized: number;
  sent: number;
  rejected: number;
  /** Sent without a single correction. */
  clean: number;
  supplierFixed: number;
  dateFixed: number;
  suppliers: Array<{ supplier: string; invoices: number; corrected: number; lines: number }>;
  models: Array<{ model: string; sent: number; clean: number }>;
  failures: Array<{ kind: FailureKind; events: number; invoices: number; reasons: Array<{ text: string; count: number }> }>;
  /** When failures started to be recorded, DD.MM.YYYY. */
  since: string;
}

type Read = RecognitionSource['items'][number];

/** Matches read lines to final ones: by name, then by quantity and sum, then sum, then position. */
function pairLines(read: Read[], final: InvoiceItem[]): Array<[Read, InvoiceItem]> {
  const pairs: Array<[Read, InvoiceItem]> = [];
  const left = new Set(read.keys());
  const free = new Set(final.keys());
  const rules: Array<(a: number, b: number) => boolean> = [
    (a, b) => normalizeIikoName(read[a].name) === normalizeIikoName(final[b].name),
    (a, b) => read[a].qty === (final[b].package_conversion?.sourceQty ?? final[b].qty)
      && Math.abs(lineSum({ sum: 0, ...read[a] }) - lineSum(final[b])) < 0.01,
    (a, b) => Math.abs(lineSum({ sum: 0, ...read[a] }) - lineSum(final[b])) < 0.01,
    (a, b) => a === b
  ];
  for (const same of rules) {
    for (const a of left) {
      const b = [...free].find(candidate => same(a, candidate));
      if (b === undefined) continue;
      pairs.push([read[a], final[b]]);
      left.delete(a);
      free.delete(b);
    }
  }
  return pairs;
}

/** What had to be changed by hand. Packaging and gram-to-kilogram conversions are the bot's own work. */
export function compareRecognition(source: RecognitionSource, approved: InvoiceData): Corrections {
  const pairs = pairLines(source.items, approved.items);
  const result: Corrections = {
    lines: source.items.length, corrected: 0, name: 0, qty: 0, price: 0, sum: 0,
    added: approved.items.length - pairs.length,
    removed: source.items.length - pairs.length,
    supplierFixed: approved.supplier_guess?.name !== approved.supplier
      && normalizeIikoName(source.supplier || '') !== normalizeIikoName(approved.supplier || ''),
    dateFixed: (normalizeInvoiceDate(source.date) || '') !== (normalizeInvoiceDate(approved.date) || '')
  };
  for (const [read, final] of pairs) {
    const conversion = final.package_conversion;
    const expected = convertMetricAmount(read.qty, read.price, metricUnitFactor(read.unit, final.unit));
    const changed = {
      name: normalizeIikoName(read.name) !== normalizeIikoName(final.name),
      qty: Math.abs((conversion ? read.qty : expected.qty) - (conversion?.sourceQty ?? final.qty)) > 0.001,
      price: !conversion && Math.abs(expected.price - final.price) > 0.005,
      sum: Math.abs(lineSum({ sum: 0, ...read }) - lineSum(final)) > 0.01
    };
    for (const field of ['name', 'qty', 'price', 'sum'] as const) if (changed[field]) result[field]++;
    if (Object.values(changed).some(Boolean)) result.corrected++;
  }
  return result;
}

function failureSummary(events: FailureEvent[]): QualityReport['failures'] {
  return FAILURE_KINDS.flatMap(kind => {
    const own = events.filter(event => event.kind === kind);
    if (!own.length) return [];
    const reasons = new Map<string, number>();
    for (const { detail } of own) if (detail) reasons.set(detail, (reasons.get(detail) || 0) + 1);
    return [{
      kind,
      events: own.length,
      invoices: new Set(own.flatMap(event => event.invoiceId === null ? [] : [event.invoiceId])).size,
      reasons: [...reasons].map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count).slice(0, 2)
    }];
  });
}

export function buildQualityReport(days: number, rows: QualityRow[], events: FailureEvent[], since: string): QualityReport {
  const report: QualityReport = {
    days, recognized: rows.length, sent: 0, rejected: 0, clean: 0,
    lines: 0, corrected: 0, name: 0, qty: 0, price: 0, sum: 0, added: 0, removed: 0, supplierFixed: 0, dateFixed: 0,
    suppliers: [], models: [], failures: failureSummary(events), since
  };
  const suppliers = new Map<string, QualityReport['suppliers'][number]>();
  const models = new Map<string, QualityReport['models'][number]>();

  for (const row of rows) {
    if (row.status === 'rejected') report.rejected++;
    if (!row.sent) continue;
    let source: RecognitionSource;
    let approved: InvoiceData;
    try {
      source = JSON.parse(row.source) as RecognitionSource;
      approved = JSON.parse(row.approved) as InvoiceData;
      if (!Array.isArray(source.items) || !Array.isArray(approved.items)) continue;
    } catch {
      continue;
    }

    const found = compareRecognition(source, approved);
    const clean = !found.corrected && !found.added && !found.removed && !found.supplierFixed && !found.dateFixed;
    report.sent++;
    if (clean) report.clean++;
    for (const field of ['lines', 'corrected', 'name', 'qty', 'price', 'sum', 'added', 'removed'] as const) {
      report[field] += found[field];
    }
    if (found.supplierFixed) report.supplierFixed++;
    if (found.dateFixed) report.dateFixed++;

    const name = approved.supplier || 'Не указан';
    const supplier = suppliers.get(name) ?? { supplier: name, invoices: 0, corrected: 0, lines: 0 };
    suppliers.set(name, { supplier: name, invoices: supplier.invoices + 1,
      corrected: supplier.corrected + found.corrected, lines: supplier.lines + found.lines });
    if (row.model) {
      const model = models.get(row.model) ?? { model: row.model, sent: 0, clean: 0 };
      models.set(row.model, { model: row.model, sent: model.sent + 1, clean: model.clean + (clean ? 1 : 0) });
    }
  }

  report.suppliers = [...suppliers.values()].filter(s => s.corrected)
    .sort((a, b) => b.corrected - a.corrected).slice(0, 3);
  report.models = [...models.values()].sort((a, b) => b.sent - a.sent || a.model.localeCompare(b.model));
  return report;
}
