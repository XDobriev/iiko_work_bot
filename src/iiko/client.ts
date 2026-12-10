import { config } from '../config.js';
import { CatalogProduct, findUniqueIikoName, normalizeIikoName, tokenizeName } from './matcher.js';
import { IikoDraft, IikoDraftResult, IikoTransport } from './transport.js';
import { invoiceDateInMoscow, normalizeInvoiceDate } from '../workflow/invoice-date.js';

export interface IikoConnectionSettings {
  url: string;
  login: string;
  password?: string;
}

interface IikoSupplier {
  id: string;
  name: string;
  deleted?: boolean;
}

interface IikoStorage {
  id: string;
  name: string;
  deleted?: boolean;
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

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError') return false;
  const cause = err.cause as { code?: string; errors?: Array<{ code?: string }> } | undefined;
  const code = cause?.code ?? cause?.errors?.find(e => typeof e?.code === 'string')?.code;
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

// iikoWeb answers 500 on Node's default "Accept-Language: *", so a concrete locale is required.
const BASE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'Accept-Language': 'ru-RU'
};

/**
 * HTTP adapter of IikoTransport for the iikoWeb public API (https://<domain>.iikoweb.ru/api/...).
 * Auth is a cookie session obtained via POST /api/auth/login.
 * Drafts are always created as DRAFT — the user posts them manually in iikoWeb.
 * Matching, warehouse split and serialization live in IikoInvoiceSync, not here.
 */
/** Comment of the iiko document: always marks the bot, then the notes recognized on the invoice. */
export function draftComment(notes?: string | null): string {
  const marker = 'Создано iiko-bot';
  return notes && notes.trim() ? `${marker}. ${notes.trim()}` : `${marker} из фото накладной`;
}

export class IikoClient implements IikoTransport {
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
  private suppliersCachedAt = 0;
  private productsCachedAt = 0;
  private productsCacheTtlMs = 60 * 60 * 1000;
  private productsCacheEpoch = 0;
  private readonly PRODUCTS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
  private readonly PRODUCTS_PARTIAL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes when unit enrichment failed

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
        return await fetch(`${this.url}${path}`, {
          ...init,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
      } catch (err) {
        lastErr = err;
        if (attempt < attempts && isTransientNetworkError(err)) {
          await sleep(NETWORK_RETRY_DELAY_MS);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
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
        throw new Error(`Ошибка авторизации iiko (${res.status}): ${bodyText.slice(0, 300)}`);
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
    if (err?.name === 'TimeoutError') return 'iiko не ответил вовремя';
    if (/^fetch failed/i.test(String(err?.message))) return 'Нет связи с iiko';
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

  async getSuppliers(forceRefresh = false): Promise<IikoSupplier[]> {
    if (!forceRefresh && this.cachedSuppliers && Date.now() - this.suppliersCachedAt < 5 * 60 * 1000) {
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

  async getStorages(): Promise<IikoStorage[]> {
    const res = await this.request<{ data: IikoStorage[] }>('/api/documents/storage/list');
    return (res.data || []).filter(s => !s.deleted);
  }

  clearProductsCache(): void {
    this.productsCacheEpoch++;
    this.productsPromise = null;
    this.cachedProducts = null;
    this.productsCachedAt = 0;
    this.productsCacheTtlMs = this.PRODUCTS_CACHE_TTL_MS;
  }

  /** iiko catalog, cached for an hour. Throws when iiko is unreachable or not configured. */
  async getProducts(forceRefresh = false): Promise<CatalogProduct[]> {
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
    const load = (async () => {
      const res = await this.request<CatalogProduct[]>('/api/documents/product/short_list');
      const products = res
        .filter(p => !p.isDeleted && (!p.type || p.type === 'GOODS'))
        .map(p => ({ ...p }));

      // short_list omits product units; enrich GOODS via product/ids so unit mismatch warnings work.
      let unitEnrichmentFailed = false;
      const missingUnits = products.filter(p => p.type === 'GOODS' && !p.unit);
      if (missingUnits.length > 0) {
        const unitById = new Map<string, string>();
        try {
          const chunkSize = 500;
          for (let i = 0; i < missingUnits.length; i += chunkSize) {
            const ids = missingUnits.slice(i, i + chunkSize).map(p => p.id);
            const templates = await this.request<Array<{ id?: string; unitName?: string }>>('/api/documents/product/ids', {
              method: 'POST',
              body: ids
            });
            if (Array.isArray(templates)) {
              for (const tpl of templates) {
                if (tpl?.id && typeof tpl.unitName === 'string' && tpl.unitName.trim()) {
                  unitById.set(tpl.id, tpl.unitName.trim());
                }
              }
            }
          }
        } catch (err) {
          unitEnrichmentFailed = true;
          console.warn('[iiko] Не удалось загрузить единицы измерения товаров:', IikoClient.userMessage(err));
        }
        for (const product of products) {
          const unit = unitById.get(product.id);
          if (unit) product.unit = unit;
        }
      }

      if (epoch === this.productsCacheEpoch) {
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

  private async getDefaultConceptionId(): Promise<string | undefined> {
    const res = await this.request<{ data: Record<string, { id: string; code?: string }> }>('/api/documents/conception/list');
    const all = Object.values(res.data || {});
    return (all.find(c => c.code === 'no_concept') || all[0])?.id;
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

  async createDraft(draft: IikoDraft): Promise<IikoDraftResult> {
    const invoice = draft.data;
    if (!this.isConfigured()) {
      return { success: false, message: 'iiko не настроен (IIKO_URL / IIKO_LOGIN / IIKO_PASSWORD).' };
    }
    const isoDate = invoice.date?.trim() ? normalizeInvoiceDate(invoice.date) : invoiceDateInMoscow();
    if (!isoDate) {
      return { success: false, message: `Проверьте дату «${invoice.date}». Укажите существующую дату в формате ДД.ММ.ГГГГ.` };
    }

    const lines = draft.lines.filter((l): l is typeof l & { productId: string } => Boolean(l.productId));
    if (!lines.length) {
      return { success: false, message: 'Ни один товар не найден в номенклатуре iiko.' };
    }
    if (lines.length !== draft.lines.length) {
      const missing = draft.lines.filter(l => !l.productId).map(l => l.name);
      return {
        success: false,
        message: `Позиции не сопоставлены с номенклатурой iiko: ${missing.join(', ')}. Накладная не создана, чтобы в iiko не попал неполный документ.`
      };
    }

    let createStarted = false;
    let createdId: string | null = null;
    let createdNumber: string | null = null;
    try {
      const [suppliers, storages, conceptionId] = await Promise.all([
        this.getSuppliers(true),
        this.getStorages(),
        this.getDefaultConceptionId()
      ]);

      const supplier = findUniqueIikoName(suppliers, invoice.supplier || '');
      if (!supplier) {
        return {
          success: false,
          message: `Не удалось определить поставщика «${invoice.supplier}». Укажите полное название из справочника iikoWeb.`
        };
      }

      const household = invoice.warehouse === 'household';
      const warehouse = household ? 'Хоз склад' : 'Кухня';
      const keywords = household ? ['хоз', 'household'] : ['кухн', 'kitchen'];
      const matches = storages.filter(s => keywords.some(k => s.name.toLowerCase().includes(k)));
      const canonicalNames = household ? ['хоз склад', 'хоз', 'household'] : ['склад кухня', 'кухня', 'kitchen'];
      const exact = matches.filter(s => canonicalNames.includes(normalizeIikoName(s.name)));
      const [storage, second] = exact.length ? exact : matches;
      if (!storage) {
        return { success: false, message: `Склад «${warehouse}» не найден в iiko. Проверьте название склада в iikoWeb.` };
      }
      if (second) {
        return { success: false, message: `В iiko найдено несколько складов «${warehouse}». Уточните название склада в iikoWeb.` };
      }

      const templates = await this.request<any[]>('/api/documents/product/ids', {
        method: 'POST',
        body: lines.map(l => l.productId)
      });
      const templateById = new Map(templates.map(t => [t.id, t]));
      const withoutTemplate = lines.filter(line => !templateById.has(line.productId));
      if (withoutTemplate.length) {
        return {
          success: false,
          message: `В iiko нет данных для позиций: ${withoutTemplate.map(line => line.name).join(', ')}. Проверьте номенклатуру.`
        };
      }

      const header = {
        type: 'INCOMING_INVOICE',
        documentNumber: '',
        status: 'DRAFT',
        dateIncoming: `${isoDate}T09:00:00+03:00`,
        comment: draftComment(invoice.notes),
        conception: conceptionId,
        store: String((await this.request<any>('/api/stores/list')).stores?.[0]?.id ?? ''),
        editable: true,
        isAutomatic: false,
        invoice: '',
        invoiceDate: '',
        incomingDocumentNumber: null,
        transportInvoiceNumber: null,
        externalOrderNumber: null,
        mapping_value: '',
        fromExternalService: null,
        supplier: supplier.id,
        storage: storage.id
      };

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

      const items = lines.map(l => ({
        ...templateById.get(l.productId),
        actualAmount: l.qty,
        amount: l.qty,
        count: l.qty,
        price: l.price,
        priceWithoutNds: l.price,
        sum: l.sum,
        sumWithoutNds: l.sum,
        ndsPercent: 0,
        id: null,
        storage: storage.id
      }));

      await this.request(`/api/documents/save/${documentId}`, {
        method: 'POST',
        body: { ...header, documentNumber, items, invoice: null, fromExternalService: false }
      });

      return { success: true, documentId, documentNumber };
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
      return { success: false, message };
    }
  }
}
