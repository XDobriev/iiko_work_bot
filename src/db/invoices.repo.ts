import crypto from 'node:crypto';
import { isLocalStandInId } from '../iiko/stand-in-ids.js';
import { normalizeIikoName } from '../iiko/matcher.js';
import { DatabaseSync } from 'node:sqlite';
import { getDatabase } from './database.js';
import {
  InvoiceData,
  InvoiceDataSchema,
  InvoiceItemSchema,
  InvoiceItem,
  InvoiceRecord,
  InvoiceItemRecord,
  InvoiceDomainRecord,
  ProductMappingRecord,
  InvoiceStatus,
  HistoricalComparison,
  PriceComparisonItem,
  WarehouseType,
  ModelUsageStat,
  OcrInvoiceFields,
  BlankItems,
  SupplierGuessSchema,
  OcrItemFields,
  PackageConversionSchema,
  PackageOptionsSchema
} from '../types/index.js';
import { classifyItemWarehouse, partitionItemsByWarehouse } from '../workflow/warehouse-classifier.js';
import { EditSessionStore } from './edit-sessions.store.js';
import { IikoReferenceStore } from './iiko-reference.store.js';
import { SendQueueStore } from './send-queue.store.js';
import { TelegramInputStore } from './telegram-inputs.store.js';
import { StaffAccessStore } from './staff-access.store.js';
import { invoiceVersion, isCurrentVersion } from '../workflow/invoice-version.js';
import type { ConfirmedSupplier } from '../workflow/autofill.js';
import { hasUncheckedSupplier, haveItemsChanged, invoiceTotal, lineSum, normalizeInvoiceData, roundMoney } from '../workflow/invoice-rules.js';
import { invoiceDateInMoscow, invoiceDateVariants, normalizeInvoiceDate } from '../workflow/invoice-date.js';
import type { FailureEvent, FailureKind, QualityRow } from '../workflow/quality-report.js';

export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'()[\],.:;!?-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SNAPSHOT_LIMIT = 10;

// Use the same evidence for OCR hints, corrections and supplier packaging.
const CONFIRMED_DELIVERY = `status = 'synced' AND trim(iiko_document_id) <> ''
  AND iiko_document_id NOT LIKE '%MOCK-%' AND iiko_document_id NOT LIKE '% (Хоз склад:%'`;

/** The reset of a product's packages is stored next to the line resets under this name. */
const productResetItem = (productId: string) => `product:${productId}`;

/** Error texts can quote request addresses, so keys and bot tokens are cut out before storing. */
function redact(detail: string): string {
  return detail.replace(/(key|token)=[^&\s]+/gi, '$1=***').replace(/bot\d+:[\w-]+/g, 'bot***')
    .replace(/\d{8,}:[\w-]{30,}/g, '***').replace(/AIza[\w-]+/g, '***').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function csvText(value: string): string {
  const escaped = value.replace(/"/g, '""');
  const prefix = /^(?:[\t\r\n]|\s*[=+@-])/.test(value) ? "'" : '';
  return `"${prefix}${escaped}"`;
}

/** Excel with Russian settings reads 12.5 as a date; only a comma makes it a number. */
function csvNumber(value: number): string {
  return String(value).replace('.', ',');
}

const EXPORT_STATUSES: Record<InvoiceStatus, string> = {
  pending: 'В работе', confirmed: 'В работе', needs_review: 'Проверить в iiko', synced: 'Создана в iiko', rejected: 'Отклонена'
};

export interface ProductMappingInput {
  rawName: string;
  iikoProductName: string;
  iikoProductId?: string;
}

export type SupplierItemKey = { supplier: string; item: string; sourceUnit: string };

export interface SupplierItemRule extends SupplierItemKey {
  productId: string;
  unitsPerPackage?: number;
  targetUnit?: 'кг' | 'г' | 'л' | 'мл' | 'шт' | 'порц';
}

export type SupplierRuleChange = { save: SupplierItemRule } | { forget: SupplierItemKey; packageOnly?: boolean; productId?: string; otherProduct?: boolean };
export type ConfirmedSupplierPhoto = { id: number; date: string; source: string; approved: string };

/** A draft the bot created in iiko for one warehouse of an invoice. */
export interface IikoDocumentRef {
  warehouse: WarehouseType;
  number: string;
  documentId: string;
}

type EditBlockReason = 'not_found' | 'synced' | 'rejected' | 'needs_review' | 'partially_synced';

/** An invoice somebody may still have to send, or to post in iiko. */
export interface ReminderInvoice {
  id: number;
  chatId: number;
  date: string | null;
  supplier: string | null;
  total: number;
  status: InvoiceStatus;
  document: string | null;
}

/** Older invoices stay in /work and /sent, but the bot stops reminding about them. */
const REMINDER_DAYS = 14;

export type CommitEditOutcome =
  | { ok: true; data: InvoiceData }
  | { ok: false; reason: EditBlockReason | 'invalid_household' | 'no_snapshot' | 'write_failed' | 'stale' };

type EditFailure = Extract<CommitEditOutcome, { ok: false }>;
type HouseholdEditOutcome = { ok: true; data: InvoiceData; version: string } | EditFailure;

class WriteFailed extends Error {}

function recoverWriteFailed(err: unknown): EditFailure | undefined {
  return err instanceof WriteFailed ? { ok: false, reason: 'write_failed' } : undefined;
}

function readRawInvoice(rawJson?: string | null): { date?: unknown; notes?: unknown; supplier_invoice_number?: unknown; ocr_uncertain_fields?: unknown; supplier_guess?: unknown; blank_items?: unknown; items?: unknown } | undefined {
  if (!rawJson) return undefined;
  try {
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface SaveInvoiceMeta {
  userId?: number;
  chatId?: number;
  messageId?: number;
  cardMessageId?: number;
  photoFileId?: string;
  localPhotoPath?: string;
  restaurantId?: string;
  modelUsed?: string;
  recognitionSource?: RecognitionSource;
}

export interface RecognitionSource extends Partial<Pick<InvoiceData, 'date' | 'supplier_invoice_number' | 'warehouse' | 'total_written' | 'ocr_uncertain_fields'>> {
  supplier: InvoiceData['supplier'];
  items: Array<Pick<InvoiceItem, 'name' | 'unit' | 'qty' | 'price'> & Partial<Pick<InvoiceItem, 'sum' | 'warehouse' | 'ocr_uncertain_fields'>>>;
}

export interface RecognitionCorrection {
  field: 'supplier' | 'item';
  recognized: string;
  approved: string;
  supplier?: string;
}

export interface DailyStats {
  date: string;
  totalInvoices: number;
  totalSpend: number;
  kitchenSpend: number;
  householdSpend: number;
  /** Drafts created in iiko, invoices still to be sent, and sends with an unknown result. */
  sentCount: number;
  openCount: number;
  reviewCount: number;
  supplierCount: number;
  suppliers: Array<{ supplier: string; count: number; total: number }>;
}

export class InvoicesRepository {
  private db: DatabaseSync;
  /** Независимые агрегаты в той же базе: у них свои interface, repository в них не вмешивается. */
  readonly editSessions: EditSessionStore;
  readonly telegramInputs: TelegramInputStore;
  readonly staff: StaffAccessStore;
  readonly queuedSends: SendQueueStore;
  readonly iikoReferences: IikoReferenceStore;

  constructor(customDb?: DatabaseSync) {
    this.db = customDb || getDatabase();
    this.editSessions = new EditSessionStore(this.db);
    this.telegramInputs = new TelegramInputStore(this.db);
    this.staff = new StaffAccessStore(this.db);
    this.queuedSends = new SendQueueStore(this.db);
    this.iikoReferences = new IikoReferenceStore(this.db);
  }

  /**
   * Saves invoice and all its items in a single atomic transaction.
   */
  saveInvoice(
    data: InvoiceData,
    meta?: SaveInvoiceMeta
  ): { invoiceId: number; totalCalculated: number } {
    const totalCalculated = invoiceTotal(data);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insertInvoice = this.db.prepare(`
        INSERT INTO invoices (
          restaurant_id, date, supplier, warehouse, total_calculated, total_written,
          status, telegram_user_id, telegram_chat_id, telegram_message_id, card_message_id, photo_file_id, local_photo_path,
          raw_json, model_used, recognition_source
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const modelUsed = meta?.modelUsed || data.model_used || null;

      const result = insertInvoice.run(
        meta?.restaurantId || 'beyni',
        data.date || invoiceDateInMoscow(),
        data.supplier || 'Не указан',
        data.warehouse || 'kitchen',
        totalCalculated,
        data.total_written ?? null,
        meta?.userId ?? null,
        meta?.chatId ?? null,
        meta?.messageId ?? null,
        meta?.cardMessageId ?? null,
        meta?.photoFileId ?? null,
        meta?.localPhotoPath ?? null,
        JSON.stringify(data),
        modelUsed,
        meta?.recognitionSource ? JSON.stringify(meta.recognitionSource) : null
      );

      const invoiceId = Number(result.lastInsertRowid);

      this.insertItems(invoiceId, data);

      this.db.exec('COMMIT');
      return { invoiceId, totalCalculated };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore if already aborted
      }
      throw err;
    }
  }

  /**
   * Returns a complete domain record with typed InvoiceData, DB header, and items.
   */
  getInvoice(id: number): InvoiceDomainRecord | null {
    const invStmt = this.db.prepare('SELECT * FROM invoices WHERE id = ?');
    const invoice = invStmt.get(id) as unknown as (InvoiceRecord & { local_photo_path?: string; raw_json?: string }) | undefined;
    if (!invoice) return null;

    const itemsStmt = this.db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id ASC');
    const items = itemsStmt.all(id) as unknown as InvoiceItemRecord[];
    const raw = readRawInvoice(invoice.raw_json);
    const rawItems = Array.isArray(raw?.items) ? raw.items : [];
    const headerFields = OcrInvoiceFields.parse(raw?.ocr_uncertain_fields);
    const supplierGuess = SupplierGuessSchema.parse(raw?.supplier_guess);
    const blankItems = BlankItems.parse(raw?.blank_items);

    const data: InvoiceData = {
      // The column stores today's date when the invoice has none (sorting, reports). The card must not pass it off as read.
      date: raw?.date === '' ? '' : invoice.date || '',
      supplier: invoice.supplier || 'Не указан',
      warehouse: invoice.warehouse || 'kitchen',
      items: items.map((it, index) => ({
        name: it.name,
        qty: it.qty,
        price: it.price,
        sum: it.sum,
        unit: it.unit || undefined,
        warehouse: (it.warehouse as WarehouseType) || classifyItemWarehouse(it.name, undefined, invoice.warehouse || 'kitchen'),
        iiko_product_name: it.iiko_product_name || undefined,
        iiko_product_id: it.iiko_product_id || undefined,
        ...(rawItems[index]?.all_glove_sizes === true ? { all_glove_sizes: true } : {}),
        ...(rawItems[index]?.supplier_price ? {
          supplier_price: InvoiceItemSchema.shape.supplier_price.parse(rawItems[index].supplier_price)
        } : {}),
        ...(rawItems[index]?.iiko_mapping_scope === 'invoice' || rawItems[index]?.iiko_mapping_scope === 'supplier' ? {
          iiko_mapping_scope: rawItems[index].iiko_mapping_scope
        } : {}),
        ...(rawItems[index]?.package_conversion ? {
          package_conversion: PackageConversionSchema.parse(rawItems[index].package_conversion)
        } : {}),
        ...(rawItems[index]?.package_suggestion ? {
          package_suggestion: PackageConversionSchema.parse(rawItems[index].package_suggestion)
        } : {}),
        ...(rawItems[index]?.package_options ? {
          package_options: PackageOptionsSchema.parse(rawItems[index].package_options)
        } : {}),
        ...(rawItems[index]?.ocr_uncertain_fields ? {
          ocr_uncertain_fields: OcrItemFields.parse(rawItems[index].ocr_uncertain_fields)
        } : {})
      })),
      total_written: invoice.total_written ?? null,
      model_used: invoice.model_used || undefined,
      ...(headerFields ? { ocr_uncertain_fields: headerFields } : {}),
      ...(supplierGuess ? { supplier_guess: supplierGuess } : {}),
      ...(blankItems ? { blank_items: blankItems } : {})
    };
    if (typeof raw?.notes === 'string' && raw.notes) data.notes = raw.notes;
    if (typeof raw?.supplier_invoice_number === 'string' && raw.supplier_invoice_number.trim()) {
      data.supplier_invoice_number = raw.supplier_invoice_number.trim();
    }

    return {
      invoice,
      items,
      data
    };
  }

  /** Current version of the invoice (see invoiceVersion), or null when it does not exist. */
  getInvoiceVersion(id: number): string | null {
    const row = this.db.prepare('SELECT raw_json FROM invoices WHERE id = ?').get(id) as { raw_json: string | null } | undefined;
    return row ? invoiceVersion(row.raw_json) : null;
  }

  getInvoiceData(id: number): InvoiceData | null {
    const domain = this.getInvoice(id);
    return domain ? domain.data : null;
  }

  getInvoiceById(id: number): { invoice: InvoiceRecord; items: InvoiceItemRecord[] } | null {
    const domain = this.getInvoice(id);
    if (!domain) return null;
    return { invoice: domain.invoice, items: domain.items };
  }

  updateInvoiceData(id: number, data: InvoiceData): boolean {
    return this.inTransaction(() => {
      const current = this.db.prepare('SELECT iiko_kitchen_document FROM invoices WHERE id = ?')
        .get(id) as Pick<InvoiceRecord, 'iiko_kitchen_document'> | undefined;
      return Boolean(current && !current.iiko_kitchen_document && this.writeInvoiceData(id, data));
    });
  }

  /** Replaces only the unsent part after the kitchen draft has been recorded. */
  replaceUnsentHousehold(id: number, version: string, items: InvoiceItem[], mappings: ProductMappingInput[]): HouseholdEditOutcome {
    return this.inTransaction<HouseholdEditOutcome>(() => {
      const current = this.getInvoice(id);
      if (!current) return { ok: false, reason: 'not_found' };
      if (current.invoice.status === 'needs_review') return { ok: false, reason: 'needs_review' };
      if (current.invoice.status !== 'confirmed' || !current.invoice.iiko_kitchen_document) {
        return { ok: false, reason: 'partially_synced' };
      }
      if (!isCurrentVersion(current.invoice.raw_json, version)) return { ok: false, reason: 'stale' };

      const { kitchen, household, indices } = partitionItemsByWarehouse(current.data.items, current.data.warehouse);
      if (!kitchen.length || !household.length || !items.length || items.some(item => item.warehouse === 'kitchen')) {
        return { ok: false, reason: 'invalid_household' };
      }
      const edited = normalizeInvoiceData({
        ...current.data,
        warehouse: 'household',
        items: items.map(item => ({ ...item, warehouse: 'household' }))
      }, { ...current.data, items: household }).items;
      let data = current.data;
      let updatedVersion = version;
      if (haveItemsChanged(household, edited) || edited.some((item, index) => lineSum(item) !== lineSum(household[index]))) {
        const kitchenIndices = new Set(indices.kitchen);
        const remaining = edited.values();
        const kept = current.data.items.flatMap((item, index) => {
          if (kitchenIndices.has(index)) return [item];
          const replacement = remaining.next();
          return replacement.done ? [] : [replacement.value];
        });
        const next = { ...current.data, items: [...kept, ...remaining] };
        if (!Number.isFinite(invoiceTotal(next))) return { ok: false, reason: 'invalid_household' };
        if (!this.writeInvoiceData(id, next)) throw new WriteFailed();
        data = next;
        updatedVersion = invoiceVersion(JSON.stringify(next));
      }
      const unsentNames = new Set(edited.map(item => normalizeName(item.name)));
      for (const mapping of mappings) {
        if (!unsentNames.has(normalizeName(mapping.rawName))) continue;
        this.saveProductMapping(mapping.rawName, mapping.iikoProductName, mapping.iikoProductId);
      }
      return { ok: true, data, version: updatedVersion };
    }, recoverWriteFailed);
  }

  /**
   * Commits an edit atomically: re-checks that the invoice exists and is not synced,
   * stores `previous` as an undo snapshot, writes `next` and remembers `mappings` — all in one transaction.
   */
  commitEdit(
    id: number,
    previous: InvoiceData,
    next: InvoiceData,
    options: {
      mappings?: ProductMappingInput[];
      supplierRule?: SupplierRuleChange;
      unchanged?: boolean;
      /** raw_json read before the edit started; the edit is refused if the invoice changed since. */
      expectedRawJson?: string | null;
    } = {}
  ): CommitEditOutcome {
    return this.inTransaction<CommitEditOutcome>(() => {
      const blocked = this.editBlockReason(id);
      if (blocked) return { ok: false, reason: blocked };
      if (options.expectedRawJson !== undefined) {
        const row = this.db.prepare('SELECT raw_json FROM invoices WHERE id = ?').get(id) as { raw_json: string | null } | undefined;
        if ((row?.raw_json ?? null) !== (options.expectedRawJson ?? null)) return { ok: false, reason: 'stale' };
      }
      if (!options.unchanged) {
        this.insertSnapshot(id, previous);
        if (!this.writeInvoiceData(id, next)) throw new WriteFailed();
      }
      for (const m of options.mappings || []) {
        this.saveProductMapping(m.rawName, m.iikoProductName, m.iikoProductId);
      }
      if (options.supplierRule) this.changeSupplierRule(options.supplierRule);
      return { ok: true, data: next };
    }, recoverWriteFailed);
  }

  /**
   * Atomically replaces an invoice with fresh OCR results (checking expectedRawJson, storing undo snapshot,
   * updating recognition_source/model_used and removing from send queue).
   */
  commitReprocess(
    id: number,
    previous: InvoiceData,
    next: InvoiceData,
    options: { expectedRawJson: string | null; recognitionSource: RecognitionSource }
  ): CommitEditOutcome {
    return this.inTransaction<CommitEditOutcome>(() => {
      const blocked = this.editBlockReason(id);
      if (blocked) return { ok: false, reason: blocked };
      const row = this.db.prepare('SELECT status, raw_json FROM invoices WHERE id = ?').get(id) as
        { status: InvoiceStatus; raw_json: string | null } | undefined;
      if (!row || row.status !== 'pending') return { ok: false, reason: 'stale' };
      if ((row.raw_json ?? null) !== (options.expectedRawJson ?? null)) return { ok: false, reason: 'stale' };
      this.insertSnapshot(id, previous);
      if (!this.writeInvoiceData(id, next)) throw new WriteFailed();
      this.db.prepare('UPDATE invoices SET recognition_source = ?, model_used = ? WHERE id = ?')
        .run(JSON.stringify(options.recognitionSource), next.model_used || null, id);
      this.queuedSends.remove(id);
      return { ok: true, data: next };
    }, recoverWriteFailed);
  }

  /**
   * Atomically merges two pending invoices in one transaction: writes merged data to target,
   * clears target undo snapshots (so Undo cannot drop merged items while source stays rejected),
   * marks source rejected with status guard, and clears send queues for both.
   */
  mergePendingInvoices(
    targetId: number,
    sourceId: number,
    merged: InvoiceData,
    expected: { targetRawJson: string | null; sourceRawJson: string | null }
  ): CommitEditOutcome {
    return this.inTransaction<CommitEditOutcome>(() => {
      const targetRow = this.db.prepare('SELECT status, iiko_kitchen_document, raw_json FROM invoices WHERE id = ?').get(targetId) as
        { status: InvoiceStatus; iiko_kitchen_document: string | null; raw_json: string | null } | undefined;
      const sourceRow = this.db.prepare('SELECT status, iiko_kitchen_document, raw_json FROM invoices WHERE id = ?').get(sourceId) as
        { status: InvoiceStatus; iiko_kitchen_document: string | null; raw_json: string | null } | undefined;
      if (!targetRow || !sourceRow) return { ok: false, reason: 'not_found' };
      if (targetRow.status !== 'pending' || targetRow.iiko_kitchen_document
        || sourceRow.status !== 'pending' || sourceRow.iiko_kitchen_document) {
        return { ok: false, reason: 'stale' };
      }
      if ((targetRow.raw_json ?? null) !== (expected.targetRawJson ?? null)
        || (sourceRow.raw_json ?? null) !== (expected.sourceRawJson ?? null)) {
        return { ok: false, reason: 'stale' };
      }
      const rejected = this.db.prepare(
        "UPDATE invoices SET status = 'rejected', merged_into = ? WHERE id = ? AND status = 'pending' AND iiko_kitchen_document IS NULL"
      ).run(targetId, sourceId);
      if (rejected.changes !== 1) return { ok: false, reason: 'stale' };
      // Sheets merged into the source earlier now belong to the target as well.
      this.db.prepare('UPDATE invoices SET merged_into = ? WHERE merged_into = ?').run(targetId, sourceId);
      if (!this.writeInvoiceData(targetId, merged)) throw new WriteFailed();
      this.db.prepare('DELETE FROM invoice_snapshots WHERE invoice_id = ?').run(targetId);
      this.queuedSends.remove(targetId);
      this.queuedSends.remove(sourceId);
      return { ok: true, data: merged };
    }, recoverWriteFailed);
  }

  /** Invoices merged into this one, in the order they were received. */
  getMergedSheets(id: number): number[] {
    return (this.db.prepare('SELECT id FROM invoices WHERE merged_into = ? ORDER BY id').all(id) as Array<{ id: number }>)
      .map(row => row.id);
  }

  /**
   * Restores the most recent snapshot atomically (pop + write in one transaction).
   * `prepare` normalizes the restored data before it is written.
   */
  undoLastEdit(id: number, prepare: (data: InvoiceData) => InvoiceData = d => d): CommitEditOutcome {
    return this.inTransaction<CommitEditOutcome>(() => {
      const blocked = this.editBlockReason(id);
      if (blocked) return { ok: false, reason: blocked };
      const restored = this.popSnapshotRow(id);
      if (!restored) return { ok: false, reason: 'no_snapshot' };
      const data = prepare(restored);
      if (!this.writeInvoiceData(id, data)) throw new WriteFailed();
      return { ok: true, data };
    }, recoverWriteFailed);
  }

  pushSnapshot(invoiceId: number, data: InvoiceData): void {
    this.insertSnapshot(invoiceId, data);
  }

  popSnapshot(invoiceId: number): InvoiceData | null {
    return this.popSnapshotRow(invoiceId);
  }

  private editBlockReason(id: number): EditBlockReason | null {
    const row = this.db.prepare('SELECT status, iiko_kitchen_document FROM invoices WHERE id = ?')
      .get(id) as Pick<InvoiceRecord, 'status' | 'iiko_kitchen_document'> | undefined;
    if (!row) return 'not_found';
    if (row.status === 'synced' || row.status === 'rejected' || row.status === 'needs_review') return row.status;
    if (row.iiko_kitchen_document) return 'partially_synced';
    return null;
  }

  private insertSnapshot(invoiceId: number, data: InvoiceData): void {
    this.db.prepare('INSERT INTO invoice_snapshots (invoice_id, snapshot_data) VALUES (?, ?)').run(
      invoiceId,
      JSON.stringify(data)
    );
    this.db.prepare(`
      DELETE FROM invoice_snapshots
      WHERE invoice_id = ? AND id NOT IN (
        SELECT id FROM invoice_snapshots WHERE invoice_id = ? ORDER BY id DESC LIMIT ?
      )
    `).run(invoiceId, invoiceId, SNAPSHOT_LIMIT);
  }

  private popSnapshotRow(invoiceId: number): InvoiceData | null {
    const row = this.db.prepare(`
      SELECT id, snapshot_data FROM invoice_snapshots
      WHERE invoice_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(invoiceId) as { id: number; snapshot_data: string } | undefined;

    if (!row) return null;

    this.db.prepare('DELETE FROM invoice_snapshots WHERE id = ?').run(row.id);

    try {
      return JSON.parse(row.snapshot_data) as InvoiceData;
    } catch {
      return null;
    }
  }

  /** Writes header + replaces items. Must run inside a transaction. Returns false if the invoice is missing. */
  private writeInvoiceData(id: number, data: InvoiceData): boolean {
    const totalCalculated = invoiceTotal(data);

    const res = this.db.prepare(`
      UPDATE invoices
      SET supplier = ?, date = ?, warehouse = ?, total_calculated = ?, total_written = ?, raw_json = ?,
          model_used = COALESCE(?, model_used)
      WHERE id = ?
    `).run(
      data.supplier || 'Не указан',
      data.date || invoiceDateInMoscow(),
      data.warehouse || 'kitchen',
      totalCalculated,
      data.total_written ?? null,
      JSON.stringify(data),
      data.model_used ?? null,
      id
    );

    if (res.changes === 0) return false;

    this.db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(id);
    this.insertItems(id, data);
    return true;
  }

  private insertItems(invoiceId: number, data: InvoiceData): void {
    const insertItem = this.db.prepare(`
      INSERT INTO invoice_items (
        invoice_id, name, normalized_name, qty, price, sum, unit, warehouse, iiko_product_name, iiko_product_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of data.items) {
      insertItem.run(
        invoiceId,
        item.name,
        normalizeName(item.name),
        item.qty,
        item.price,
        lineSum(item),
        item.unit || null,
        item.warehouse || classifyItemWarehouse(item.name, undefined, data.warehouse || 'kitchen'),
        item.iiko_product_name || null,
        item.iiko_product_id || null
      );
    }
  }

  /**
   * Runs `fn` inside BEGIN IMMEDIATE / COMMIT. On throw it rolls back;
   * `recover` may turn the error into a return value instead of rethrowing.
   */
  private inTransaction<T>(fn: () => T, recover?: (err: unknown) => T | undefined): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore if already aborted
      }
      const recovered = recover?.(err);
      if (recovered !== undefined) return recovered;
      throw err;
    }
  }

  hasSnapshot(invoiceId: number): boolean {
    const row = this.db.prepare('SELECT 1 FROM invoice_snapshots WHERE invoice_id = ? LIMIT 1').get(invoiceId);
    return Boolean(row);
  }

  updateInvoiceStatus(id: number, status: InvoiceStatus, iikoDocumentId?: string): boolean {
    const stmt = this.db.prepare(`
      UPDATE invoices
      SET status = ?, iiko_document_id = COALESCE(?, iiko_document_id),
          iiko_attempt_token = CASE WHEN ? = 'needs_review' THEN iiko_attempt_token ELSE NULL END
      WHERE id = ?
    `);
    const res = stmt.run(status, iikoDocumentId ?? null, status, id);
    return res.changes > 0;
  }

  /** Reopens a rejected invoice. A sheet merged into another one stays closed: its lines are already there. */
  restoreRejected(id: number): boolean {
    return this.db.prepare(
      "UPDATE invoices SET status = 'pending' WHERE id = ? AND status = 'rejected' AND merged_into IS NULL"
    ).run(id).changes === 1;
  }

  /** Check other cards and acquire the write reservation under the same SQLite lock. */
  reserveUniqueInvoice({ invoice, data }: InvoiceDomainRecord): { token?: string | null; duplicateId?: number } {
    return this.inTransaction<{ token?: string | null; duplicateId?: number }>(() => {
      const duplicateId = this.findDuplicateDelivery(invoice.id, data, invoice.restaurant_id);
      if (duplicateId) return { duplicateId };
      return { token: this.reserveForIiko(invoice.id, invoice.raw_json) };
    });
  }

  /** Another card that already reached iiko with the same supplier, date and supplier number. */
  findDuplicateDelivery(invoiceId: number, data: InvoiceData, restaurantId?: string): number | undefined {
    const number = data.supplier_invoice_number?.trim();
    const date = normalizeInvoiceDate(data.date);
    const supplier = normalizeIikoName(data.supplier);
    if (!number || !date || !supplier || supplier === 'не указан') return undefined;
    const dates = invoiceDateVariants(date);
    const others = this.db.prepare(`
      SELECT id, supplier, raw_json FROM invoices
      WHERE restaurant_id = ? AND id <> ? AND date IN (${dates.map(() => '?').join(',')})
        AND (status IN ('synced', 'needs_review') OR iiko_kitchen_document IS NOT NULL)
        AND COALESCE(iiko_document_id, '') NOT LIKE '%MOCK-%'
    `).all(restaurantId ?? 'beyni', invoiceId, ...dates) as Pick<InvoiceRecord, 'id' | 'supplier' | 'raw_json'>[];
    return others.find(other => {
      if (normalizeIikoName(other.supplier || '') !== supplier) return false;
      const previous = readRawInvoice(other.raw_json)?.supplier_invoice_number;
      return typeof previous === 'string' && previous.trim() === number;
    })?.id;
  }

  /** Stores the edited data of a sent invoice after iiko accepted it. */
  replaceSyncedData(id: number, expectedRawJson: string | null | undefined, data: InvoiceData, mappings: ProductMappingInput[] = []): boolean {
    return this.inTransaction(() => {
      const row = this.db.prepare('SELECT status, raw_json FROM invoices WHERE id = ?')
        .get(id) as { status: InvoiceStatus; raw_json: string | null } | undefined;
      if (row?.status !== 'synced' || (row.raw_json ?? null) !== (expectedRawJson ?? null)) return false;
      if (!this.writeInvoiceData(id, data)) return false;
      for (const m of mappings) this.saveProductMapping(m.rawName, m.iikoProductName, m.iikoProductId);
      return true;
    });
  }

  saveIikoDocument(invoiceId: number, ref: IikoDocumentRef): void {
    this.db.prepare('INSERT OR REPLACE INTO iiko_documents (invoice_id, warehouse, document_id, number) VALUES (?, ?, ?, ?)')
      .run(invoiceId, ref.warehouse, ref.documentId, ref.number);
  }

  getIikoDocuments(invoiceId: number): IikoDocumentRef[] {
    const rows = this.db.prepare(`
      SELECT warehouse, number, document_id AS documentId FROM iiko_documents WHERE invoice_id = ? ORDER BY warehouse
    `).all(invoiceId);
    return rows.map(row => ({ ...(row as unknown as IikoDocumentRef) }));
  }

  /** Whether another invoice already owns this iiko document. Older sends have only its number. */
  isIikoDocumentTaken(invoiceId: number, documentId: string, number: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM iiko_documents WHERE invoice_id <> ? AND document_id = ?
      UNION ALL
      SELECT 1 FROM invoices WHERE id <> ? AND status <> 'rejected'
        AND (iiko_document_id = ? OR iiko_kitchen_document = ? OR iiko_document_id LIKE '%Хоз: ' || ?)
      LIMIT 1
    `).get(invoiceId, documentId, invoiceId, number, number, number));
  }

  /** Recent invoices whose send iiko never confirmed. */
  getUnconfirmedSends(): number[] {
    const rows = this.db.prepare(`
      SELECT id FROM invoices WHERE status = 'needs_review' AND iiko_attempt_token IS NOT NULL
        AND created_at >= datetime('now', 'localtime', '-${REMINDER_DAYS} days')
      ORDER BY id DESC
    `).all() as Array<{ id: number }>;
    return rows.map(row => row.id);
  }

  forgetIikoDocuments(invoiceId: number): void {
    this.db.prepare('DELETE FROM iiko_documents WHERE invoice_id = ?').run(invoiceId);
  }

  markDocumentsSettled(invoiceId: number): void {
    this.db.prepare('UPDATE iiko_documents SET settled = 1 WHERE invoice_id = ?').run(invoiceId);
  }

  /** Recent invoices of chats that had no reminder on the given day. Queued sends report their result themselves. */
  getReminderInvoices(now: Date, day: string): ReminderInvoice[] {
    const rows = this.db.prepare(`
      SELECT i.id, i.telegram_chat_id AS chatId, i.date, i.supplier, i.total_calculated AS total, i.status,
        i.iiko_document_id AS document
      FROM invoices i
      WHERE i.telegram_chat_id IS NOT NULL
        AND i.created_at >= datetime(?, 'localtime', '-${REMINDER_DAYS} days')
        AND (
          (i.status IN ('pending', 'confirmed', 'needs_review')
            AND NOT EXISTS (SELECT 1 FROM iiko_send_queue q WHERE q.invoice_id = i.id))
          OR (i.status = 'synced' AND i.iiko_document_id NOT LIKE '%MOCK-%'
            AND NOT EXISTS (SELECT 1 FROM iiko_documents d WHERE d.invoice_id = i.id AND d.settled = 1))
        )
        AND NOT EXISTS (SELECT 1 FROM evening_reminders r WHERE r.chat_id = i.telegram_chat_id AND r.day = ?)
      ORDER BY (i.status = 'needs_review') DESC, i.id DESC
    `).all(now.toISOString(), day);
    return rows.map(row => ({ ...(row as unknown as ReminderInvoice) }));
  }

  markReminded(chatId: number, day: string): void {
    this.db.prepare('INSERT OR REPLACE INTO evening_reminders (chat_id, day) VALUES (?, ?)').run(chatId, day);
  }

  getSentInvoices(chatId: number, limit: number, offset: number) {
    const rows = this.db.prepare(`
      SELECT id, date, supplier, total_calculated, iiko_document_id FROM invoices
      WHERE telegram_chat_id = ? AND status = 'synced'
      ORDER BY id DESC
      LIMIT ? OFFSET ?
    `).all(chatId, limit, offset);
    return rows.map(row => ({ ...(row as unknown as Pick<InvoiceRecord, 'id' | 'date' | 'supplier' | 'total_calculated' | 'iiko_document_id'>) }));
  }

  /** Reserves the invoice before an external write, including across a process restart. */
  reserveForIiko(id: number, expectedRawJson?: string | null): string | null {
    const token = crypto.randomBytes(8).toString('hex');
    const result = this.db.prepare(`
      UPDATE invoices SET status = 'needs_review', iiko_attempt_token = ?
      WHERE id = ? AND status IN ('pending', 'confirmed') AND raw_json IS ?
    `).run(token, id, expectedRawJson ?? null);
    return result.changes > 0 ? token : null;
  }

  recordIikoKitchenDraft(id: number, token: string, document: string): boolean {
    const result = this.db.prepare(`
      UPDATE invoices SET iiko_kitchen_document = ?, iiko_document_id = NULL
      WHERE id = ? AND status = 'needs_review' AND iiko_attempt_token = ? AND iiko_kitchen_document IS NULL
    `).run(document, id, token);
    return result.changes > 0;
  }

  allowIikoRetry(id: number, token: string): boolean {
    const result = this.db.prepare(`
      UPDATE invoices SET status = CASE WHEN iiko_kitchen_document IS NULL THEN 'pending' ELSE 'confirmed' END,
        iiko_document_id = NULL, iiko_attempt_token = NULL
      WHERE id = ? AND status = 'needs_review' AND iiko_attempt_token = ?
    `).run(id, token);
    return result.changes > 0;
  }

  confirmIikoDraftFound(id: number, token: string, documentNumber: string, completion?: {
    kitchenOnly?: boolean;
    documentLabel?: string;
  }): boolean {
    const kitchen = completion?.kitchenOnly ? documentNumber : null;
    const result = this.db.prepare(`
      UPDATE invoices SET status = ?, iiko_document_id = ?, iiko_attempt_token = NULL,
        iiko_kitchen_document = COALESCE(?, iiko_kitchen_document)
      WHERE id = ? AND status = 'needs_review' AND iiko_attempt_token = ?
        AND (iiko_document_id IS NULL OR iiko_document_id = ?)
    `).run(kitchen ? 'confirmed' : 'synced', kitchen ? null : completion?.documentLabel ?? documentNumber,
      kitchen, id, token, documentNumber);
    return result.changes > 0;
  }

  updateInvoiceModel(invoiceId: number, modelUsed: string): boolean {
    const res = this.db.prepare('UPDATE invoices SET model_used = ? WHERE id = ?').run(modelUsed, invoiceId);
    return res.changes > 0;
  }

  getModelStats(): ModelUsageStat[] {
    const stmt = this.db.prepare(`
      SELECT
        model_used as model,
        COUNT(*) as count,
        MAX(created_at) as lastUsed
      FROM invoices
      WHERE model_used IS NOT NULL AND TRIM(model_used) != ''
      GROUP BY model_used
      ORDER BY count DESC
    `);
    return stmt.all() as unknown as ModelUsageStat[];
  }

  updateInvoiceTelegramMessage(id: number, chatId: number, cardMessageId: number): boolean {
    const stmt = this.db.prepare(`
      UPDATE invoices
      SET telegram_chat_id = ?, card_message_id = ?
      WHERE id = ?
    `);
    const res = stmt.run(chatId, cardMessageId, id);
    return res.changes > 0;
  }

  /** The invoice whose card is message `messageId` in chat `chatId`, if any. */
  findInvoiceIdByCardMessage(chatId: number, messageId: number): number | null {
    const row = this.db.prepare(
      'SELECT id FROM invoices WHERE telegram_chat_id = ? AND card_message_id = ? ORDER BY id DESC LIMIT 1'
    ).get(chatId, messageId) as { id: number } | undefined;
    return row ? row.id : null;
  }

  findInvoiceByTelegramInput(chatId: number, messageId: number): Pick<InvoiceRecord, 'id' | 'card_message_id'> | null {
    const row = this.db.prepare(`
      SELECT id, card_message_id FROM invoices
      WHERE telegram_chat_id = ? AND telegram_message_id = ? ORDER BY id DESC LIMIT 1
    `).get(chatId, messageId) as Pick<InvoiceRecord, 'id' | 'card_message_id'> | undefined;
    return row || null;
  }






  getLatestInvoice(status?: InvoiceStatus): InvoiceDomainRecord | null {
    let row: { id: number } | undefined;
    if (status) {
      row = this.db.prepare('SELECT id FROM invoices WHERE status = ? ORDER BY id DESC LIMIT 1').get(status) as { id: number } | undefined;
    } else {
      row = this.db.prepare('SELECT id FROM invoices ORDER BY id DESC LIMIT 1').get() as { id: number } | undefined;
    }
    if (!row) return null;
    return this.getInvoice(row.id);
  }

  getRecentInvoicesWithData(limit = 10): Array<{
    id: number;
    date: string;
    supplier: string;
    total: number;
    status: InvoiceStatus;
    warehouse: WarehouseType;
    itemsCount: number;
    unmatchedCount: number;
    hasPhoto: boolean;
    createdAt: string;
    document?: string;
    iikoKitchenDocument?: string;
    mergedInto?: number;
    /** Number the supplier put on the paper. */
    supplierNumber?: string;
    /** Names of all lines, for the search. */
    itemNames: string;
  }> {
    const rows = this.db.prepare(`
      SELECT
        i.id,
        i.date,
        i.supplier,
        i.total_calculated as total,
        i.status,
        i.warehouse,
        i.iiko_document_id as document,
        i.iiko_kitchen_document as kitchenDocument,
        i.merged_into as mergedInto,
        (i.photo_file_id IS NOT NULL OR i.local_photo_path IS NOT NULL) as hasPhoto,
        i.created_at as createdAt,
        (SELECT COUNT(*) FROM invoice_items ii WHERE ii.invoice_id = i.id) as itemsCount,
        (SELECT COUNT(*) FROM invoice_items ii
          WHERE ii.invoice_id = i.id
            AND (ii.iiko_product_id IS NULL OR ii.iiko_product_id = '' OR ii.iiko_product_id LIKE 'known-%' OR ii.iiko_product_id LIKE 'map-%')
        ) as unmatchedCount,
        i.raw_json as rawJson
      FROM invoices i
      ORDER BY i.id DESC
      LIMIT ?
    `).all(limit) as Array<{
      id: number;
      date: string;
      supplier: string;
      total: number;
      status: InvoiceStatus;
      warehouse: WarehouseType;
      document: string | null;
      kitchenDocument: string | null;
      mergedInto: number | null;
      hasPhoto: number;
      createdAt: string;
      itemsCount: number;
      unmatchedCount: number;
      rawJson: string;
    }>;
    return rows.map(({ document, kitchenDocument, mergedInto, hasPhoto, rawJson, ...row }) => {
      const raw = readRawInvoice(rawJson);
      const items = Array.isArray(raw?.items) ? raw.items as InvoiceItem[] : [];
      return {
        ...row,
        unmatchedCount: row.unmatchedCount && row.status !== 'synced' && row.status !== 'rejected'
          ? Math.max(0, row.unmatchedCount - this.countLearnedMatches(items)) : row.unmatchedCount,
        ...(raw?.supplier_invoice_number ? { supplierNumber: String(raw.supplier_invoice_number) } : {}),
        itemNames: items.map(item => item.name).join(' · '),
        ...(mergedInto ? { mergedInto } : {}),
        hasPhoto: Boolean(hasPhoto),
        ...(row.status === 'synced' && document ? { document } : {}),
        ...(row.status !== 'synced' && kitchenDocument ? { iikoKitchenDocument: kitchenDocument } : {})
      };
    });
  }

  /**
   * Lines saved without a product that a mapping learned later already resolves: the editor and
   * the sync match them by themselves. A doubtful name still has to be chosen by the user.
   */
  private countLearnedMatches(items: InvoiceItem[]): number {
    return items.filter(item => {
      if (item.iiko_product_id && !isLocalStandInId(item.iiko_product_id)) return false;
      if (item.iiko_product_name || item.ocr_uncertain_fields?.includes('name')) return false;
      return Boolean(this.findProductMapping(item.name)?.iikoProductId);
    }).length;
  }

  updateLocalPhotoPath(id: number, photoPath: string): boolean {
    const stmt = this.db.prepare('UPDATE invoices SET local_photo_path = ? WHERE id = ?');
    const res = stmt.run(photoPath, id);
    return res.changes > 0;
  }

  /**
   * Deletes an invoice and all its items and snapshots atomically.
   */
  deleteInvoice(id: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(id);
      this.db.prepare('DELETE FROM invoice_snapshots WHERE invoice_id = ?').run(id);
      const res = this.db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      return res.changes > 0;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore if already aborted
      }
      throw err;
    }
  }

  /**
   * Enhanced duplicate detection: checks if an invoice with same supplier and date exists,
   * comparing item composition and totals to distinguish separate deliveries from actual duplicates.
   * If excludeInvoiceId is provided (e.g. during edit/toggle of an existing invoice), that invoice is excluded.
   * `sentOnly` looks only at invoices that reached iiko or wait in the send queue; demo drafts do not count.
   */
  checkDuplicate(
    data: InvoiceData,
    restaurantId = 'beyni',
    excludeInvoiceId?: number,
    sentOnly = false
  ): { isDuplicate: boolean; duplicateInvoiceId?: number; duplicateDate?: string } {
    if (!data.supplier || data.supplier === 'Не указан') {
      return { isDuplicate: false };
    }

    const currentNormSupplier = normalizeName(data.supplier);
    const currentTotal = invoiceTotal(data);
    const currentNormNames = new Set(data.items.map(it => normalizeName(it.name)));
    const rawDate = data.date?.trim() || invoiceDateInMoscow();
    const currentDate = normalizeInvoiceDate(rawDate);
    const nearbyDates = currentDate
      ? [-1, 0, 1].flatMap(offset => {
        const time = Date.parse(`${currentDate}T00:00:00Z`) + offset * 86_400_000;
        return invoiceDateVariants(new Date(time).toISOString().slice(0, 10));
      })
      : [rawDate];

    const stmt = this.db.prepare(`
      SELECT id, supplier, date, total_calculated, total_written
      FROM invoices
      WHERE restaurant_id = ? AND status != 'rejected'
        AND (? IS NULL OR id != ?)
        AND date IN (${nearbyDates.map(() => '?').join(', ')})
        ${sentOnly ? `AND (status IN ('synced', 'needs_review') OR iiko_kitchen_document IS NOT NULL
          OR id IN (SELECT invoice_id FROM iiko_send_queue))
        AND COALESCE(iiko_document_id, '') NOT LIKE '%MOCK-%'` : ''}
      ORDER BY id DESC
    `);

    const allCandidates = stmt.all(restaurantId, excludeInvoiceId ?? null, excludeInvoiceId ?? null, ...nearbyDates) as Array<{
      id: number;
      supplier: string;
      date: string;
      total_calculated: number;
      total_written: number | null;
    }>;

    // Filter by normalized supplier in JavaScript (handles Unicode/Cyrillic casing and punctuation)
    const candidates = allCandidates.filter(c => normalizeName(c.supplier) === currentNormSupplier);

    const itemsStmt = this.db.prepare(`
      SELECT normalized_name, qty, price, sum
      FROM invoice_items
      WHERE invoice_id = ?
    `);

    for (const cand of candidates) {
      const isSameDate = currentDate ? normalizeInvoiceDate(cand.date) === currentDate : cand.date === rawDate;
      const totalDiff = Math.abs(cand.total_calculated - currentTotal);
      const isTotalIdentical = totalDiff < 2;
      const isWrittenIdentical = cand.total_written != null && data.total_written != null && Math.abs(cand.total_written - data.total_written) < 2;

      const candItems = itemsStmt.all(cand.id) as Array<{
        normalized_name: string;
        qty: number;
        price: number;
        sum: number;
      }>;

      let matchedItemsCount = 0;
      for (const ci of candItems) {
        if (currentNormNames.has(ci.normalized_name)) {
          matchedItemsCount++;
        }
      }

      const totalItems = Math.max(candItems.length, data.items.length);
      const itemOverlapRatio = totalItems > 0 ? matchedItemsCount / totalItems : 1;

      // Distinct deliveries: if both have items but zero items overlap, they are not duplicates
      if (candItems.length > 0 && data.items.length > 0 && matchedItemsCount === 0) {
        continue;
      }

      // 1. Same date and identical total with non-zero item overlap (or both have no items)
      if (isSameDate && (isTotalIdentical || isWrittenIdentical) && (itemOverlapRatio >= 0.3 || totalItems === 0)) {
        return {
          isDuplicate: true,
          duplicateInvoiceId: cand.id,
          duplicateDate: cand.date
        };
      }

      // 2. Same date and high item overlap (>= 70%)
      if (isSameDate && itemOverlapRatio >= 0.7) {
        return {
          isDuplicate: true,
          duplicateInvoiceId: cand.id,
          duplicateDate: cand.date
        };
      }

      // 3. Both have 0 items on same date
      if (isSameDate && candItems.length === 0 && data.items.length === 0) {
        return {
          isDuplicate: true,
          duplicateInvoiceId: cand.id,
          duplicateDate: cand.date
        };
      }

      // 4. Same supplier, identical total AND high item overlap (>= 80%) across nearby dates
      if (!isSameDate && isTotalIdentical && itemOverlapRatio >= 0.8 && data.items.length > 0) {
        return {
          isDuplicate: true,
          duplicateInvoiceId: cand.id,
          duplicateDate: cand.date
        };
      }
    }

    return { isDuplicate: false };
  }

  /**
   * Compares each item with previous prices in history and detects unit/packaging anomalies.
   * If excludeInvoiceId is provided, that invoice is ignored so self-comparison during editing is avoided.
   */
  compareWithHistory(
    data: InvoiceData,
    restaurantId = 'beyni',
    excludeInvoiceId?: number
  ): HistoricalComparison {
    const dup = this.checkDuplicate(data, restaurantId, excludeInvoiceId);
    const priceComparisons: PriceComparisonItem[] = [];
    let totalPriceDelta = 0;
    let totalCalculated = 0;

    const findPriceStmt = this.db.prepare(`
      SELECT ii.price, ii.unit, i.date, i.supplier
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      WHERE ii.normalized_name = ? AND i.restaurant_id = ? AND i.supplier = ? AND i.status != 'rejected'
        AND (? IS NULL OR i.id != ?)
      ORDER BY (i.status = 'synced') DESC, i.id DESC LIMIT 1
    `);

    for (const item of data.items) {
      const sum = lineSum(item);
      totalCalculated += sum;
      const normName = normalizeName(item.name);

      const prev = findPriceStmt.get(
        normName,
        restaurantId,
        data.supplier,
        excludeInvoiceId ?? null,
        excludeInvoiceId ?? null
      ) as
        | { price: number; unit?: string; date: string; supplier: string }
        | undefined;

      if (prev && prev.price > 0) {
        const deltaRub = Math.round((item.price - prev.price) * 100) / 100;
        const deltaPercent = Math.round(((item.price - prev.price) / prev.price) * 1000) / 10;
        const totalDeltaForItem = deltaRub * item.qty;
        totalPriceDelta += totalDeltaForItem;

        let trend: 'up' | 'down' | 'same' = 'same';
        if (deltaRub > 0.01) trend = 'up';
        else if (deltaRub < -0.01) trend = 'down';

        let isAnomaly = false;
        let anomalyMessage: string | undefined;

        // Anti-shock anomaly check: if price changes by > 70% or < -50%
        if (deltaPercent >= 70 || deltaPercent <= -50) {
          isAnomaly = true;
          const prevUnitStr = prev.unit ? ` за ${prev.unit}` : '';
          const curUnitStr = item.unit ? ` за ${item.unit}` : '';
          anomalyMessage = `Аномальное изменение цены (${deltaPercent > 0 ? '+' : ''}${deltaPercent}%)! Возможно, изменилась фасовка или единица: в прошлой поставке было ${prev.price} ₽${prevUnitStr} (от ${prev.date}), сейчас ${item.price} ₽${curUnitStr}.`;
        } else if (prev.unit && item.unit && prev.unit.toLowerCase() !== item.unit.toLowerCase()) {
          isAnomaly = true;
          anomalyMessage = `Изменилась единица измерения: ранее было ${prev.unit}, сейчас указано ${item.unit}.`;
        }

        priceComparisons.push({
          name: item.name,
          currentPrice: item.price,
          currentQty: item.qty,
          currentSum: sum,
          currentUnit: item.unit,
          previousPrice: prev.price,
          previousDate: prev.date,
          previousUnit: prev.unit,
          deltaRub,
          deltaPercent,
          trend,
          isAnomaly,
          anomalyMessage
        });
      } else {
        priceComparisons.push({
          name: item.name,
          currentPrice: item.price,
          currentQty: item.qty,
          currentSum: sum,
          currentUnit: item.unit,
          previousPrice: null,
          previousDate: null,
          previousUnit: null,
          deltaRub: null,
          deltaPercent: null,
          trend: 'new'
        });
      }
    }

    let mathDiscrepancy = false;
    let discrepancyDiff = 0;
    if (data.total_written != null && data.total_written > 0) {
      discrepancyDiff = Math.round(Math.abs(data.total_written - totalCalculated) * 100) / 100;
      if (discrepancyDiff > 0) {
        mathDiscrepancy = true;
      }
    }

    return {
      isDuplicate: dup.isDuplicate,
      duplicateInvoiceId: dup.duplicateInvoiceId,
      duplicateDate: dup.duplicateDate,
      priceComparisons,
      totalPriceDelta: Math.round(totalPriceDelta * 100) / 100,
      mathDiscrepancy,
      discrepancyDiff
    };
  }

  // --- Product Mappings ---

  findProductMapping(rawName: string): { iikoProductName: string; iikoProductId?: string } | null {
    const norm = normalizeName(rawName);
    const stmt = this.db.prepare(`
      SELECT iiko_product_name, iiko_product_id
      FROM product_mappings
      WHERE raw_name = ? OR normalized_name = ?
      LIMIT 1
    `);
    const res = stmt.get(rawName.trim(), norm) as { iiko_product_name: string; iiko_product_id?: string | null } | undefined;
    if (!res) return null;
    return {
      iikoProductName: res.iiko_product_name,
      iikoProductId: res.iiko_product_id || undefined
    };
  }

  saveProductMapping(rawName: string, iikoProductName: string, iikoProductId?: string): void {
    // A stand-in id from the offline hint catalog is not a real iiko product: keep only the name.
    if (isLocalStandInId(iikoProductId)) iikoProductId = undefined;
    const norm = normalizeName(rawName);
    const stmt = this.db.prepare(`
      INSERT INTO product_mappings (raw_name, normalized_name, iiko_product_name, iiko_product_id, updated_at)
      VALUES (?, ?, ?, ?, datetime('now', 'localtime'))
      ON CONFLICT(raw_name) DO UPDATE SET
        normalized_name = excluded.normalized_name,
        iiko_product_name = excluded.iiko_product_name,
        -- no new id (a stand-in was dropped) for the same product keeps the real id already known
        iiko_product_id = COALESCE(
          excluded.iiko_product_id,
          CASE WHEN product_mappings.iiko_product_name = excluded.iiko_product_name THEN product_mappings.iiko_product_id END
        ),
        updated_at = datetime('now', 'localtime')
    `);
    stmt.run(rawName.trim(), norm, iikoProductName.trim(), iikoProductId || null);
  }

  deleteProductMapping(rawName: string): boolean {
    const stmt = this.db.prepare('DELETE FROM product_mappings WHERE raw_name = ? OR normalized_name = ?');
    const res = stmt.run(rawName.trim(), normalizeName(rawName));
    return res.changes > 0;
  }

  getAllProductMappings(): ProductMappingRecord[] {
    const stmt = this.db.prepare('SELECT * FROM product_mappings ORDER BY updated_at DESC');
    return stmt.all() as unknown as ProductMappingRecord[];
  }

  getAllSupplierRules(): SupplierItemRule[] {
    const rows = this.db.prepare(`
      SELECT supplier, item, source_unit AS sourceUnit, product_id AS productId,
             units_per_package AS unitsPerPackage, target_unit AS targetUnit
      FROM supplier_item_rules
      ORDER BY supplier ASC, item ASC
    `).all() as Array<{
      supplier: string;
      item: string;
      sourceUnit: string;
      productId: string;
      unitsPerPackage: number | null;
      targetUnit: SupplierItemRule['targetUnit'] | null;
    }>;
    return rows.map(r => ({
      supplier: r.supplier,
      item: r.item,
      sourceUnit: r.sourceUnit,
      productId: r.productId,
      ...(r.unitsPerPackage != null ? { unitsPerPackage: r.unitsPerPackage } : {}),
      ...(r.targetUnit ? { targetUnit: r.targetUnit } : {})
    }));
  }

  deleteSupplierRule(key: SupplierItemKey, packageOnly = false): boolean {
    return this.inTransaction(() => {
      const params = [normalizeName(key.supplier), normalizeName(key.item), normalizeName(key.sourceUnit)];
      const productId = this.findSupplierRule(key)?.productId;
      const res = packageOnly
        ? this.db.prepare('UPDATE supplier_item_rules SET units_per_package = NULL, target_unit = NULL WHERE supplier = ? AND item = ? AND source_unit = ?').run(...params)
        : this.db.prepare('DELETE FROM supplier_item_rules WHERE supplier = ? AND item = ? AND source_unit = ?').run(...params);
      if (res.changes > 0) this.forgetLearned(key, packageOnly, productId);
      return res.changes > 0;
    });
  }

  /** Earlier invoices stop teaching this line and, for packages, every line of the same product. */
  private forgetLearned(key: SupplierItemKey, packageOnly = false, productId?: string): void {
    const { id } = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM invoices').get() as { id: number };
    this.resetLearning(key, packageOnly ? 0 : id, id);
    if (productId) this.forgetPackages(key.supplier, productId);
  }

  /** Earlier invoices stop teaching the packages of the product, whatever the line is called. */
  private forgetPackages(supplier: string, productId: string): void {
    const { id } = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM invoices').get() as { id: number };
    this.resetLearning({ supplier, item: productResetItem(productId), sourceUnit: '' }, 0, id);
  }

  private resetLearning(key: SupplierItemKey, productThrough: number, packageThrough: number): void {
    this.db.prepare(`
      INSERT INTO supplier_learning_resets (supplier, item, source_unit, product_through, package_through)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(supplier, item, source_unit) DO UPDATE SET
        product_through = MAX(product_through, excluded.product_through),
        package_through = MAX(package_through, excluded.package_through)
    `).run(normalizeName(key.supplier), normalizeName(key.item), normalizeName(key.sourceUnit), productThrough, packageThrough);
  }

  /** Invoices up to this id no longer teach the packages of the product. */
  getPackageReset(supplier: string, productId: string): number {
    return this.getSupplierLearningReset({ supplier, item: productResetItem(productId), sourceUnit: '' })?.packageThrough ?? 0;
  }

  findSupplierRule(key: SupplierItemKey): SupplierItemRule | undefined {
    const stored = this.db.prepare(`
      SELECT product_id AS productId, units_per_package AS unitsPerPackage, target_unit AS targetUnit
      FROM supplier_item_rules WHERE supplier = ? AND item = ? AND source_unit = ?
    `).get(normalizeName(key.supplier), normalizeName(key.item), normalizeName(key.sourceUnit)) as
      { productId: string; unitsPerPackage: number | null; targetUnit: SupplierItemRule['targetUnit'] | null } | undefined;
    if (stored) return { ...key, productId: stored.productId, unitsPerPackage: stored.unitsPerPackage ?? undefined, targetUnit: stored.targetUnit ?? undefined };
    return undefined;
  }

  private changeSupplierRule(change: SupplierRuleChange): void {
    const key = 'save' in change ? change.save : change.forget;
    const params = [normalizeName(key.supplier), normalizeName(key.item), normalizeName(key.sourceUnit)];
    if ('forget' in change) {
      if (change.packageOnly && change.otherProduct && change.productId) {
        this.forgetPackages(key.supplier, change.productId);
        return;
      }
      const statement = change.packageOnly
        ? 'UPDATE supplier_item_rules SET units_per_package = NULL, target_unit = NULL WHERE supplier = ? AND item = ? AND source_unit = ?'
        : 'DELETE FROM supplier_item_rules WHERE supplier = ? AND item = ? AND source_unit = ?';
      this.db.prepare(statement).run(...params);
      this.forgetLearned(key, change.packageOnly, change.productId);
      return;
    }
    const { productId, unitsPerPackage, targetUnit } = change.save;
    this.db.prepare(`
      INSERT INTO supplier_item_rules (supplier, item, source_unit, product_id, units_per_package, target_unit)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(supplier, item, source_unit) DO UPDATE SET
        product_id = excluded.product_id,
        units_per_package = COALESCE(excluded.units_per_package, CASE WHEN supplier_item_rules.product_id = excluded.product_id THEN supplier_item_rules.units_per_package END),
        target_unit = COALESCE(excluded.target_unit, CASE WHEN supplier_item_rules.product_id = excluded.product_id THEN supplier_item_rules.target_unit END)
    `).run(...params, productId, unitsPerPackage ?? null, targetUnit ?? null);
  }

  getRecognitionSource(id: number): RecognitionSource | undefined {
    const row = this.db.prepare('SELECT recognition_source FROM invoices WHERE id = ?').get(id) as { recognition_source: string | null } | undefined;
    if (!row?.recognition_source) return undefined;
    try {
      const source = JSON.parse(row.recognition_source) as RecognitionSource;
      return Array.isArray(source?.items) ? source : undefined;
    } catch { return undefined; }
  }

  getSupplierLearningReset(key: SupplierItemKey): { productThrough: number; packageThrough: number } | undefined {
    return this.db.prepare(`
      SELECT product_through AS productThrough, package_through AS packageThrough
      FROM supplier_learning_resets WHERE supplier = ? AND item = ? AND source_unit = ?
    `).get(normalizeName(key.supplier), normalizeName(key.item), normalizeName(key.sourceUnit)) as
      { productThrough: number; packageThrough: number } | undefined;
  }

  getConfirmedSupplierPhotos(supplier: string, restaurantId = 'beyni') {
    return this.db.prepare(`
      SELECT id, date, recognition_source AS source, raw_json AS approved FROM invoices
      WHERE supplier = ? AND restaurant_id = ? AND ${CONFIRMED_DELIVERY}
        AND recognition_source IS NOT NULL AND raw_json IS NOT NULL
      ORDER BY id DESC
    `).iterate(supplier, restaurantId) as IterableIterator<ConfirmedSupplierPhoto>;
  }

  // --- Memory Context & Analytics ---

  /** Never throws: losing a statistics record must not break the operation it describes. */
  recordEvent(kind: FailureKind, invoiceId?: number, detail?: string): void {
    try {
      this.db.prepare('INSERT INTO bot_events (kind, invoice_id, detail) VALUES (?, ?, ?)')
        .run(kind, invoiceId ?? null, detail ? redact(detail) : null);
    } catch (err) {
      console.warn('[Stats] Не удалось записать событие:', err);
    }
  }

  getQualityData(days: number, restaurantId = 'beyni'): { rows: QualityRow[]; events: FailureEvent[]; since: string } {
    const period = `-${days} days`;
    const own = this.db.prepare(`
      SELECT id, status, model_used AS model, recognition_source AS source, raw_json AS approved,
        CASE WHEN ${CONFIRMED_DELIVERY} THEN 1 ELSE 0 END AS sent
      FROM invoices
      WHERE restaurant_id = ? AND recognition_source IS NOT NULL AND raw_json IS NOT NULL
        AND merged_into IS NULL AND created_at >= datetime('now', 'localtime', ?)
    `).all(restaurantId, period) as unknown as Array<QualityRow & { id: number }>;
    // Lines of merged sheets were recognized too, not added by hand.
    const rows = own.map(({ id, ...row }) => {
      const sheets = this.getMergedSheets(id).flatMap(sheet => this.getRecognitionSource(sheet)?.items ?? []);
      const source = sheets.length ? this.getRecognitionSource(id) : undefined;
      return source ? { ...row, source: JSON.stringify({ ...source, items: [...source.items, ...sheets] }) } : row;
    });
    const events = this.db.prepare(`
      SELECT kind, invoice_id AS invoiceId, detail FROM bot_events
      WHERE kind != 'log_started' AND created_at >= datetime('now', 'localtime', ?)
    `).all(period) as unknown as FailureEvent[];
    const started = this.db.prepare("SELECT strftime('%d.%m.%Y', MIN(created_at)) AS day FROM bot_events")
      .get() as { day: string | null };
    return { rows, events, since: started.day || '' };
  }

  getRecognitionCorrections(restaurantId = 'beyni'): RecognitionCorrection[] {
    const rows = this.db.prepare(`
      SELECT recognition_source, raw_json FROM invoices
      WHERE restaurant_id = ? AND ${CONFIRMED_DELIVERY} AND recognition_source IS NOT NULL AND raw_json IS NOT NULL
      ORDER BY id DESC LIMIT 50
    `).all(restaurantId) as Array<{ recognition_source: string; raw_json: string }>;
    const corrections = new Map<string, RecognitionCorrection | null>();
    const remember = (correction: RecognitionCorrection) => {
      const { field, supplier, recognized, approved } = correction;
      const before = normalizeName(recognized);
      const after = normalizeName(approved);
      if (!before || !after || before === 'не указан' || after === 'не указан' || before === after) return;
      const key = JSON.stringify([field, normalizeName(supplier || ''), before]);
      const previous = corrections.get(key);
      if (previous === null || (previous && normalizeName(previous.approved) !== after)) {
        corrections.set(key, null);
      } else if (!previous) {
        corrections.set(key, correction);
      }
    };

    for (const row of rows) {
      let source: RecognitionSource;
      let verified: InvoiceData;
      try {
        source = JSON.parse(row.recognition_source) as RecognitionSource;
        const parsed = InvoiceDataSchema.safeParse(JSON.parse(row.raw_json));
        if (!Array.isArray(source?.items) || !parsed.success) continue;
        verified = parsed.data;
      } catch {
        continue;
      }
      if (source.supplier && normalizeName(source.supplier) !== 'бейни' && verified.supplier && !hasUncheckedSupplier(verified)) {
        remember({ field: 'supplier', recognized: source.supplier, approved: verified.supplier });
      }

      // Only pair lines that are unique in both versions, independently of their order.
      const keyOf = (item: Pick<InvoiceItem, 'qty' | 'price'>) => `${item.qty}:${item.price}`;
      const byAmount = (items: RecognitionSource['items']) => {
        const result = new Map<string, RecognitionSource['items'][number] | null>();
        for (const item of items) {
          const key = keyOf(item);
          result.set(key, result.has(key) ? null : item);
        }
        return result;
      };
      const originals = byAmount(source.items);
      for (const [key, approved] of byAmount(verified.items.filter(item => !item.package_conversion))) {
        const original = originals.get(key);
        if (!original || !approved) continue;
        const label = (item: Pick<InvoiceItem, 'name' | 'unit'>) => [item.name, item.unit].filter(Boolean).join(' · ');
        remember({ field: 'item', recognized: label(original), approved: label(approved), supplier: verified.supplier });
      }
    }
    return [...corrections.values()].filter((value): value is RecognitionCorrection => value !== null).slice(0, 20);
  }

  /** Suppliers the user approved, with what each photo said. Guesses nobody checked are left out. */
  getConfirmedSuppliers(restaurantId = 'beyni'): ConfirmedSupplier[] {
    const rows = this.db.prepare(`
      SELECT recognition_source AS source, raw_json AS approved FROM invoices
      WHERE restaurant_id = ? AND ${CONFIRMED_DELIVERY} AND raw_json IS NOT NULL AND supplier != 'Не указан'
      ORDER BY id DESC LIMIT 300
    `).all(restaurantId) as Array<{ source: string | null; approved: string }>;
    return rows.flatMap(row => {
      try {
        const parsed = InvoiceDataSchema.safeParse(JSON.parse(row.approved));
        if (!parsed.success || hasUncheckedSupplier(parsed.data)) return [];
        const { supplier: approved, items } = parsed.data;
        const source = row.source ? JSON.parse(row.source) as RecognitionSource : undefined;
        const seen = typeof source?.supplier === 'string' ? normalizeName(source.supplier) : '';
        const misread = seen && !['бейни', 'не указан', normalizeName(approved)].includes(seen);
        const original = Array.isArray(source?.items) ? source.items : [];
        return [{
          ...(misread ? { recognized: source!.supplier } : {}), approved,
          items: [...items, ...original].flatMap(item => typeof item?.name === 'string' ? [item.name] : [])
        }];
      } catch { return []; }
    });
  }

  getKnownItems(limit: number = 100, restaurantId = 'beyni'): string[] {
    const stmt = this.db.prepare(`
      SELECT DISTINCT ii.name
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      WHERE i.restaurant_id = ?
      ORDER BY ii.id DESC LIMIT ?
    `);
    const rows = stmt.all(restaurantId, limit) as { name: string }[];
    return rows.map(r => r.name);
  }

  getKnownItemsWithUnits(limit: number = 80, restaurantId = 'beyni'): Array<{ name: string; unit?: string }> {
    const stmt = this.db.prepare(`
      SELECT ii.name, ii.unit, COUNT(*) as cnt
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      WHERE i.restaurant_id = ? AND ${CONFIRMED_DELIVERY} AND ii.name IS NOT NULL
      GROUP BY ii.name, ii.unit
      ORDER BY cnt DESC, MAX(ii.id) DESC LIMIT ?
    `);
    const rows = stmt.all(restaurantId, limit) as Array<{ name: string; unit?: string }>;
    return rows.map(r => ({ name: r.name, unit: r.unit || undefined }));
  }

  getKnownSuppliers(limit: number = 50, restaurantId = 'beyni'): string[] {
    const stmt = this.db.prepare(`
      SELECT DISTINCT supplier
      FROM invoices
      WHERE restaurant_id = ? AND ${CONFIRMED_DELIVERY} AND supplier != 'Не указан'
      ORDER BY id DESC LIMIT ?
    `);
    const rows = stmt.all(restaurantId, limit) as { supplier: string }[];
    return rows.map(r => r.supplier);
  }

  getRecentInvoices(limit: number = 10, restaurantId = 'beyni', chatId?: number): InvoiceRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM invoices
      WHERE restaurant_id = ? AND (? IS NULL OR telegram_chat_id = ?)
      ORDER BY id DESC LIMIT ?
    `);
    return stmt.all(restaurantId, chatId ?? null, chatId ?? null, limit) as unknown as InvoiceRecord[];
  }





  getInvoiceWorkList(chatId: number, limit: number, offset: number) {
    const rows = this.db.prepare(`
      SELECT id, supplier, status,
        EXISTS (SELECT 1 FROM iiko_send_queue s WHERE s.invoice_id = invoices.id) AS queued
      FROM invoices
      WHERE telegram_chat_id = ? AND status IN ('pending', 'confirmed', 'needs_review')
      ORDER BY (status = 'needs_review') DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(chatId, limit, offset) as Array<Pick<InvoiceRecord, 'id' | 'supplier' | 'status'> & { queued: number }>;
    const invoices = rows.map(row => ({ ...row, queued: Boolean(row.queued) }));
    const queued = this.db.prepare(`
      SELECT COUNT(*) AS count FROM telegram_invoice_queue q
      WHERE q.chat_id = ? AND q.failed = 0 AND NOT EXISTS (
        SELECT 1 FROM invoices i WHERE i.telegram_chat_id = q.chat_id AND i.telegram_message_id = q.message_id
      )
    `).get(chatId) as { count: number };
    return { invoices, queuedCount: queued.count };
  }

  getDailyStats(dateStr?: string, restaurantId = 'beyni'): DailyStats {
    const date = normalizeInvoiceDate(dateStr) || invoiceDateInMoscow();
    const midnight = `${date}T00:00:00+03:00`;
    const filter = `i.restaurant_id = ? AND i.status != 'rejected' AND (
      i.date IN (?, ?, ?, ?, ?) OR (
        i.created_at >= datetime(?, 'localtime') AND i.created_at < datetime(?, '+1 day', 'localtime')
      )
    )`;
    const params = [restaurantId, ...invoiceDateVariants(date), midnight, midnight];
    const lines = this.db.prepare(`
      SELECT i.warehouse AS invoice_warehouse, ii.warehouse AS item_warehouse, ii.name,
             COALESCE(ii.sum, i.total_calculated) AS total
      FROM invoices i LEFT JOIN invoice_items ii ON i.id = ii.invoice_id
      WHERE ${filter}
    `).all(...params) as Array<{
      invoice_warehouse: WarehouseType | null;
      item_warehouse: WarehouseType | null;
      name: string | null;
      total: number;
    }>;
    let kitchenSpend = 0;
    let householdSpend = 0;

    for (const line of lines) {
      const warehouse = line.item_warehouse || classifyItemWarehouse(line.name || '', undefined, line.invoice_warehouse || 'kitchen');
      if (warehouse === 'household') {
        householdSpend += line.total;
      } else {
        kitchenSpend += line.total;
      }
    }

    const suppliers = this.db.prepare(`
      SELECT supplier, COUNT(*) as count, SUM(total_calculated) as total
      FROM invoices i
      WHERE ${filter}
      GROUP BY supplier
      ORDER BY total DESC
    `).all(...params) as DailyStats['suppliers'];
    const statuses = new Map((this.db.prepare(`SELECT i.status, COUNT(*) AS count FROM invoices i WHERE ${filter} GROUP BY i.status`)
      .all(...params) as Array<{ status: string; count: number }>).map(row => [row.status, row.count]));
    const sentCount = statuses.get('synced') ?? 0;
    const reviewCount = statuses.get('needs_review') ?? 0;
    const totalInvoices = suppliers.reduce((count, supplier) => count + supplier.count, 0);
    return {
      date,
      totalInvoices,
      sentCount,
      openCount: totalInvoices - sentCount - reviewCount,
      reviewCount,
      totalSpend: roundMoney(kitchenSpend + householdSpend),
      kitchenSpend: roundMoney(kitchenSpend),
      householdSpend: roundMoney(householdSpend),
      supplierCount: suppliers.length,
      suppliers: suppliers.map(supplier => ({ ...supplier, total: roundMoney(supplier.total) }))
    };
  }

  exportCsv(limit = 100, restaurantId = 'beyni'): string {
    const stmt = this.db.prepare(`
      WITH recent AS (
        SELECT id, date, supplier, warehouse, status, iiko_document_id
        FROM invoices WHERE restaurant_id = ? AND status != 'rejected' ORDER BY id DESC LIMIT ?
      )
      SELECT 
        i.id as invoice_id,
        i.date,
        i.supplier,
        i.warehouse as invoice_warehouse,
        i.status,
        i.iiko_document_id,
        ii.name as item_name,
        ii.warehouse as item_warehouse,
        ii.qty,
        ii.unit,
        ii.price,
        ii.sum
      FROM recent i
      JOIN invoice_items ii ON i.id = ii.invoice_id
      ORDER BY i.id DESC, ii.id ASC
    `);

    const rows = stmt.all(restaurantId, limit) as any[];
    const headers = ['ID Накладной', 'Дата', 'Поставщик', 'Склад', 'Статус', '№ в iiko', 'Товар', 'Кол-во', 'Ед.', 'Цена', 'Сумма'];
    const csvLines = [headers.join(';')];

    for (const r of rows) {
      const warehouse = r.item_warehouse || classifyItemWarehouse(r.item_name, undefined, r.invoice_warehouse || 'kitchen');
      csvLines.push([
        r.invoice_id,
        csvText(r.date || ''),
        csvText(r.supplier || ''),
        warehouse === 'household' ? 'Хоз склад' : 'Кухня',
        EXPORT_STATUSES[r.status as InvoiceStatus],
        r.iiko_document_id ? csvText(r.iiko_document_id) : '',
        csvText(r.item_name || ''),
        csvNumber(r.qty),
        csvText(r.unit || ''),
        csvNumber(r.price),
        csvNumber(r.sum)
      ].join(';'));
    }

    return csvLines.join('\r\n');
  }








}
