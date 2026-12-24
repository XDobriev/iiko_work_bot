import { config } from '../config.js';
import { iikoDispatcher } from './connection.js';
import {
  CatalogContainer, CatalogProduct, checkUnitMismatch, convertMetricAmount, findUniqueIikoName,
  getUnitCategory, metricUnitFactor, normalizeIikoName, tokenizeName
} from './matcher.js';
import {
  IikoDocument, IikoDocumentLine, IikoDraft, IikoDraftPreview, IikoDraftResult, IikoGetProductsOptions, IikoTransport
} from './transport.js';
import { invoiceDateInMoscow, normalizeInvoiceDate } from '../workflow/invoice-date.js';

type ProductTemplate = {
  id: string;
  unitName?: string;
  containers?: Array<CatalogContainer & { deleted?: boolean; isMainUnit?: boolean }>;
};

function activeContainers(rows: ProductTemplate['containers']): CatalogContainer[] {
  const result = new Map<string, CatalogContainer>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.deleted || row.isMainUnit || typeof row.id !== 'string' || !row.id.trim()
      || typeof row.name !== 'string' || !row.name.trim() || !Number.isFinite(row.count) || row.count <= 0) continue;
    result.set(row.id, { id: row.id, name: row.name.trim(), count: row.count });
  }
  return [...result.values()];
}

export interface IikoConnectionSettings {
  url: string;
  login: string;
  password?: string;
}

export interface IikoSupplier {
  id: string;
  name: string;
  deleted?: boolean;
}

export interface IikoStorage {
  id: string;
  name: string;
  deleted?: boolean;
}

export interface IikoStaticMeta {
  storages: IikoStorage[];
  conceptionId?: string;
  storeId?: string;
  updatedAtMs?: number;
}

const SESSION_TTL_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const NETWORK_RETRY_DELAY_MS = 150;
const TRANSIENT_NET_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_CONNECT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE'
]);

function networkCode(err: Error): string | undefined {
  const cause = err.cause as { code?: string; errors?: Array<{ code?: string }> } | undefined;
  return cause?.code ?? cause?.errors?.find(e => typeof e?.code === 'string')?.code;
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name === 'TimeoutError') return false;
  const code = networkCode(err);
  if (typeof code === 'string') return TRANSIENT_NET_CODES.has(code);
  return err instanceof TypeError && /fetch failed/i.test(err.message);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class IikoResponseError extends Error {
  constructor(message: string, readonly rejected: boolean) {
    super(message);
  }
}

/** A read or login failure that a later attempt can fix. Never apply once a document create has started. */
export function isRetryableIikoError(err: unknown): boolean {
  if (err instanceof IikoResponseError) return !err.rejected;
  return isTransientNetworkError(err) || (err instanceof Error && err.name === 'TimeoutError');
}

function networkStage(path: string): string {
  if (path === '/api/auth/login') return 'вход в iiko';
  if (path === '/api/documents/product/ids') return 'проверка товаров и тары';
  if (path === '/api/documents/create') return 'создание черновика';
  if (path.startsWith('/api/documents/save/')) return 'сохранение строк';
  if (path.startsWith('/api/documents/update_status/')) return 'изменение статуса';
  return 'загрузка справочников';
}

const failedStages = new WeakMap<Error, string>();

// iikoWeb answers 500 on Node's default "Accept-Language: *", so a concrete locale is required.
const BASE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'Accept-Language': 'ru-RU'
};

interface PreparedDraft {
  header: {
    dateIncoming: string; supplier: string; storage: string; incomingDocumentNumber: string | null;
  } & Record<string, unknown>;
  items: Array<Record<string, unknown> & { amount: number; price: number }>;
  unitWarnings: string[];
  supplierName: string;
  storageName: string;
  lines: IikoDocumentLine[];
}

/** Fields of a stored document that an update leaves as a person set them in iikoWeb. */
const KEPT_ON_UPDATE = [
  'documentNumber', 'comment', 'conception', 'store', 'externalOrderNumber', 'transportInvoiceNumber',
  'invoice', 'invoiceDate', 'dueDate', 'paymentInvoiceNumber'
] as const;

const DOCUMENT_MARK = 'Создано iiko-bot';
const ALLOWED_PRODUCT_TYPES = new Set(['GOODS', 'PREPARED', 'SERVICE']);

const shiftDay = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * HTTP adapter of IikoTransport for the iikoWeb public API (https://<domain>.iikoweb.ru/api/...).
 * Auth is a cookie session obtained via POST /api/auth/login.
 * Drafts are always created as DRAFT — the user posts them manually in iikoWeb.
 * Matching, warehouse split and serialization live in IikoInvoiceSync, not here.
 */
/** Comment of the iiko document: always marks the bot, then the notes recognized on the invoice. */
export function draftComment(notes?: string | null): string {
  const marker = DOCUMENT_MARK;
  return notes && notes.trim() ? `${marker}. ${notes.trim()}` : `${marker} из фото накладной`;
}

export class IikoClient implements IikoTransport {
  private readonly dispatcher = iikoDispatcher();
  private url: string;
  private login: string;
  private password?: string;
  private cookie: string | null = null;
  private cookieExpiresAt = 0;
  private authPromise: Promise<void> | null = null;
  private productsPromise: Promise<CatalogProduct[]> | null = null;
  private suppliersPromise: Promise<IikoSupplier[]> | null = null;
  private cachedProducts: CatalogProduct[] | null = null;
  private cachedSuppliers: IikoSupplier[] | null = null;
  private cachedStorages: IikoStorage[] | null = null;
  private cachedConceptionId: string | undefined;
  private cachedStoreId: string | undefined;
  private suppliersCachedAt = 0;
  private storagesCachedAt = 0;
  private conceptionCachedAt = 0;
  private storeCachedAt = 0;
  private productsCachedAt = 0;
  private productsCacheTtlMs = 60 * 60 * 1000;
  private productsCacheEpoch = 0;
  private lastProductsUnitEnrichmentFailed = false;
  private readonly PRODUCTS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
  private readonly PRODUCTS_PARTIAL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes when unit enrichment failed
  private readonly REFERENCE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours — aligned with SQLite SWR TTL

  constructor(settings: IikoConnectionSettings = config.iiko) {
    this.url = settings.url;
    this.login = settings.login;
    this.password = settings.password;
  }

  isConfigured(): boolean {
    return Boolean(this.url && this.login && this.password);
  }

  private async fetchWithTimeout(path: string, init: Omit<RequestInit, 'signal'>, retryTransient: boolean): Promise<Response> {
    const attempts = retryTransient ? 2 : 1;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const options = {
          ...init,
          // @types/node and undici declare separate FormData types for this same dispatcher API.
          dispatcher: this.dispatcher as unknown as RequestInit['dispatcher'],
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        };
        return await fetch(`${this.url}${path}`, options);
      } catch (err) {
        lastErr = err;
        if (attempt < attempts && isTransientNetworkError(err)) {
          await sleep(NETWORK_RETRY_DELAY_MS * attempt);
          continue;
        }
        if (err instanceof Error) failedStages.set(err, networkStage(path));
        throw err;
      }
    }
    throw lastErr;
  }

  /** Rejects when iiko cannot be reached. Reads one page without logging in. */
  async checkConnection(): Promise<void> {
    const res = await this.fetchWithTimeout('/', { method: 'GET', headers: { ...BASE_HEADERS }, redirect: 'manual' }, true);
    await res.body?.cancel();
    if (res.status >= 500) throw new Error(`iiko ответил ошибкой ${res.status}`);
  }

  private async authenticate(): Promise<void> {
    if (this.authPromise) {
      return this.authPromise;
    }

    this.authPromise = (async () => {
      if (!this.password) {
        throw new Error('IIKO_PASSWORD не задан в конфигурации.');
      }

      const res = await this.fetchWithTimeout('/api/auth/login', {
        method: 'POST',
        headers: { ...BASE_HEADERS },
        body: JSON.stringify({ login: this.login, password: this.password })
      }, true);

      const bodyText = await res.text();
      if (!res.ok) {
        const rejected = res.status >= 400 && res.status < 500 && res.status !== 408;
        throw new IikoResponseError(`Ошибка авторизации iiko (${res.status}): ${bodyText.slice(0, 300)}`, rejected);
      }

      const cookies = res.headers
        .getSetCookie()
        .map(c => c.split(';')[0])
        .filter(c => c.startsWith('PHPSESSID=') || c.startsWith('by='));
      if (!cookies.length) {
        throw new Error('iiko не вернул сессионную cookie после входа.');
      }

      this.cookie = cookies.join('; ');
      this.cookieExpiresAt = Date.now() + SESSION_TTL_MS;
    })().finally(() => {
      this.authPromise = null;
    });

    return this.authPromise;
  }

  /** Turns a request error into text for the user: no API paths, document ids or raw network errors. */
  static userMessage(err: any): string {
    const timeout = err?.name === 'TimeoutError';
    if (timeout || /^fetch failed/i.test(String(err?.message))) {
      const message = timeout ? 'iiko не ответил вовремя' : 'Нет связи с iiko';
      const stage = failedStages.get(err);
      const code = err instanceof Error ? networkCode(err) : undefined;
      const reason = code && (TRANSIENT_NET_CODES.has(code) || code === 'ENOTFOUND') ? `, ${code}` : '';
      return stage ? `${message} (${stage}${reason})` : message;
    }
    const text = String(err?.message || 'Ошибка отправки в iiko').trim();
    return text.replace(/^iiko \/\S+?(?=:| \()/, 'iiko').replace(/\.+$/, '');
  }

  private async request<T = any>(path: string, init?: { method?: string; body?: unknown }, retried = false): Promise<T> {
    if (!this.cookie || this.cookieExpiresAt <= Date.now()) {
      await this.authenticate();
    }

    const method = (init?.method || 'GET').toUpperCase();
    const retryTransient = method === 'GET' || path === '/api/documents/product/ids';
    const res = await this.fetchWithTimeout(path, {
      method,
      headers: { ...BASE_HEADERS, Cookie: this.cookie as string },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body)
    }, retryTransient);

    if ((res.status === 401 || res.status === 403) && !retried) {
      await res.body?.cancel();
      this.cookie = null;
      return this.request<T>(path, init, true);
    }

    const text = await res.text();
    const requestRejected = res.status >= 400 && res.status < 500 && res.status !== 408;
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new IikoResponseError(`iiko ${path}: неожиданный ответ (${res.status})`, requestRejected);
    }

    const explicitError = data && !Array.isArray(data) && data.error === true;
    if (!res.ok || explicitError) {
      const reason = data?.errorMessage || data?.message || JSON.stringify(data).slice(0, 300);
      throw new IikoResponseError(`iiko ${path} (${res.status}): ${reason}`, requestRejected || (res.ok && explicitError));
    }

    return data as T;
  }

  /** Releases the session on the iiko side. */
  async logout(): Promise<void> {
    if (!this.cookie) return;
    try {
      await this.request('/api/auth/logout');
    } catch {
      // session may already be expired — nothing to release
    } finally {
      this.cookie = null;
    }
  }

  /** Hydrates in-memory reference caches from persistent SQLite snapshots with independent timestamps. */
  hydrateReferences(snapshot: {
    suppliers?: IikoSupplier[];
    suppliersCachedAtMs?: number;
    storages?: IikoStorage[];
    conceptionId?: string;
    storeId?: string;
    staticMetaCachedAtMs?: number;
  }): void {
    if (snapshot.suppliers?.length && !this.cachedSuppliers && typeof snapshot.suppliersCachedAtMs === 'number' && Number.isFinite(snapshot.suppliersCachedAtMs)) {
      const valid = snapshot.suppliers.filter(s => s?.id && s?.name && !s.deleted);
      if (valid.length > 0) {
        this.cachedSuppliers = valid;
        this.suppliersCachedAt = snapshot.suppliersCachedAtMs;
      }
    }
    if (typeof snapshot.staticMetaCachedAtMs === 'number' && Number.isFinite(snapshot.staticMetaCachedAtMs)) {
      const metaTs = snapshot.staticMetaCachedAtMs;
      if (snapshot.storages?.length && !this.cachedStorages) {
        const validStorages = snapshot.storages.filter(s => s?.id && s?.name && !s.deleted);
        if (validStorages.length > 0) {
          this.cachedStorages = validStorages;
          this.storagesCachedAt = metaTs;
        }
      }
      if (snapshot.conceptionId && !this.conceptionCachedAt) {
        this.cachedConceptionId = snapshot.conceptionId;
        this.conceptionCachedAt = metaTs;
      }
      if (snapshot.storeId && !this.storeCachedAt) {
        this.cachedStoreId = snapshot.storeId;
        this.storeCachedAt = metaTs;
      }
    }
  }

  /** Exports currently cached static iiko metadata for persistent SQLite storage. */
  getCachedStaticMeta(): IikoStaticMeta | null {
    if (!this.cachedStorages?.length || !this.storagesCachedAt) return null;
    return {
      storages: this.cachedStorages.map(s => ({ id: s.id, name: s.name })),
      conceptionId: this.cachedConceptionId,
      storeId: this.cachedStoreId,
      updatedAtMs: this.storagesCachedAt
    };
  }

  /** Exports currently cached suppliers with their real fetch timestamp. */
  getCachedSuppliersSnapshot(): { suppliers: IikoSupplier[]; updatedAtMs: number } | null {
    if (!this.cachedSuppliers?.length || !this.suppliersCachedAt) return null;
    return {
      suppliers: this.cachedSuppliers.map(s => ({ id: s.id, name: s.name })),
      updatedAtMs: this.suppliersCachedAt
    };
  }

  wasLastProductsEnrichmentIncomplete(): boolean {
    return this.lastProductsUnitEnrichmentFailed;
  }

  async getSuppliers(forceRefresh = false): Promise<IikoSupplier[]> {
    if (!forceRefresh && this.cachedSuppliers && Date.now() - this.suppliersCachedAt < this.REFERENCE_CACHE_TTL_MS) {
      return this.cachedSuppliers;
    }
    if (!forceRefresh && this.suppliersPromise) {
      return this.suppliersPromise;
    }
    if (!this.isConfigured()) {
      throw new Error('iiko не настроен (IIKO_URL / IIKO_LOGIN / IIKO_PASSWORD).');
    }
    const load = (async () => {
      const res = await this.request<{ data: Record<string, IikoSupplier> }>('/api/documents/suppliers/list');
      this.cachedSuppliers = Object.values(res.data || {}).filter(s => !s.deleted);
      this.suppliersCachedAt = Date.now();
      return this.cachedSuppliers;
    })().finally(() => {
      if (this.suppliersPromise === load) this.suppliersPromise = null;
    });
    if (!forceRefresh) this.suppliersPromise = load;
    return load;
  }

  async getStorages(forceRefresh = false): Promise<IikoStorage[]> {
    if (!forceRefresh && this.cachedStorages && Date.now() - this.storagesCachedAt < this.REFERENCE_CACHE_TTL_MS) {
      return this.cachedStorages;
    }
    const res = await this.request<{ data: IikoStorage[] }>('/api/documents/storage/list');
    this.cachedStorages = (res.data || []).filter(s => !s.deleted);
    this.storagesCachedAt = Date.now();
    return this.cachedStorages;
  }

  clearProductsCache(): void {
    this.productsCacheEpoch++;
    this.productsPromise = null;
    this.cachedProducts = null;
    this.productsCachedAt = 0;
    this.productsCacheTtlMs = this.PRODUCTS_CACHE_TTL_MS;
    this.lastProductsUnitEnrichmentFailed = false;
    this.cachedSuppliers = null;
    this.suppliersCachedAt = 0;
    this.suppliersPromise = null;
    this.cachedStorages = null;
    this.storagesCachedAt = 0;
    this.cachedConceptionId = undefined;
    this.conceptionCachedAt = 0;
    this.cachedStoreId = undefined;
    this.storeCachedAt = 0;
  }

  /** iiko catalog, cached for an hour. Throws when iiko is unreachable or not configured. */
  async getProducts(forceRefreshOrOptions: boolean | IikoGetProductsOptions = false): Promise<CatalogProduct[]> {
    const forceRefresh = typeof forceRefreshOrOptions === 'boolean'
      ? forceRefreshOrOptions
      : Boolean(forceRefreshOrOptions?.forceRefresh);
    const knownUnits = typeof forceRefreshOrOptions === 'object' ? forceRefreshOrOptions?.knownUnits : undefined;

    if (!forceRefresh && this.cachedProducts && Date.now() - this.productsCachedAt < this.productsCacheTtlMs) {
      return this.cachedProducts;
    }
    if (!forceRefresh && this.productsPromise) {
      return this.productsPromise;
    }
    if (!this.isConfigured()) {
      throw new Error('iiko не настроен (IIKO_URL / IIKO_LOGIN / IIKO_PASSWORD).');
    }
    const epoch = this.productsCacheEpoch;
    // Always collect fallback units so a failed product/ids call during forceRefresh never wipes known units.
    const fallbackUnits = new Map<string, string>();
    if (knownUnits) {
      for (const [id, unit] of knownUnits) {
        if (unit) fallbackUnits.set(id, unit);
      }
    }
    if (this.cachedProducts) {
      for (const p of this.cachedProducts) {
        if (p.id && p.unit && !fallbackUnits.has(p.id)) fallbackUnits.set(p.id, p.unit);
      }
    }

    const load = (async () => {
      const res = await this.request<CatalogProduct[]>('/api/documents/product/short_list');
      const products = res
        .filter(p => !p.isDeleted && (!p.type || ALLOWED_PRODUCT_TYPES.has(p.type)))
        .map(p => {
          const copy: CatalogProduct = { id: p.id, name: p.name, unit: p.unit, type: p.type, isDeleted: p.isDeleted };
          if (Array.isArray(p.containers)) copy.containers = activeContainers(p.containers);
          if (!forceRefresh && !copy.unit && fallbackUnits.has(copy.id)) {
            copy.unit = fallbackUnits.get(copy.id);
          }
          return copy;
        });

      // short_list omits product units; enrich GOODS, PREPARED and SERVICE missing a unit.
      let unitEnrichmentFailed = false;
      const missingUnits = products.filter(p => Boolean(p.type) && ALLOWED_PRODUCT_TYPES.has(p.type!) && !p.unit);
      if (missingUnits.length > 0) {
        const byId = new Map(missingUnits.map(p => [p.id, p]));
        try {
          const chunkSize = 500;
          for (let i = 0; i < missingUnits.length; i += chunkSize) {
            const ids = missingUnits.slice(i, i + chunkSize).map(p => p.id);
            const templates = await this.request<ProductTemplate[]>('/api/documents/product/ids', {
              method: 'POST',
              body: ids
            });
            if (Array.isArray(templates)) {
              for (const tpl of templates) {
                const product = byId.get(tpl?.id);
                if (!product) continue;
                const main = Array.isArray(tpl.containers) ? tpl.containers.find(row => row?.isMainUnit && !row.deleted) : undefined;
                const unit = tpl.unitName?.trim() || main?.name?.trim();
                if (unit) product.unit = unit;
                if (Array.isArray(tpl.containers)) product.containers = activeContainers(tpl.containers);
              }
            }
          }
        } catch (err) {
          unitEnrichmentFailed = true;
          console.warn('[iiko] Не удалось загрузить единицы измерения товаров:', IikoClient.userMessage(err));
        }
        for (const product of missingUnits) {
          if (!product.unit) {
            if (product.type !== 'SERVICE') {
              unitEnrichmentFailed = true;
            }
            product.unit = fallbackUnits.get(product.id);
          }
        }
      }

      if (epoch === this.productsCacheEpoch) {
        this.lastProductsUnitEnrichmentFailed = unitEnrichmentFailed;
        this.cachedProducts = products;
        this.productsCachedAt = Date.now();
        this.productsCacheTtlMs = unitEnrichmentFailed
          ? this.PRODUCTS_PARTIAL_CACHE_TTL_MS
          : this.PRODUCTS_CACHE_TTL_MS;
      }
      return products;
    })().finally(() => {
      if (this.productsPromise === load) this.productsPromise = null;
    });
    if (!forceRefresh) this.productsPromise = load;
    return load;
  }

  private async getDefaultConceptionId(forceRefresh = false): Promise<string | undefined> {
    if (!forceRefresh && this.conceptionCachedAt && Date.now() - this.conceptionCachedAt < this.REFERENCE_CACHE_TTL_MS) {
      return this.cachedConceptionId;
    }
    const res = await this.request<{ data: Record<string, { id: string; code?: string }> }>('/api/documents/conception/list');
    const all = Object.values(res.data || {});
    this.cachedConceptionId = (all.find(c => c.code === 'no_concept') || all[0])?.id;
    this.conceptionCachedAt = Date.now();
    return this.cachedConceptionId;
  }

  private async getDefaultStoreId(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.storeCachedAt && Date.now() - this.storeCachedAt < this.REFERENCE_CACHE_TTL_MS) {
      return this.cachedStoreId ?? '';
    }
    const res = await this.request<{ stores?: Array<{ id?: string | number }> }>('/api/stores/list');
    const storeId = String(res.stores?.[0]?.id ?? '');
    this.cachedStoreId = storeId;
    if (storeId) this.storeCachedAt = Date.now();
    return storeId;
  }

  findEntityByName<T extends { name: string }>(list: T[], rawName: string): T | undefined {
    const wanted = normalizeIikoName(rawName);
    if (!wanted) return undefined;

    const exact = list.filter(x => normalizeIikoName(x.name) === wanted);
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;

    // Filter out legal entity prefixes and single-letter prepositions/conjunctions
    const stopWords = new Set(['ооо', 'зао', 'оао', 'пао', 'ип', 'и', 'в', 'на', 'с', 'по', 'к', 'о', 'от']);
    const allQueryTokens = tokenizeName(rawName);
    const queryTokens = allQueryTokens.filter(t => !stopWords.has(t));
    const effectiveQueryTokens = queryTokens.length > 0 ? queryTokens : allQueryTokens;

    let best: T | undefined;
    let bestScore = 0;

    for (const item of list) {
      const allCandTokens = tokenizeName(item.name);
      const candTokens = allCandTokens.filter(t => !stopWords.has(t));
      const effectiveCandTokens = candTokens.length > 0 ? candTokens : allCandTokens;

      let matches = 0;
      for (const qt of effectiveQueryTokens) {
        if (effectiveCandTokens.includes(qt)) {
          matches += 1;
        } else if (
          effectiveCandTokens.some(ct => {
            const minLen = Math.min(ct.length, qt.length);
            return minLen >= 3 && (ct.startsWith(qt) || qt.startsWith(ct)) && Math.abs(ct.length - qt.length) <= 3;
          })
        ) {
          matches += 0.85;
        }
      }
      const score = effectiveQueryTokens.length > 0 ? matches / effectiveQueryTokens.length : 0;
      if (score > bestScore + 1e-6) {
        bestScore = score;
        best = item;
      } else if (Math.abs(score - bestScore) < 1e-6) {
        best = undefined;
      }
    }

    return bestScore >= 0.5 ? best : undefined;
  }

  /**
   * Alias for findEntityByName (for backward compatibility and test contracts).
   */
  findByName<T extends { name: string }>(list: T[], rawName: string): T | undefined {
    return this.findEntityByName(list, rawName);
  }

  /** Everything up to the first write: reference lookups, unit checks and the iiko payload. */
  private async prepareDraft(draft: IikoDraft): Promise<PreparedDraft | { failure: IikoDraftResult }> {
    const invoice = draft.data;
    if (!this.isConfigured()) {
      return { failure: { success: false, message: 'iiko не настроен (IIKO_URL / IIKO_LOGIN / IIKO_PASSWORD).' } };
    }
    const isoDate = invoice.date?.trim() ? normalizeInvoiceDate(invoice.date) : invoiceDateInMoscow();
    if (!isoDate) {
      return { failure: { success: false, message: `Проверьте дату «${invoice.date}». Укажите существующую дату в формате ДД.ММ.ГГГГ.` } };
    }

    const lines = draft.lines.filter((l): l is typeof l & { productId: string } => Boolean(l.productId));
    if (!lines.length) {
      return { failure: { success: false, message: 'Ни один товар не найден в номенклатуре iiko.' } };
    }
    if (lines.length !== draft.lines.length) {
      const missing = draft.lines.filter(l => !l.productId).map(l => l.name);
      return {
        failure: { success: false,
        message: `Позиции не сопоставлены с номенклатурой iiko: ${missing.join(', ')}. Накладная не создана, чтобы в iiko не попал неполный документ.`
      } };
    }

    // Run reference lookups sequentially on one keep-alive connection instead of opening parallel sockets.
    const suppliersWasCached = Boolean(this.cachedSuppliers && Date.now() - this.suppliersCachedAt < this.REFERENCE_CACHE_TTL_MS);
    let suppliers = await this.getSuppliers(false);
    let supplier = findUniqueIikoName(suppliers, invoice.supplier || '');
    if (!supplier && suppliersWasCached) {
      suppliers = await this.getSuppliers(true);
      supplier = findUniqueIikoName(suppliers, invoice.supplier || '');
    }
    if (!supplier) {
      return {
        failure: { success: false,
        message: `Не удалось определить поставщика «${invoice.supplier}». Укажите полное название из справочника iikoWeb.`
      } };
    }

    const resolveStorage = (list: IikoStorage[]) => {
      const household = invoice.warehouse === 'household';
      const keywords = household ? ['хоз', 'household'] : ['кухн', 'kitchen'];
      const matches = list.filter(s => keywords.some(k => s.name.toLowerCase().includes(k)));
      const canonicalNames = household ? ['хоз склад', 'хоз', 'household'] : ['склад кухня', 'кухня', 'kitchen'];
      const exact = matches.filter(s => canonicalNames.includes(normalizeIikoName(s.name)));
      return exact.length ? exact : matches;
    };

    const warehouse = invoice.warehouse === 'household' ? 'Хоз склад' : 'Кухня';
    const storagesWasCached = Boolean(this.cachedStorages && Date.now() - this.storagesCachedAt < this.REFERENCE_CACHE_TTL_MS);
    let storages = await this.getStorages(false);
    let [storage, second] = resolveStorage(storages);
    if ((!storage || second) && storagesWasCached) {
      storages = await this.getStorages(true);
      [storage, second] = resolveStorage(storages);
    }
    if (!storage) {
      return { failure: { success: false, message: `Склад «${warehouse}» не найден в iiko. Проверьте название склада в iikoWeb.` } };
    }
    if (second) {
      return { failure: { success: false, message: `В iiko найдено несколько складов «${warehouse}». Уточните название склада в iikoWeb.` } };
    }

    const conceptionId = await this.getDefaultConceptionId(false);
    const storeId = await this.getDefaultStoreId(false);

    const templates = await this.request<ProductTemplate[]>('/api/documents/product/ids', {
      method: 'POST',
      body: lines.map(l => l.productId)
    });
    const templateById = new Map(templates.map(t => [t.id, t]));
    const withoutTemplate = lines.filter(line => !templateById.has(line.productId));
    if (withoutTemplate.length) {
      return {
        failure: { success: false,
        message: `В iiko нет данных для позиций: ${withoutTemplate.map(line => line.name).join(', ')}. Проверьте номенклатуру.`
      } };
    }

    const unitWarnings: string[] = [];
    const items: PreparedDraft['items'] = [];
    for (const line of lines) {
      const template = templateById.get(line.productId);
      let { qty, price } = line;
      if (line.source) {
        const pack = line.source.container;
        if (pack && (template?.unitName?.trim() !== line.source.unit ||
          !activeContainers(template?.containers).some(c => c.id === pack.id && c.count === pack.count))) {
          return { failure: { success: false, message: `Тара или единица «${line.name}» изменилась в iiko. Обновите справочник и выберите тару заново.` } };
        }
        const unit = template?.unitName?.trim() || line.source.catalogUnit;
        const category = getUnitCategory(line.source.unit);
        if (!unit && (category === 'weight' || category === 'volume')) {
          return { failure: { success: false, message: `В iiko отсутствует единица измерения позиции «${line.name}». Проверьте номенклатуру.` } };
        }
        const mismatch = checkUnitMismatch(line.source.unit, unit);
        if (mismatch.mismatch) {
          return {
            failure: { success: false,
            message: `Проверьте единицу измерения позиции «${line.name}». ${mismatch.warning}`
          } };
        }
        const factor = metricUnitFactor(line.source.unit, unit);
        ({ qty, price } = convertMetricAmount(line.source.qty, line.source.price, factor));
        if (factor !== 1) {
          unitWarnings.push(`«${line.name}» для iiko: ${line.source.qty} ${line.source.unit} → ${qty} ${unit}, сумма сохранена.`);
        }
      }
      if (![qty, price, line.sum].every(Number.isFinite)) {
        return { failure: { success: false, message: `Проверьте количество и цену позиции «${line.name}». Значения слишком велики для iiko.` } };
      }
      items.push({
        ...template,
        actualAmount: qty,
        amount: qty,
        count: qty,
        price,
        priceWithoutNds: price,
        sum: line.sum,
        sumWithoutNds: line.sum,
        ndsPercent: 0,
        id: null,
        storage: storage.id
      });
    }

    const header = {
      type: 'INCOMING_INVOICE',
      documentNumber: '',
      status: 'DRAFT',
      dateIncoming: `${isoDate}T09:00:00+03:00`,
      comment: draftComment(invoice.notes),
      conception: conceptionId,
      store: storeId,
      editable: true,
      isAutomatic: false,
      invoice: '',
      invoiceDate: '',
      incomingDocumentNumber: invoice.supplier_invoice_number?.trim() || null,
      transportInvoiceNumber: null,
      externalOrderNumber: null,
      mapping_value: '',
      fromExternalService: null,
      supplier: supplier.id,
      storage: storage.id
    };

    return {
      header, items, unitWarnings,
      supplierName: supplier.name, storageName: storage.name,
      lines: lines.map((line, index) => ({
        productId: line.productId, name: line.name, qty: items[index].amount, price: items[index].price, sum: line.sum
      }))
    };
  }

  async createDraft(draft: IikoDraft): Promise<IikoDraftResult> {
    let createStarted = false;
    let createdId: string | null = null;
    let createdNumber: string | null = null;
    try {
      const prepared = await this.prepareDraft(draft);
      if ('failure' in prepared) return prepared.failure;
      const { header, items, unitWarnings } = prepared;

      createStarted = true;
      const created = await this.request<{ data: { id: string; documentNumber: string } }>('/api/documents/create', {
        method: 'POST',
        body: header
      });
      if (!created?.data?.id) {
        return {
          success: false,
          requiresReview: true,
          message: 'iiko не вернул номер созданного документа. Проверьте раздел «Документы» в iikoWeb перед повторной отправкой.'
        };
      }
      const { id: documentId, documentNumber } = created.data;
      createdId = documentId;
      createdNumber = documentNumber;

      await this.request(`/api/documents/save/${documentId}`, {
        method: 'POST',
        body: { ...header, documentNumber, items, invoice: null, fromExternalService: false }
      });

      return { success: true, documentId, documentNumber, unitWarnings };
    } catch (err: unknown) {
      const message = IikoClient.userMessage(err);
      const draft = createdNumber ? `черновик №${createdNumber}` : 'черновик';
      const rejected = err instanceof IikoResponseError && err.rejected;
      if (createdId) {
        if (!rejected) {
          return {
            success: false,
            requiresReview: true,
            documentNumber: createdNumber || undefined,
            message: `${message}. iiko не подтвердил сохранение позиций. Проверьте ${draft} в разделе «Документы» iikoWeb.`
          };
        }
        // iiko explicitly refused the lines, so the unfinished draft can be removed.
        try {
          await this.request(`/api/documents/update_status/${createdId}`, {
            method: 'POST',
            body: { status: 'DELETED', type: 'INCOMING_INVOICE' }
          });
          return { success: false, message: `${message}. Незавершённый ${draft} в iiko удалён` };
        } catch {
          return {
            success: false,
            requiresReview: true,
            documentNumber: createdNumber || undefined,
            message: `${message}. В iiko остался незавершённый ${draft}: удалите его в iikoWeb («Документы») до повторной отправки, иначе будет дубль`
          };
        }
      }
      if (createStarted && !rejected) {
        return {
          success: false,
          requiresReview: true,
          message: `${message}. iiko мог создать черновик. Проверьте раздел «Документы» в iikoWeb перед повторной отправкой.`
        };
      }
      const retryable = !createStarted && isRetryableIikoError(err);
      return { success: false, message, ...(retryable ? { retryable } : {}) };
    }
  }

  private async readDocument(id: string): Promise<Record<string, any>> {
    const res = await this.request<{ data?: Record<string, any> }>(`/api/documents/get/${id}?type=INCOMING_INVOICE`);
    if (!res.data?.id) throw new Error('iiko не вернул документ');
    return res.data;
  }

  /** Incoming invoices with the bot's mark within so many days of the date. */
  private async botDocuments(date: string, days: number): Promise<Array<Record<string, any>>> {
    const store = await this.getDefaultStoreId(false);
    const res = await this.request<{ data?: { documents?: Array<Record<string, any>> } }>(
      `/api/documents/list?dateFrom=${shiftDay(date, -days)}&dateTo=${shiftDay(date, days)}&store=${store}`
    );
    // An answer without the list must not look like "no such documents".
    if (!Array.isArray(res.data?.documents)) throw new Error('iiko не вернул список документов');
    return res.data.documents.filter(d => d.type === 'INCOMING_INVOICE' && String(d.comment || '').startsWith(DOCUMENT_MARK));
  }

  async listBotDocuments(date: string): Promise<Array<{ id: string; number: string }>> {
    return (await this.botDocuments(date, 1)).filter(d => d.status !== 'DELETED')
      .map(d => ({ id: String(d.id), number: String(d.documentNumber) }));
  }

  async findDraftId(number: string, date: string): Promise<string | undefined> {
    const ours = (await this.botDocuments(date, 31)).filter(d => d.documentNumber === number);
    const alive = ours.filter(d => d.status !== 'DELETED');
    const found = alive.length ? alive : ours;
    return found.length === 1 ? String(found[0].id) : undefined;
  }

  async getDocument(id: string): Promise<IikoDocument> {
    const doc = await this.readDocument(id);
    const suppliers = await this.getSuppliers(false);
    const storages = await this.getStorages(false);
    return {
      id: String(doc.id),
      number: String(doc.documentNumber),
      status: String(doc.status),
      editable: doc.editable !== false,
      date: String(doc.dateIncoming || '').slice(0, 10),
      supplierId: String(doc.supplier || ''),
      supplierName: suppliers.find(s => s.id === doc.supplier)?.name || '',
      supplierNumber: String(doc.incomingDocumentNumber || ''),
      storageId: String(doc.storage || ''),
      storageName: storages.find(s => s.id === doc.storage)?.name || '',
      lines: (Array.isArray(doc.items) ? doc.items : []).map((item: Record<string, any>) => ({
        productId: String(item.product), name: String(item.name || ''),
        qty: Number(item.amount), price: Number(item.price), sum: Number(item.sum)
      }))
    };
  }

  async previewDraft(draft: IikoDraft): Promise<IikoDraftPreview> {
    try {
      const prepared = await this.prepareDraft(draft);
      if ('failure' in prepared) return { success: false, message: prepared.failure.message || 'Не удалось подготовить документ' };
      const { header, lines, supplierName, storageName } = prepared;
      return {
        success: true,
        content: {
          date: header.dateIncoming.slice(0, 10), supplierId: header.supplier, supplierName,
          supplierNumber: header.incomingDocumentNumber || '', storageId: header.storage, storageName, lines
        }
      };
    } catch (err) {
      return { success: false, message: IikoClient.userMessage(err) };
    }
  }

  async updateDraft(id: string, draft: IikoDraft): Promise<IikoDraftResult> {
    let writeStarted = false;
    try {
      const current = await this.readDocument(id);
      if (current.status !== 'DRAFT' || current.editable === false) {
        return { success: false, message: `Документ №${current.documentNumber} уже проведён или удалён в iiko. Изменить его нельзя.` };
      }
      const prepared = await this.prepareDraft(draft);
      if ('failure' in prepared) return prepared.failure;
      const { header, items, unitWarnings } = prepared;
      const sameDay = String(current.dateIncoming).slice(0, 10) === header.dateIncoming.slice(0, 10);
      const kept = Object.fromEntries(KEPT_ON_UPDATE.map(key => [key, current[key] ?? null]));
      const comment = draft.data.notes?.trim() || !current.comment || String(current.comment).startsWith(DOCUMENT_MARK)
        ? header.comment
        : current.comment;

      // Saving the whole line list replaces the lines; repeating it cannot create a second document.
      writeStarted = true;
      await this.request(`/api/documents/save/${id}`, {
        method: 'POST',
        body: {
          ...header, ...kept, comment, items, fromExternalService: false,
          dateIncoming: sameDay ? current.dateIncoming : header.dateIncoming
        }
      });
      return { success: true, documentId: id, documentNumber: String(current.documentNumber), unitWarnings };
    } catch (err: unknown) {
      const rejected = err instanceof IikoResponseError && err.rejected;
      return {
        success: false,
        message: IikoClient.userMessage(err),
        ...(writeStarted && !rejected ? { requiresReview: true } : {})
      };
    }
  }
}
