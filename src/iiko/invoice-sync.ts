import { InvoicesRepository } from '../db/invoices.repo.js';
import { InvoiceData, InvoiceItem, WarehouseType } from '../types/index.js';
import { partitionItemsByWarehouse } from '../workflow/warehouse-classifier.js';
import { lineSum } from '../workflow/invoice-rules.js';
import {
  CatalogProduct,
  MatchStatus,
  ProductCatalogMatcher,
  ProductSuggestion
} from './matcher.js';
import { IikoDraft, IikoDraftLine, IikoDraftResult, IikoTransport } from './transport.js';

export interface NomenclatureItemAnalysis {
  index: number;
  name: string;
  status: MatchStatus;
  matchedName?: string;
  matchedId?: string;
  suggestions: ProductSuggestion[];
}

export interface NomenclatureAnalysisResult {
  items: NomenclatureItemAnalysis[];
  hasUnmatched: boolean;
  unmatchedNames: string[];
}

export interface SyncInvoiceResult {
  success: boolean;
  alreadySynced?: boolean;
  inProgress?: boolean;
  /** Human-readable document reference, as stored in invoices.iiko_document_id. */
  documentNumber?: string;
  documentNumbers?: { kitchen?: string; household?: string };
  isMock?: boolean;
  isSplit?: boolean;
  /** Kitchen draft was created but household failed; invoice is marked synced to avoid a duplicate kitchen draft. */
  partial?: boolean;
  unmatched?: string[];
  unitWarnings?: string[];
  message?: string;
}

/** The stored label for a split sync; kept in one place so display and storage agree. */
export function formatSplitDocumentLabel(kitchen?: string, household?: string | null): string {
  return household === null
    ? `🍽 Кухня: ${kitchen || '—'} (Хоз склад: ошибка)`
    : `🍽 Кухня: ${kitchen || '—'}, 🏠 Хоз: ${household || '—'}`;
}

interface SyncPlan {
  drafts: Array<{ warehouse: WarehouseType; draft: IikoDraft }>;
  unitWarnings: string[];
  isSplit: boolean;
}

/**
 * Invoice → iiko sync. Owns the whole path: idempotency (synced / in-flight),
 * catalog matching (once), warehouse split into one or two drafts, partial-success
 * bookkeeping, remembering confident mappings, and marking the invoice synced.
 * The only thing behind the seam is IikoTransport.
 */
/** Ids invented by localCatalog() for Mini App hints; they do not exist in iiko. */
export function isLocalStandInId(id: string): boolean {
  return id.startsWith('known-') || id.startsWith('map-');
}

export class IikoInvoiceSync {
  private inFlight = new Set<number>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private transport: IikoTransport,
    private repo: InvoicesRepository
  ) {}

  isInFlight(invoiceId: number): boolean {
    return this.inFlight.has(invoiceId);
  }

  clearCache(): void {
    this.transport.clearProductsCache?.();
  }

  /** iiko catalog; falls back to products derived from local mappings and history when iiko is unavailable. */
  async getProducts(): Promise<CatalogProduct[]> {
    try {
      const products = await this.transport.getProducts();
      if (products.length > 0) return products;
    } catch (err: any) {
      console.warn('[IikoInvoiceSync] Номенклатура iiko недоступна, используем локальный кэш:', err?.message || err);
    }
    return this.localCatalog();
  }

  async analyzeNomenclature(items: InvoiceItem[]): Promise<NomenclatureAnalysisResult> {
    const matcher = new ProductCatalogMatcher(await this.getProducts(), this.repo);
    const unmatchedNames: string[] = [];
    const analyzed = items.map((it, index) => {
      const a = matcher.analyzeItem(it.name, it.unit, it.iiko_product_name);
      if (a.status !== 'matched' || !a.match) unmatchedNames.push(it.name);
      return {
        index,
        name: it.name,
        status: a.status,
        matchedName: a.match?.product.name || it.iiko_product_name,
        matchedId: a.match?.product.id || it.iiko_product_id,
        suggestions: a.suggestions
      };
    });
    return { items: analyzed, hasUnmatched: unmatchedNames.length > 0, unmatchedNames };
  }

  async sync(invoiceId: number): Promise<SyncInvoiceResult> {
    if (this.inFlight.has(invoiceId)) {
      return {
        success: false,
        alreadySynced: false,
        inProgress: true,
        message: 'Накладная уже отправляется в iikoWeb. Пожалуйста, дождитесь завершения запроса.'
      };
    }

    this.inFlight.add(invoiceId);
    try {
      // iikoWeb cookie sessions do not tolerate parallel document creation: serialize all syncs.
      return await this.serialized(() => this.syncNow(invoiceId));
    } finally {
      this.inFlight.delete(invoiceId);
    }
  }

  // ---------------------------------------------------------------------------

  private async syncNow(invoiceId: number): Promise<SyncInvoiceResult> {
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return { success: false, message: 'Накладная не найдена в базе' };
    if (domain.invoice.status === 'synced') {
      return { success: false, alreadySynced: true, message: 'Накладная уже была создана в iiko!' };
    }

    // Only the real iiko catalog: the local stand-in has fake ids and would poison product_mappings.
    let products: CatalogProduct[];
    try {
      products = await this.transport.getProducts();
    } catch (err: any) {
      return {
        success: false,
        message: `Номенклатура iiko недоступна (${err?.message || err}). Накладная не отправлена, повторите позже.`
      };
    }
    const planned = this.plan(domain.data, products);
    if ('blocked' in planned) return planned.blocked;
    const { drafts, unitWarnings, isSplit } = planned;
    const warnings = unitWarnings.length ? unitWarnings : undefined;

    if (!isSplit) {
      const res = await this.transport.createDraft(drafts[0].draft);
      if (!res.success) {
        return { success: false, unitWarnings: warnings, message: res.message || 'Ошибка отправки в iiko' };
      }
      this.repo.updateInvoiceStatus(invoiceId, 'synced', res.documentNumber);
      return {
        success: true,
        documentNumber: res.documentNumber,
        isMock: res.isMock,
        isSplit: false,
        unitWarnings: warnings,
        message: joinMessages(res.message, unitWarnings)
      };
    }

    const [kitchenDraft, householdDraft] = drafts.map(d => d.draft);
    const kitchen = await this.transport.createDraft(kitchenDraft);
    if (!kitchen.success) {
      return {
        success: false,
        unitWarnings: warnings,
        message: `Ошибка отправки накладной «Кухня» в iiko: ${kitchen.message}`
      };
    }

    const household = await this.transport.createDraft(householdDraft);
    if (!household.success) {
      // Record the kitchen draft so a retry does not create it twice.
      this.repo.updateInvoiceStatus(invoiceId, 'synced', formatSplitDocumentLabel(kitchen.documentNumber, null));
      return {
        success: false,
        partial: true,
        documentNumber: kitchen.documentNumber,
        documentNumbers: { kitchen: kitchen.documentNumber },
        isSplit: true,
        unitWarnings: warnings,
        message: `Накладная «Кухня» успешно создана в iiko (#${kitchen.documentNumber || '—'}), но отправка «Хоз склад» завершилась ошибкой: ${household.message}. Статус зафиксирован, чтобы избежать дублирования кухни.`
      };
    }

    const label = formatSplitDocumentLabel(kitchen.documentNumber, household.documentNumber);
    this.repo.updateInvoiceStatus(invoiceId, 'synced', label);
    return {
      success: true,
      documentNumber: label,
      documentNumbers: { kitchen: kitchen.documentNumber, household: household.documentNumber },
      isMock: Boolean(kitchen.isMock || household.isMock),
      isSplit: true,
      unitWarnings: warnings,
      message: `Создано 2 накладных: Склад Кухня (${kitchen.documentNumber}) и Хоз склад (${household.documentNumber})`
    };
  }

  /**
   * Matches every line once and splits by warehouse. Blocks when any line is unmatched
   * (only when a catalog is available at all — without one, the transport decides).
   */
  private plan(data: InvoiceData, products: CatalogProduct[]): SyncPlan | { blocked: SyncInvoiceResult } {
    const matcher = products.length > 0 ? new ProductCatalogMatcher(products, this.repo) : null;
    const unmatched: string[] = [];
    const unitWarnings: string[] = [];
    const lines: IikoDraftLine[] = [];

    for (const item of data.items) {
      const line: IikoDraftLine = { name: item.name, qty: item.qty, price: item.price, sum: lineSum(item) };
      if (matcher) {
        const analysis = matcher.analyzeItem(item.name, item.unit, item.iiko_product_name);
        const match = analysis.match;
        if (analysis.status !== 'matched' || !match) {
          unmatched.push(item.name);
          continue;
        }
        if (match.unitMismatch && match.unitWarning) unitWarnings.push(match.unitWarning);
        if (match.source === 'mapping' || match.source === 'exact' || match.score >= 0.88) {
          matcher.saveMapping(item.name, match.product);
        }
        line.productId = match.product.id;
      } else if (item.iiko_product_id && !isLocalStandInId(item.iiko_product_id)) {
        line.productId = item.iiko_product_id;
      }
      lines.push(line);
    }

    if (unmatched.length > 0) {
      return {
        blocked: {
          success: false,
          unmatched,
          message: `Создание накладной заблокировано: в накладной обнаружены несопоставленные позиции (${unmatched.join(', ')}). Сопоставьте их с номенклатурой iiko в Mini App перед отправкой.`
        }
      };
    }

    const { kitchen, household, indices, isMixed } = partitionItemsByWarehouse(data.items, data.warehouse);
    const toDraft = (warehouse: WarehouseType, items: InvoiceItem[], at: number[], tag?: string): IikoDraft => ({
      data: {
        ...data,
        warehouse,
        items,
        ...(tag ? { total_written: null, notes: (data.notes ? data.notes + ' ' : '') + tag } : {})
      },
      lines: at.map(i => lines[i])
    });

    if (isMixed) {
      return {
        isSplit: true,
        unitWarnings,
        drafts: [
          { warehouse: 'kitchen', draft: toDraft('kitchen', kitchen, indices.kitchen, '[Склад Кухня]') },
          { warehouse: 'household', draft: toDraft('household', household, indices.household, '[Хоз склад]') }
        ]
      };
    }

    const target: WarehouseType = household.length > 0 ? 'household' : kitchen.length > 0 ? 'kitchen' : (data.warehouse || 'kitchen');
    const all = data.items.map((_, i) => i);
    return {
      isSplit: false,
      unitWarnings,
      drafts: [{ warehouse: target, draft: toDraft(target, data.items.map(it => ({ ...it, warehouse: target })), all) }]
    };
  }

  private localCatalog(): CatalogProduct[] {
    const fallback: CatalogProduct[] = [];
    const seen = new Set<string>();
    for (const m of this.repo.getAllProductMappings()) {
      const k = m.iiko_product_name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      fallback.push({ id: m.iiko_product_id || `map-${m.id}`, name: m.iiko_product_name, unit: 'кг' });
    }
    for (const name of this.repo.getKnownItems(200)) {
      const k = name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      fallback.push({ id: `known-${fallback.length + 1}`, name, unit: 'кг' });
    }
    return fallback;
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}

function joinMessages(message: string | undefined, unitWarnings: string[]): string | undefined {
  const parts = [message, ...unitWarnings].filter(Boolean) as string[];
  return parts.length ? parts.join('\n\n') : undefined;
}

export type { IikoDraftResult };
