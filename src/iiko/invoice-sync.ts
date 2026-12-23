import { InvoicesRepository } from '../db/invoices.repo.js';
import { isCurrentVersion } from '../workflow/invoice-version.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';
import { InvoiceData, InvoiceItem, WarehouseType } from '../types/index.js';
import { partitionItemsByWarehouse } from '../workflow/warehouse-classifier.js';
import { currentPackageConversion, hasAmountConflict, isRoundedReceiptSum, lineSum, roundMoney } from '../workflow/invoice-rules.js';
import {
  CatalogProduct,
  MatchStatus,
  ProductCatalogMatcher,
  ProductSuggestion,
  convertMetricAmount,
  metricUnitFactor,
  normalizeIikoName
} from './matcher.js';
import { IikoClient, IikoStaticMeta, IikoSupplier, isRetryableIikoError } from './client.js';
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

const MAX_PROBLEM_ROWS = 5;

/** Everything a person must fix before iiko can take the invoice, collected in one pass. */
function readinessProblems(data: InvoiceData): string[] {
  const problems: string[] = [];
  if (!data.supplier?.trim() || data.supplier.trim() === 'Не указан') problems.push('не указан поставщик');
  if (!data.date?.trim()) problems.push('не указана дата');
  else if (!normalizeInvoiceDate(data.date)) problems.push(`дата «${data.date}» не читается, нужен вид ДД.ММ.ГГГГ`);
  const rows = data.items.flatMap((item, index) =>
    !Number.isFinite(item.qty) || item.qty <= 0 ? [`№${index + 1} «${item.name}»`] : []);
  if (rows.length) {
    const shown = rows.slice(0, MAX_PROBLEM_ROWS).join(', ');
    const more = rows.length > MAX_PROBLEM_ROWS ? ` и ещё ${rows.length - MAX_PROBLEM_ROWS}` : '';
    problems.push(`нет количества в ${rows.length === 1 ? 'строке' : 'строках'} ${shown}${more}`);
  }
  return problems;
}

export interface SyncInvoiceResult {
  success: boolean;
  /** Total time on the bot, including time queued behind other iiko operations. */
  durationMs?: number;
  alreadySynced?: boolean;
  rejected?: boolean;
  stale?: boolean;
  requiresReview?: boolean;
  reviewToken?: string;
  inProgress?: boolean;
  /** Human-readable document reference, as stored in invoices.iiko_document_id. */
  documentNumber?: string;
  documentNumbers?: { kitchen?: string; household?: string };
  isMock?: boolean;
  isSplit?: boolean;
  /** Kitchen succeeded and the household draft still needs to finish. */
  partial?: boolean;
  /** Nothing was written for the unsent part and a later attempt may succeed. */
  retryable?: boolean;
  /** Set by the workflow: the invoice now waits in the send queue. */
  queued?: boolean;
  unmatched?: string[];
  /** Everything to fix before the invoice can be sent, one short phrase each. */
  problems?: string[];
  unitWarnings?: string[];
  message?: string;
}

/** The stored label for a split sync; kept in one place so display and storage agree. */
export function formatSplitDocumentLabel(kitchen: string, household?: string): string {
  return `🍽 Кухня: ${kitchen}, 🏠 Хоз: ${household || '—'}`;
}

/** True when an iiko catalog item is the generic "Хознужды" bucket whose line needs the recognized text in the document comment. */
export function isHouseholdNeedsProductName(name?: string | null): boolean {
  const norm = normalizeIikoName(name || '');
  return /(?:^|\s)хоз\s*нужд\w*|(?:^|\s)хозяйств\w*\s+нужд\w*/i.test(norm);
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
  refreshIssue?: string;
  /** The product catalog could not be read, but a later attempt may succeed. */
  retryable?: boolean;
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
  if (p.containers) out.containers = p.containers;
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
  private lastReferenceIssue?: string;
  private readonly usesPersistentCache: boolean;
  private lastProducts: CatalogProduct[] = [];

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

  /** Runs other work on an invoice under the same lock and queue as a send; undefined when it is busy. */
  async exclusive<T>(invoiceId: number, work: () => Promise<T>): Promise<T | undefined> {
    if (this.inFlight.has(invoiceId)) return undefined;
    this.inFlight.add(invoiceId);
    try {
      return await this.serialized(() => {
        this.hydrateClientFromCache();
        return work();
      });
    } finally {
      this.inFlight.delete(invoiceId);
    }
  }

  /** Reads iiko in the same queue as sends, without marking an invoice as being sent. */
  reading<T>(work: () => Promise<T>): Promise<T> {
    return this.serialized(() => {
      this.hydrateClientFromCache();
      return work();
    });
  }

  /** The drafts a send of this data would create. Safe to call inside `exclusive`: it never queues. */
  async planDrafts(data: InvoiceData): Promise<{ drafts: SyncPlan['drafts'] } | { message: string }> {
    const cached = this.usesPersistentCache ? this.readCachedList<CatalogProduct>('products') : null;
    const products = cached?.data.length ? cached.data : (await this.transport.getProducts()).map(compactProduct);
    const planned = this.plan(data, products, false);
    return 'blocked' in planned
      ? { message: planned.blocked.message || 'Проверьте позиции накладной.' }
      : { drafts: planned.drafts };
  }

  /** Remembers the id of a created draft so it can be read and edited later. */
  private rememberDocument(invoiceId: number, warehouse: WarehouseType, result: IikoDraftResult): void {
    if (!result.documentId || !result.documentNumber) return;
    try {
      this.repo.saveIikoDocument(invoiceId, { warehouse, documentId: result.documentId, number: result.documentNumber });
    } catch (err) {
      console.warn('[iiko] Не удалось запомнить документ накладной:', err);
    }
  }

  clearCache(): void {
    this.lastProducts = [];
    this.transport.clearProductsCache?.();
    if (this.usesPersistentCache) {
      this.repo.iikoReferences.clear();
    }
  }

  /** Card rendering must never start a network refresh or change invoice data. */
  productsForDisplay(): readonly CatalogProduct[] {
    return this.usesPersistentCache ? this.readCachedList<CatalogProduct>('products')?.data ?? [] : this.lastProducts;
  }

  private readCachedList<T>(kind: string): { data: T[]; updatedAt: string } | null {
    const cached = this.repo.iikoReferences.get<unknown>(kind);
    if (!cached || !Array.isArray(cached.data)) return null;
    return { data: cached.data as T[], updatedAt: cached.updatedAt };
  }

  private hydrateClientFromCache(): void {
    if (!this.usesPersistentCache || !(this.transport instanceof IikoClient)) return;
    const cachedSuppliers = this.readCachedList<IikoSupplier>('suppliers');
    const cachedMeta = this.repo.iikoReferences.get<IikoStaticMeta>('static_meta');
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
      const prevMeta = this.repo.iikoReferences.get<IikoStaticMeta>('static_meta');
      const prevTs = prevMeta?.updatedAt ? Date.parse(prevMeta.updatedAt) : 0;
      if (!Number.isFinite(prevTs) || meta.updatedAtMs > prevTs) {
        const { updatedAtMs, ...payload } = meta;
        this.repo.iikoReferences.save('static_meta', payload, new Date(updatedAtMs).toISOString());
      }
    }
    const supSnap = this.transport.getCachedSuppliersSnapshot();
    if (supSnap && supSnap.suppliers.length > 0) {
      const prevSup = this.readCachedList<IikoSupplier>('suppliers');
      const prevTs = prevSup?.updatedAt ? Date.parse(prevSup.updatedAt) : 0;
      if (!Number.isFinite(prevTs) || supSnap.updatedAtMs > prevTs) {
        this.repo.iikoReferences.save('suppliers', supSnap.suppliers, new Date(supSnap.updatedAtMs).toISOString());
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
      ? this.repo.iikoReferences.get<string>('products_units_full_at')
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
    let issue: string | undefined;
    let productsUnreachable = false;
    let productsRetryable = false;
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
          this.repo.iikoReferences.save('products', fresh, effectiveTs);
          if (requestFullUnits && !incomplete) {
            this.repo.iikoReferences.save('products_units_full_at', 'ok', effectiveTs);
          }
          if (incomplete) {
            refreshFailed = true;
            issue = 'iiko вернул неполные данные о единицах';
          }
        }
      } catch (err) {
        refreshFailed = true;
        productsUnreachable = true;
        productsRetryable = isRetryableIikoError(err);
        const code = (err as { cause?: { code?: string } })?.cause?.code;
        issue = err instanceof Error && /авторизаци/i.test(err.message) ? 'iiko отклонил вход'
          : err instanceof Error && err.name === 'TimeoutError' ? 'iiko не ответил вовремя'
          : code && /^(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)$/.test(code)
            ? `Нет связи с iiko (${code})` : 'Не удалось получить товары из iiko';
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
          this.repo.iikoReferences.save('suppliers', fresh, suppliersUpdatedAt);
        }
      } catch (err) {
        refreshFailed = true;
        console.warn('[iiko] Справочник поставщиков недоступен:', referenceError(err));
        issue ??= 'Не удалось обновить поставщиков';
      }
    }

    const updatedAt = [productsUpdatedAt, suppliersUpdatedAt].filter(Boolean).sort()[0];
    this.lastReferenceIssue = issue;
    return {
      products, suppliers, updatedAt, fromCache: false, refreshFailed,
      ...(issue ? { refreshIssue: issue } : {}), ...(productsRetryable ? { retryable: true } : {})
    };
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
        ...(this.lastReferenceIssue ? { refreshIssue: this.lastReferenceIssue } : {}),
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
      this.lastProducts = (await this.transport.getProducts(options)).filter(p => !p.isDeleted).map(compactProduct);
      return this.lastProducts;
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
      const a = matcher.analyzeItem(it.name, it.unit, it.iiko_product_name, false, it.iiko_product_id, it.ocr_uncertain_fields?.includes('name'));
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

  async sync(invoiceId: number, expectedVersion?: string): Promise<SyncInvoiceResult> {
    if (this.inFlight.has(invoiceId)) {
      return {
        success: false,
        alreadySynced: false,
        inProgress: true,
        message: 'Накладная уже отправляется в iikoWeb. Пожалуйста, дождитесь завершения запроса.'
      };
    }

    this.inFlight.add(invoiceId);
    const started = performance.now();
    try {
      // iikoWeb cookie sessions do not tolerate parallel document creation: serialize all syncs.
      const result = await this.serialized(() => this.syncNow(invoiceId, expectedVersion));
      return { ...result, durationMs: Math.round(performance.now() - started) };
    } finally {
      this.inFlight.delete(invoiceId);
    }
  }

  // ---------------------------------------------------------------------------

  private async syncNow(invoiceId: number, expectedVersion?: string): Promise<SyncInvoiceResult> {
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
    const savedKitchen = domain.invoice.iiko_kitchen_document || undefined;
    if (domain.invoice.status === 'needs_review') {
      return {
        success: false, requiresReview: true, documentNumber: domain.invoice.iiko_document_id || undefined,
        reviewToken: domain.invoice.iiko_attempt_token || undefined,
        partial: Boolean(savedKitchen),
        documentNumbers: savedKitchen ? { kitchen: savedKitchen, household: domain.invoice.iiko_document_id || undefined } : undefined,
        message: 'Предыдущая отправка требует проверки в iikoWeb.'
      };
    }
    if (expectedVersion !== undefined && !isCurrentVersion(domain.invoice.raw_json, expectedVersion)) {
      return { success: false, stale: true, message: 'Накладная изменилась. Сверьте актуальную карточку и подтвердите ещё раз.' };
    }
    if (domain.data.items.length === 0) {
      return { success: false, message: 'В накладной нет позиций. Добавьте хотя бы одну строку перед отправкой в iiko.' };
    }
    const problems = readinessProblems(domain.data);
    if (problems.length) {
      return { success: false, problems, message: `Перед отправкой исправьте: ${problems.join('; ')}.` };
    }

    const conflict = domain.data.items.findIndex(item => (!savedKitchen || item.warehouse === 'household') && hasAmountConflict(item));
    if (conflict >= 0) {
      const item = domain.data.items[conflict];
      return { success: false, message: `Проверьте сумму строки №${conflict + 1}. Указано ${lineSum(item)} ₽, по количеству и цене выходит ${roundMoney(item.qty * item.price)} ₽. Сверьте количество, цену и сумму.` };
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
          this.repo.iikoReferences.save('products', products, effectiveTs);
          if (!incomplete) this.repo.iikoReferences.save('products_units_full_at', 'ok', effectiveTs);
        }
      } catch (err: unknown) {
        return {
          success: false,
          ...(isRetryableIikoError(err) ? { retryable: true } : {}),
          message: `Номенклатура iiko недоступна (${IikoClient.userMessage(err)}). Накладная не отправлена, повторите позже.`
        };
      }
    }
    let planned = this.plan(domain.data, products, Boolean(savedKitchen));
    // If an item didn't match against an older SQLite snapshot, refresh products differentially (already inside serialized()).
    let refreshRetryable = false;
    if ('blocked' in planned && planned.blocked.unmatched?.length && productsFromPersistentCache && cachedProductsAgeMs >= SYNC_STALE_RETRY_MS) {
      const refreshed = await this.refreshReferencesLocked({
        forceRefresh: true,
        refreshProducts: true,
        refreshSuppliers: false,
        allowDifferentialUnits: true
      });
      refreshRetryable = Boolean(refreshed.retryable);
      if (refreshed.products.length > 0) {
        planned = this.plan(domain.data, refreshed.products, Boolean(savedKitchen));
      }
    }
    if ('blocked' in planned) return refreshRetryable ? { ...planned.blocked, retryable: true } : planned.blocked;
    // Schedule a background SWR refresh after sync finishes if the cached catalog was stale.
    if (productsFromPersistentCache && cachedProductsAgeMs >= PERSISTENT_FRESH_TTL_MS) {
      void this.refreshReferences(false).catch(() => {});
    }
    const { drafts, unitWarnings, isSplit } = planned;
    const warnings = unitWarnings.length ? unitWarnings : undefined;
    const { token: attemptToken, duplicateId } = this.repo.reserveUniqueInvoice(domain);
    if (duplicateId) {
      return { success: false, message: `Номер поставщика ${domain.data.supplier_invoice_number} за эту дату уже есть в карточке №${duplicateId}. Проверьте её и черновики в iiko перед отправкой.` };
    }
    if (!attemptToken) {
      return { success: false, stale: true, message: 'Статус накладной изменился. Откройте актуальную карточку.' };
    }

    if (!isSplit) {
      const res = await this.createDraft(drafts[0].draft);
      if (!res.success) {
        return this.firstDraftFailed(invoiceId, attemptToken, res, warnings);
      }
      this.rememberDocument(invoiceId, drafts[0].warehouse, res);
      this.repo.updateInvoiceStatus(invoiceId, 'synced', res.documentNumber);
      return {
        success: true,
        documentNumber: res.documentNumber,
        isMock: res.isMock,
        isSplit: false,
        unitWarnings: res.unitWarnings ?? warnings,
        message: joinMessages(res.message, res.unitWarnings ?? unitWarnings)
      };
    }

    let kitchenNumber = savedKitchen;
    let kitchen: IikoDraftResult | undefined;
    if (!kitchenNumber) {
      kitchen = await this.createDraft(drafts[0].draft);
      if (!kitchen.success) {
        return this.firstDraftFailed(invoiceId, attemptToken, {
          ...kitchen, message: `Ошибка отправки накладной «Кухня» в iiko: ${kitchen.message || 'Неизвестная ошибка'}`
        }, warnings);
      }
      this.rememberDocument(invoiceId, 'kitchen', kitchen);
      kitchenNumber = kitchen.documentNumber || kitchen.documentId || '—';
      if (!this.repo.recordIikoKitchenDraft(invoiceId, attemptToken, kitchenNumber)) {
        return { success: false, message: 'Статус отправки изменился. Откройте актуальную карточку и проверьте черновик кухни.' };
      }
    }

    const household = await this.createDraft(drafts[drafts.length - 1].draft);
    const sentWarnings = kitchen?.unitWarnings || household.unitWarnings
      ? [...(kitchen?.unitWarnings ?? []), ...(household.unitWarnings ?? [])]
      : warnings;
    if (!household.success) {
      if (household.requiresReview) {
        this.repo.updateInvoiceStatus(invoiceId, 'needs_review', household.documentNumber);
      } else {
        this.repo.allowIikoRetry(invoiceId, attemptToken);
      }
      const summary = household.requiresReview
        ? 'результат отправки «Хоз склад» требует проверки'
        : 'отправка «Хоз склад» завершилась ошибкой';
      return {
        success: false,
        partial: true,
        requiresReview: household.requiresReview,
        ...(household.retryable && !household.requiresReview ? { retryable: true } : {}),
        reviewToken: household.requiresReview ? attemptToken : undefined,
        documentNumber: kitchenNumber,
        documentNumbers: { kitchen: kitchenNumber, household: household.documentNumber },
        isSplit: true,
        unitWarnings: sentWarnings,
        message: `Накладная «Кухня» успешно создана в iiko (#${kitchenNumber}), ${summary}: ${household.message || 'Ошибка отправки'}`
      };
    }

    this.rememberDocument(invoiceId, 'household', household);
    const householdNumber = household.documentNumber || household.documentId;
    const label = formatSplitDocumentLabel(kitchenNumber, householdNumber);
    this.repo.updateInvoiceStatus(invoiceId, 'synced', label);
    return {
      success: true,
      documentNumber: label,
      documentNumbers: { kitchen: kitchenNumber, household: householdNumber },
      isMock: Boolean(kitchen?.isMock || household.isMock),
      isSplit: true,
      unitWarnings: sentWarnings,
      message: `Создано 2 накладных: Склад Кухня (${kitchenNumber}) и Хоз склад (${householdNumber || '—'})`
    };
  }

  private async createDraft(draft: IikoDraft): Promise<IikoDraftResult> {
    let result: IikoDraftResult;
    try {
      result = await this.transport.createDraft(draft);
    } catch (err) {
      console.warn('[iiko] Не удалось получить результат отправки:', err);
      return { success: false, requiresReview: true, message: 'Нет подтверждения от iiko. Проверьте документы в iikoWeb.' };
    }
    if (result.success) {
      try {
        this.persistClientStaticMeta();
      } catch (err) {
        console.warn('[iiko] Не удалось сохранить справочники после отправки:', err);
      }
    }
    return result;
  }

  private firstDraftFailed(invoiceId: number, attemptToken: string, draft: IikoDraftResult, unitWarnings?: string[]): SyncInvoiceResult {
    this.repo.updateInvoiceStatus(invoiceId, draft.requiresReview ? 'needs_review' : 'pending', draft.documentNumber);
    return {
      success: false,
      requiresReview: draft.requiresReview,
      ...(draft.retryable && !draft.requiresReview ? { retryable: true } : {}),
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
  private plan(data: InvoiceData, products: CatalogProduct[], householdOnly: boolean): SyncPlan | { blocked: SyncInvoiceResult } {
    // Keep the printed price in the invoice. iiko needs a consistent price even after unit conversion.
    data = { ...data, items: data.items.map(item => isRoundedReceiptSum(item)
      ? { ...item, price: item.sum / item.qty } : item) };
    const matcher = products.length > 0 ? new ProductCatalogMatcher(products, this.repo) : null;
    const unmatched: string[] = [];
    const unitWarnings: string[] = [];
    const lines: IikoDraftLine[] = [];
    const matchedProductNames: Array<string | undefined> = [];
    const { kitchen, household, indices, isMixed } = partitionItemsByWarehouse(data.items, data.warehouse);
    if (householdOnly && !isMixed) {
      return { blocked: { success: false, message: 'Не удалось определить позиции хозсклада. Проверьте накладную перед отправкой.' } };
    }
    const lineIndices = householdOnly ? indices.household : data.items.map((_, index) => index);

    for (const index of lineIndices) {
      const item = data.items[index];
      if (!item.price && !item.sum && item.ocr_uncertain_fields?.some(field => field === 'price' || field === 'sum')) {
        return { blocked: { success: false, message: `Не удалось прочитать цену и сумму строки №${index + 1}. Укажите цену или уберите строку, если поставки не было.` } };
      }
      const source: NonNullable<IikoDraftLine['source']> = { qty: item.qty, price: item.price, unit: item.unit };
      const pack = currentPackageConversion(item, data.supplier);
      if (pack?.containerId) source.container = { id: pack.containerId, count: pack.unitsPerPackage };
      const line: IikoDraftLine = { name: item.name, qty: item.qty, price: item.price, sum: lineSum(item), source };
      if (matcher) {
        const analysis = matcher.analyzeItem(item.name, item.unit, item.iiko_product_name, false, item.iiko_product_id, item.ocr_uncertain_fields?.includes('name'));
        const match = analysis.match;
        if (analysis.status !== 'matched' || !match) {
          unmatched.push(item.name);
          continue;
        }
        if (match.unitMismatch && match.unitWarning) {
          return { blocked: { success: false, message: `Позиция №${index + 1} «${item.name}». ${match.unitWarning} Выберите тару или пересчитайте количество.` } };
        }
        source.catalogUnit = match.product.unit;
        if (!source.unit) source.unit = source.catalogUnit;
        if (pack?.containerId && (pack.productId !== match.product.id || pack.targetUnit !== match.product.unit ||
          !match.product.containers?.some(c => c.id === pack.containerId && c.count === pack.unitsPerPackage))) {
          return { blocked: { success: false, message: `Проверьте выбранную тару «${item.name}» в справочнике iiko.` } };
        }
        const factor = metricUnitFactor(item.unit, match.product.unit);
        if (factor !== 1) {
          Object.assign(line, convertMetricAmount(item.qty, item.price, factor));
          unitWarnings.push(`«${item.name}» для iiko: ${item.qty} ${item.unit} → ${line.qty} ${match.product.unit}, сумма сохранена.`);
        }
        if (![line.qty, line.price, line.sum].every(Number.isFinite)) {
          return {
            blocked: { success: false, message: `Проверьте количество и цену позиции «${item.name}». Значения слишком велики для iiko.` }
          };
        }
        if (!item.iiko_mapping_scope && !item.ocr_uncertain_fields?.includes('name') && (match.source === 'mapping' || match.source === 'exact' || match.score >= 0.88)) {
          matcher.saveMapping(item.name, match.product);
        }
        line.productId = match.product.id;
        matchedProductNames[index] = match.product.name;
      } else if (item.iiko_product_id && !isLocalStandInId(item.iiko_product_id)) {
        line.productId = item.iiko_product_id;
        matchedProductNames[index] = item.iiko_product_name;
      }
      lines[index] = line;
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

    const toDraft = (warehouse: WarehouseType, items: InvoiceItem[], at: number[], tag?: string): IikoDraft => {
      const hozDetails: string[] = [];
      const seenHoz = new Set<string>();
      for (const i of at) {
        const item = data.items[i];
        const iikoName = matchedProductNames[i] || item.iiko_product_name;
        const rawName = item.name?.trim();
        if (rawName && isHouseholdNeedsProductName(iikoName) && !isHouseholdNeedsProductName(rawName)) {
          const key = normalizeIikoName(rawName);
          if (key && !seenHoz.has(key)) {
            seenHoz.add(key);
            hozDetails.push(rawName);
          }
        }
      }
      const hozNote = hozDetails.length ? `Хознужды: ${hozDetails.join(', ')}` : '';
      const baseNotes = (data.notes || '').trim();
      const notesParts = [
        baseNotes,
        hozNote && !baseNotes.includes(hozNote) ? hozNote : '',
        tag || ''
      ].filter(Boolean);
      const nextNotes = notesParts.length ? notesParts.join(' ') : data.notes;
      return {
        data: {
          ...data,
          warehouse,
          items,
          ...(tag ? { total_written: null } : {}),
          ...(nextNotes !== undefined ? { notes: nextNotes } : {})
        },
        lines: at.map(i => lines[i])
      };
    };

    if (isMixed) {
      return {
        isSplit: true,
        unitWarnings,
        drafts: [
          ...(!householdOnly ? [{ warehouse: 'kitchen' as const, draft: toDraft('kitchen', kitchen, indices.kitchen, '[Склад Кухня]') }] : []),
          { warehouse: 'household', draft: toDraft('household', household, indices.household, '[Хоз склад]') }
        ]
      };
    }

    const target: WarehouseType = household.length > 0 ? 'household' : kitchen.length > 0 ? 'kitchen' : (data.warehouse || 'kitchen');
    return {
      isSplit: false,
      unitWarnings,
      drafts: [{ warehouse: target, draft: toDraft(target, data.items.map(it => ({ ...it, warehouse: target })), lineIndices) }]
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
