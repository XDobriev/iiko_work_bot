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
import { IikoClient, IikoStaticMeta, IikoSupplier } from './client.js';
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

const PERSISTENT_FRESH_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const PERSISTENT_PARTIAL_TTL_MS = 5 * 60 * 1000; // 5 minutes when unitName enrichment failed
const FULL_UNITS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SYNC_STALE_RETRY_MS = 5 * 60 * 1000; // re-check iiko on unmatched line if cache is older than 5 min

export interface IikoReferenceSnapshot {
  products: CatalogProduct[];
  suppliers: Array<{ id?: string; name: string }>;
  updatedAt?: string;
  fromCache: boolean;
  refreshFailed?: boolean;
}

export interface IikoInvoiceSyncOptions {
  persistentCache?: boolean;
}

interface RefreshLockedOptions {
  forceRefresh: boolean;
  refreshProducts?: boolean;
  refreshSuppliers?: boolean;
  allowDifferentialUnits?: boolean;
}

function compactProduct(p: CatalogProduct): CatalogProduct {
  const out: CatalogProduct = { id: p.id, name: p.name };
  if (p.unit) out.unit = p.unit;
  if (p.type) out.type = p.type;
  return out;
}

function cacheAgeMs(updatedAt?: string): number {
  if (!updatedAt) return Infinity;
  const ts = Date.parse(updatedAt);
  return Number.isFinite(ts) ? Math.max(0, Date.now() - ts) : Infinity;
}

export class IikoInvoiceSync {
  private inFlight = new Set<number>();
  private chain: Promise<unknown> = Promise.resolve();
  private refRefreshPromise: Promise<IikoReferenceSnapshot> | null = null;
  private forceRefreshPromise: Promise<IikoReferenceSnapshot> | null = null;
  private readonly usesPersistentCache: boolean;

  constructor(
    private transport: IikoTransport,
    private repo: InvoicesRepository,
    options?: IikoInvoiceSyncOptions
  ) {
    this.usesPersistentCache = options?.persistentCache ?? (this.transport instanceof IikoClient);
  }

  isInFlight(invoiceId: number): boolean {
    return this.inFlight.has(invoiceId);
  }

  clearCache(): void {
    this.transport.clearProductsCache?.();
    if (this.usesPersistentCache) {
      this.repo.clearIikoReferenceCache();
    }
  }

  private readCachedList<T>(kind: string): { data: T[]; updatedAt: string } | null {
    const cached = this.repo.getIikoReferenceCache<unknown>(kind);
    if (!cached || !Array.isArray(cached.data)) return null;
    return { data: cached.data as T[], updatedAt: cached.updatedAt };
  }

  private hydrateClientFromCache(): void {
    if (!this.usesPersistentCache || !(this.transport instanceof IikoClient)) return;
    const cachedSuppliers = this.readCachedList<IikoSupplier>('suppliers');
    const cachedMeta = this.repo.getIikoReferenceCache<IikoStaticMeta>('static_meta');
    const suppliersCachedAtMs = cachedSuppliers?.updatedAt ? Date.parse(cachedSuppliers.updatedAt) : undefined;
    const staticMetaCachedAtMs = cachedMeta?.updatedAt ? Date.parse(cachedMeta.updatedAt) : undefined;
    const storages = cachedMeta && Array.isArray(cachedMeta.data?.storages) ? cachedMeta.data.storages : undefined;
    this.transport.hydrateReferences({
      suppliers: cachedSuppliers?.data,
      suppliersCachedAtMs: suppliersCachedAtMs && Number.isFinite(suppliersCachedAtMs) ? suppliersCachedAtMs : undefined,
      storages,
      conceptionId: cachedMeta?.data?.conceptionId,
      storeId: cachedMeta?.data?.storeId,
      staticMetaCachedAtMs: staticMetaCachedAtMs && Number.isFinite(staticMetaCachedAtMs) ? staticMetaCachedAtMs : undefined
    });
  }

  private persistClientStaticMeta(): void {
    if (!this.usesPersistentCache || !(this.transport instanceof IikoClient)) return;
    const meta = this.transport.getCachedStaticMeta();
    if (meta && meta.storages.length > 0 && meta.updatedAtMs) {
      const prevMeta = this.repo.getIikoReferenceCache<IikoStaticMeta>('static_meta');
      const prevTs = prevMeta?.updatedAt ? Date.parse(prevMeta.updatedAt) : 0;
      if (!Number.isFinite(prevTs) || meta.updatedAtMs > prevTs) {
        const { updatedAtMs, ...payload } = meta;
        this.repo.saveIikoReferenceCache('static_meta', payload, new Date(updatedAtMs).toISOString());
      }
    }
    const supSnap = this.transport.getCachedSuppliersSnapshot();
    if (supSnap && supSnap.suppliers.length > 0) {
      const prevSup = this.readCachedList<IikoSupplier>('suppliers');
      const prevTs = prevSup?.updatedAt ? Date.parse(prevSup.updatedAt) : 0;
      if (!Number.isFinite(prevTs) || supSnap.updatedAtMs > prevTs) {
        this.repo.saveIikoReferenceCache('suppliers', supSnap.suppliers, new Date(supSnap.updatedAtMs).toISOString());
      }
    }
  }

  /** Must be called inside `this.serialized(...)` so it never shares an iikoWeb cookie session with createDraft(). */
  private async refreshReferencesLocked(options: RefreshLockedOptions): Promise<IikoReferenceSnapshot> {
    const {
      forceRefresh,
      refreshProducts = true,
      refreshSuppliers = true,
      allowDifferentialUnits = true
    } = options;

    const prevProducts = this.usesPersistentCache
      ? this.readCachedList<CatalogProduct>('products')
      : null;
    const prevSuppliers = this.usesPersistentCache
      ? this.readCachedList<{ id?: string; name: string }>('suppliers')
      : null;
    const prevFullUnits = this.usesPersistentCache
      ? this.repo.getIikoReferenceCache<string>('products_units_full_at')
      : null;

    // Always collect known units as fallback so a failed product/ids call never wipes existing units.
    const knownUnits = new Map<string, string>();
    if (prevProducts?.data.length) {
      for (const p of prevProducts.data) {
        if (p.id && p.unit) knownUnits.set(p.id, p.unit);
      }
    }
    const fullUnitsExpired = !prevFullUnits || cacheAgeMs(prevFullUnits.updatedAt) >= FULL_UNITS_TTL_MS;
    const requestFullUnits = !allowDifferentialUnits || forceRefresh || fullUnitsExpired || knownUnits.size === 0;

    // 1. Products first, then 2. Suppliers — strictly sequential on one keep-alive connection.
    let products = prevProducts?.data ?? [];
    let productsUpdatedAt = prevProducts?.updatedAt;
    let refreshFailed = false;
    let productsUnreachable = false;
    const shouldFetchProducts = refreshProducts && (
      forceRefresh ||
      !this.usesPersistentCache ||
      !prevProducts?.data.length ||
      cacheAgeMs(prevProducts.updatedAt) >= PERSISTENT_FRESH_TTL_MS
    );
    if (shouldFetchProducts) {
      try {
        const fresh = (await this.transport.getProducts(
          this.usesPersistentCache
            ? { forceRefresh: requestFullUnits, knownUnits: knownUnits.size ? knownUnits : undefined }
            : (forceRefresh ? { forceRefresh: true } : undefined)
        )).map(compactProduct);
        if (fresh.length > 0 || !prevProducts?.data.length) {
          products = fresh;
        }
        if (this.usesPersistentCache && fresh.length > 0) {
          const incomplete = this.transport instanceof IikoClient && this.transport.wasLastProductsEnrichmentIncomplete();
          // If unit enrichment failed, backdate updatedAt so SWR retries in 5 minutes instead of 6 hours.
          const effectiveTs = incomplete
            ? new Date(Date.now() - (PERSISTENT_FRESH_TTL_MS - PERSISTENT_PARTIAL_TTL_MS)).toISOString()
            : new Date().toISOString();
          productsUpdatedAt = effectiveTs;
          this.repo.saveIikoReferenceCache('products', fresh, effectiveTs);
          if (requestFullUnits && !incomplete) {
            this.repo.saveIikoReferenceCache('products_units_full_at', 'ok', effectiveTs);
          }
          if (incomplete) refreshFailed = true;
        }
      } catch (err) {
        refreshFailed = true;
        productsUnreachable = true;
        console.warn('[iiko] Каталог товаров недоступен:', referenceError(err));
      }
    }

    let suppliers = prevSuppliers?.data ?? [];
    let suppliersUpdatedAt = prevSuppliers?.updatedAt;
    // Fail fast: if products just failed due to iiko being unreachable, skip suppliers in the same pass
    // so HTTP callers don't wait 2x connect timeout (~40-60s) and hit ingress timeouts.
    const shouldFetchSuppliers = !productsUnreachable && refreshSuppliers && Boolean(this.transport.getSuppliers) && (
      forceRefresh ||
      !this.usesPersistentCache ||
      !prevSuppliers?.data.length ||
      cacheAgeMs(prevSuppliers.updatedAt) >= PERSISTENT_FRESH_TTL_MS
    );
    if (shouldFetchSuppliers) {
      try {
        const freshRaw = (await this.transport.getSuppliers!(forceRefresh)) ?? [];
        const fresh = freshRaw.map(s => (s.id ? { id: s.id, name: s.name } : { name: s.name }));
        if (fresh.length > 0 || !prevSuppliers?.data.length) {
          suppliers = fresh;
        }
        if (this.usesPersistentCache && fresh.length > 0) {
          suppliersUpdatedAt = new Date().toISOString();
          this.repo.saveIikoReferenceCache('suppliers', fresh, suppliersUpdatedAt);
        }
      } catch (err) {
        refreshFailed = true;
        console.warn('[iiko] Справочник поставщиков недоступен:', referenceError(err));
      }
    }

    const updatedAt = [productsUpdatedAt, suppliersUpdatedAt].filter(Boolean).sort()[0];
    return { products, suppliers, updatedAt, fromCache: false, refreshFailed };
  }

  private refreshReferences(forceRefresh: boolean): Promise<IikoReferenceSnapshot> {
    if (forceRefresh) {
      if (this.forceRefreshPromise) return this.forceRefreshPromise;
      const run = this.serialized(() => this.refreshReferencesLocked({ forceRefresh: true })).finally(() => {
        if (this.forceRefreshPromise === run) this.forceRefreshPromise = null;
      });
      this.forceRefreshPromise = run;
      return run;
    }
    if (this.refRefreshPromise) return this.refRefreshPromise;
    const run = this.serialized(() => this.refreshReferencesLocked({ forceRefresh: false })).finally(() => {
      if (this.refRefreshPromise === run) this.refRefreshPromise = null;
    });
    this.refRefreshPromise = run;
    return run;
  }

  /** Returns official iiko products and suppliers using SQLite Stale-While-Revalidate + sequential loading. */
  async getReferences(options?: { forceRefresh?: boolean; waitForRefresh?: boolean }): Promise<IikoReferenceSnapshot> {
    const forceRefresh = Boolean(options?.forceRefresh);
    const waitForRefresh = Boolean(options?.waitForRefresh);
    if (!this.usesPersistentCache) {
      const products = await this.getProducts();
      const suppliers = await this.getSuppliers();
      return { products, suppliers, fromCache: false };
    }

    const cachedProducts = this.readCachedList<CatalogProduct>('products');
    const cachedSuppliers = this.readCachedList<{ id?: string; name: string }>('suppliers');
    const hasProducts = Boolean(cachedProducts?.data.length);
    const hasSuppliers = Boolean(cachedSuppliers?.data.length);
    if (!forceRefresh && (hasProducts || hasSuppliers)) {
      const needsBackgroundRefresh =
        !hasProducts ||
        !hasSuppliers ||
        cacheAgeMs(cachedProducts?.updatedAt) >= PERSISTENT_FRESH_TTL_MS ||
        cacheAgeMs(cachedSuppliers?.updatedAt) >= PERSISTENT_FRESH_TTL_MS;
      if (needsBackgroundRefresh) {
        if (waitForRefresh) {
          return this.refreshReferences(false);
        }
        void this.refreshReferences(false).catch(() => {});
      }
      const updatedAt = [cachedProducts?.updatedAt, cachedSuppliers?.updatedAt].filter(Boolean).sort()[0];
      return {
        products: cachedProducts?.data ?? [],
        suppliers: cachedSuppliers?.data ?? [],
        updatedAt,
        fromCache: true
      };
    }

    return this.refreshReferences(forceRefresh);
  }

  /** Products verified against the iiko catalog, including SQLite/in-memory cache. */
  async getProducts(options?: { forceRefresh?: boolean }): Promise<CatalogProduct[]> {
    if (this.usesPersistentCache) {
      const cached = this.readCachedList<CatalogProduct>('products');
      if (!options?.forceRefresh && cached?.data.length) {
        if (cacheAgeMs(cached.updatedAt) >= PERSISTENT_FRESH_TTL_MS) {
          void this.refreshReferences(false).catch(() => {});
        }
        return cached.data;
      }
      const refreshed = await this.refreshReferences(Boolean(options?.forceRefresh));
      return refreshed.products;
    }
    try {
      return (await this.transport.getProducts(options)).map(compactProduct);
    } catch (err) {
      console.warn('[iiko] Каталог товаров недоступен:', referenceError(err));
      return [];
    }
  }

  async getSuppliers(options?: { forceRefresh?: boolean }): Promise<Array<{ id?: string; name: string }>> {
    if (this.usesPersistentCache) {
      const cached = this.readCachedList<{ id?: string; name: string }>('suppliers');
      if (!options?.forceRefresh && cached?.data.length) {
        if (cacheAgeMs(cached.updatedAt) >= PERSISTENT_FRESH_TTL_MS) {
          void this.refreshReferences(false).catch(() => {});
        }
        return cached.data;
      }
      const refreshed = await this.refreshReferences(Boolean(options?.forceRefresh));
      return refreshed.suppliers;
    }
    try {
      return (await this.transport.getSuppliers?.(options?.forceRefresh)) ?? [];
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
    this.hydrateClientFromCache();
    let products: CatalogProduct[];
    let productsFromPersistentCache = false;
    let cachedProductsAgeMs = Infinity;
    const cachedSnapshot = this.usesPersistentCache
      ? this.readCachedList<CatalogProduct>('products')
      : null;
    if (cachedSnapshot?.data.length) {
      products = cachedSnapshot.data;
      productsFromPersistentCache = true;
      cachedProductsAgeMs = cacheAgeMs(cachedSnapshot.updatedAt);
    } else {
      try {
        products = (await this.transport.getProducts()).map(compactProduct);
        if (this.usesPersistentCache && products.length > 0) {
          const incomplete = this.transport instanceof IikoClient && this.transport.wasLastProductsEnrichmentIncomplete();
          const effectiveTs = incomplete
            ? new Date(Date.now() - (PERSISTENT_FRESH_TTL_MS - PERSISTENT_PARTIAL_TTL_MS)).toISOString()
            : new Date().toISOString();
          this.repo.saveIikoReferenceCache('products', products, effectiveTs);
          if (!incomplete) this.repo.saveIikoReferenceCache('products_units_full_at', 'ok', effectiveTs);
        }
      } catch (err: unknown) {
        return {
          success: false,
          message: `Номенклатура iiko недоступна (${IikoClient.userMessage(err)}). Накладная не отправлена, повторите позже.`
        };
      }
    }
    let planned = this.plan(domain.data, products);
    // If an item didn't match against an older SQLite snapshot, refresh products differentially (already inside serialized()).
    if ('blocked' in planned && planned.blocked.unmatched?.length && productsFromPersistentCache && cachedProductsAgeMs >= SYNC_STALE_RETRY_MS) {
      const refreshed = await this.refreshReferencesLocked({
        forceRefresh: true,
        refreshProducts: true,
        refreshSuppliers: false,
        allowDifferentialUnits: true
      });
      if (refreshed.products.length > 0) {
        planned = this.plan(domain.data, refreshed.products);
      }
    }
    if ('blocked' in planned) return planned.blocked;
    // Schedule a background SWR refresh after sync finishes if the cached catalog was stale.
    if (productsFromPersistentCache && cachedProductsAgeMs >= PERSISTENT_FRESH_TTL_MS) {
      void this.refreshReferences(false).catch(() => {});
    }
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
      const result = await this.transport.createDraft(draft);
      if (result.success) this.persistClientStaticMeta();
      return result;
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
