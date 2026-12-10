import { InvoicesRepository } from '../db/invoices.repo.js';
import { InvoiceData, InvoiceItem, WarehouseType } from '../types/index.js';
import { partitionItemsByWarehouse } from '../workflow/warehouse-classifier.js';
import { lineSum } from '../workflow/invoice-rules.js';
import {
  CatalogProduct,
  MatchStatus,
  ProductCatalogMatcher,
  ProductSuggestion,
  metricUnitFactor
} from './matcher.js';
import { IikoClient } from './client.js';
import { IikoDraft, IikoDraftLine, IikoDraftResult, IikoTransport } from './transport.js';
import { isLocalStandInId } from './stand-in-ids.js';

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
  rejected?: boolean;
  requiresReview?: boolean;
  reviewToken?: string;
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
export { isLocalStandInId } from './stand-in-ids.js';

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

  /** Products verified against the iiko catalog, including its in-memory cache. */
  async getProducts(): Promise<CatalogProduct[]> {
    try {
      return await this.transport.getProducts();
    } catch (err) {
      console.warn('[iiko] Каталог товаров недоступен:', referenceError(err));
      return [];
    }
  }

  async getSuppliers(): Promise<Array<{ name: string }>> {
    try {
      return (await this.transport.getSuppliers?.()) ?? [];
    } catch (err) {
      console.warn('[iiko] Справочник поставщиков недоступен:', referenceError(err));
      return [];
    }
  }

  analyzeNomenclature(items: InvoiceItem[], products: CatalogProduct[]): NomenclatureAnalysisResult {
    const matcher = new ProductCatalogMatcher(products, this.repo);
    const unmatchedNames: string[] = [];
    const analyzed = items.map((it, index) => {
      const a = matcher.analyzeItem(it.name, it.unit, it.iiko_product_name, false, it.iiko_product_id);
      if (a.status !== 'matched' || !a.match) unmatchedNames.push(it.name);
      return {
        index,
        name: it.name,
        status: a.status,
        matchedName: a.match?.product.name,
        matchedId: a.match?.product.id,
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
      return {
        success: false, alreadySynced: true,
        documentNumber: domain.invoice.iiko_document_id || undefined,
        message: 'Накладная уже была создана в iiko!'
      };
    }
    if (domain.invoice.status === 'rejected') {
      return { success: false, rejected: true, message: 'Накладная отклонена. Отправка в iiko недоступна.' };
    }
    if (domain.invoice.status === 'needs_review') {
      return {
        success: false, requiresReview: true, documentNumber: domain.invoice.iiko_document_id || undefined,
        reviewToken: domain.invoice.iiko_attempt_token || undefined,
        message: 'Предыдущая отправка требует проверки в iikoWeb.'
      };
    }
    if (domain.data.items.length === 0) {
      return { success: false, message: 'В накладной нет позиций. Добавьте хотя бы одну строку перед отправкой в iiko.' };
    }

    // Only the real iiko catalog: the local stand-in has fake ids and would poison product_mappings.
    let products: CatalogProduct[];
    try {
      products = await this.transport.getProducts();
    } catch (err: unknown) {
      return {
        success: false,
        message: `Номенклатура iiko недоступна (${IikoClient.userMessage(err)}). Накладная не отправлена, повторите позже.`
      };
    }
    const planned = this.plan(domain.data, products);
    if ('blocked' in planned) return planned.blocked;
    const { drafts, unitWarnings, isSplit } = planned;
    const warnings = unitWarnings.length ? unitWarnings : undefined;
    const attemptToken = this.repo.reserveForIiko(invoiceId, domain.invoice.raw_json);
    if (!attemptToken) {
      return { success: false, message: 'Статус накладной изменился. Откройте актуальную карточку.' };
    }

    if (!isSplit) {
      const res = await this.createDraft(drafts[0].draft);
      if (!res.success) {
        return this.firstDraftFailed(invoiceId, attemptToken, res, warnings);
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
    const kitchen = await this.createDraft(kitchenDraft);
    if (!kitchen.success) {
      return this.firstDraftFailed(invoiceId, attemptToken, {
        ...kitchen, message: `Ошибка отправки накладной «Кухня» в iiko: ${kitchen.message || 'Неизвестная ошибка'}`
      }, warnings);
    }

    // Keep the kitchen reference even if the process stops during the household request.
    const unconfirmed = `🍽 Кухня: ${kitchen.documentNumber || '—'} (Хоз склад: результат не подтверждён)`;
    this.repo.updateInvoiceStatus(invoiceId, 'synced', unconfirmed);
    const household = await this.createDraft(householdDraft);
    if (!household.success) {
      if (!household.requiresReview) {
        this.repo.updateInvoiceStatus(invoiceId, 'synced', formatSplitDocumentLabel(kitchen.documentNumber, null));
      } else if (household.documentNumber) {
        this.repo.updateInvoiceStatus(invoiceId, 'synced', `${unconfirmed}, проверьте №${household.documentNumber}`);
      }
      const summary = household.requiresReview
        ? 'результат отправки «Хоз склад» требует проверки'
        : 'отправка «Хоз склад» завершилась ошибкой';
      return {
        success: false,
        partial: true,
        requiresReview: household.requiresReview,
        documentNumber: kitchen.documentNumber,
        documentNumbers: { kitchen: kitchen.documentNumber, household: household.documentNumber },
        isSplit: true,
        unitWarnings: warnings,
        message: `Накладная «Кухня» успешно создана в iiko (#${kitchen.documentNumber || '—'}), ${summary}: ${household.message || 'Ошибка отправки'}`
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

  private async createDraft(draft: IikoDraft): Promise<IikoDraftResult> {
    try {
      return await this.transport.createDraft(draft);
    } catch (err) {
      console.warn('[iiko] Не удалось получить результат отправки:', err);
      return { success: false, requiresReview: true, message: 'Нет подтверждения от iiko. Проверьте документы в iikoWeb.' };
    }
  }

  private firstDraftFailed(invoiceId: number, attemptToken: string, draft: IikoDraftResult, unitWarnings?: string[]): SyncInvoiceResult {
    this.repo.updateInvoiceStatus(invoiceId, draft.requiresReview ? 'needs_review' : 'pending', draft.documentNumber);
    return {
      success: false,
      requiresReview: draft.requiresReview,
      reviewToken: draft.requiresReview ? attemptToken : undefined,
      documentNumber: draft.documentNumber,
      unitWarnings,
      message: draft.message || 'Ошибка отправки в iiko'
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
        const analysis = matcher.analyzeItem(item.name, item.unit, item.iiko_product_name, false, item.iiko_product_id);
        const match = analysis.match;
        if (analysis.status !== 'matched' || !match) {
          unmatched.push(item.name);
          continue;
        }
        if (match.unitMismatch && match.unitWarning) unitWarnings.push(match.unitWarning);
        const factor = metricUnitFactor(item.unit, match.product.unit);
        if (factor !== 1) {
          line.qty = Number((item.qty * factor).toPrecision(15));
          line.price = Number((item.price / factor).toPrecision(15));
          unitWarnings.push(`«${item.name}» для iiko: ${item.qty} ${item.unit} → ${line.qty} ${match.product.unit}, сумма сохранена.`);
        }
        if (![line.qty, line.price, line.sum].every(Number.isFinite)) {
          return {
            blocked: { success: false, message: `Проверьте количество и цену позиции «${item.name}». Значения слишком велики для iiko.` }
          };
        }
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

function referenceError(err: unknown): string {
  if (!(err instanceof Error)) return 'неизвестная ошибка';
  const cause = err.cause as { code?: string; errors?: Array<{ code?: string }> } | undefined;
  const code = cause?.code ?? cause?.errors?.find(e => typeof e?.code === 'string')?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  const status = err.message.match(/\(([1-5]\d\d)\)/)?.[1];
  if (status) return `HTTP ${status}`;
  if (err.name === 'TimeoutError') return 'TIMEOUT';
  return IikoClient.userMessage(err) || err.name;
}

export type { IikoDraftResult };
