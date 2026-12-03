import { config } from '../config.js';
import { CatalogProduct, normalizeIikoName, tokenizeName } from './matcher.js';
import { IikoDraft, IikoDraftResult, IikoTransport } from './transport.js';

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
  private cachedProducts: CatalogProduct[] | null = null;
  private productsCachedAt = 0;
  private readonly PRODUCTS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

  constructor(settings: IikoConnectionSettings = config.iiko) {
    this.url = settings.url;
    this.login = settings.login;
    this.password = settings.password;
  }

  isConfigured(): boolean {
    return Boolean(this.url && this.login && this.password);
  }

  private async authenticate(): Promise<void> {
    if (this.authPromise) {
      return this.authPromise;
    }

    this.authPromise = (async () => {
      if (!this.password) {
        throw new Error('IIKO_PASSWORD не задан в конфигурации.');
      }

      const res = await fetch(`${this.url}/api/auth/login`, {
        method: 'POST',
        headers: { ...BASE_HEADERS },
        body: JSON.stringify({ login: this.login, password: this.password })
      });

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
    if (/^fetch failed/i.test(String(err?.message))) return 'Нет связи с iiko';
    const text = String(err?.message || 'Ошибка отправки в iiko').trim();
    return text.replace(/^iiko \/\S+?(?=:| \()/, 'iiko').replace(/\.+$/, '');
  }

  private async request<T = any>(path: string, init?: { method?: string; body?: unknown }, retried = false): Promise<T> {
    if (!this.cookie || this.cookieExpiresAt <= Date.now()) {
      await this.authenticate();
    }

    const res = await fetch(`${this.url}${path}`, {
      method: init?.method || 'GET',
      headers: { ...BASE_HEADERS, Cookie: this.cookie as string },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body)
    });

    if ((res.status === 401 || res.status === 403) && !retried) {
      this.cookie = null;
      return this.request<T>(path, init, true);
    }

    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`iiko ${path}: неожиданный ответ (${res.status}): ${text.slice(0, 200)}`);
    }

    if (!res.ok || (data && !Array.isArray(data) && data.error === true)) {
      const reason = data?.errorMessage || data?.message || JSON.stringify(data).slice(0, 300);
      throw new Error(`iiko ${path} (${res.status}): ${reason}`);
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

  async getSuppliers(): Promise<IikoSupplier[]> {
    const res = await this.request<{ data: Record<string, IikoSupplier> }>('/api/documents/suppliers/list');
    return Object.values(res.data || {}).filter(s => !s.deleted);
  }

  async getStorages(): Promise<IikoStorage[]> {
    const res = await this.request<{ data: IikoStorage[] }>('/api/documents/storage/list');
    return (res.data || []).filter(s => !s.deleted);
  }

  clearProductsCache(): void {
    this.cachedProducts = null;
    this.productsCachedAt = 0;
  }

  /** iiko catalog, cached for an hour. Throws when iiko is unreachable or not configured. */
  async getProducts(forceRefresh = false): Promise<CatalogProduct[]> {
    if (!forceRefresh && this.cachedProducts && Date.now() - this.productsCachedAt < this.PRODUCTS_CACHE_TTL_MS) {
      return this.cachedProducts;
    }
    if (!this.isConfigured()) {
      throw new Error('iiko не настроен (IIKO_URL / IIKO_LOGIN / IIKO_PASSWORD).');
    }
    const res = await this.request<CatalogProduct[]>('/api/documents/product/short_list');
    this.cachedProducts = res.filter(p => !p.isDeleted && p.type !== 'MODIFIER');
    this.productsCachedAt = Date.now();
    return this.cachedProducts;
  }

  private async getDefaultConceptionId(): Promise<string | undefined> {
    const res = await this.request<{ data: Record<string, { id: string; code?: string }> }>('/api/documents/conception/list');
    const all = Object.values(res.data || {});
    return (all.find(c => c.code === 'no_concept') || all[0])?.id;
  }

  findEntityByName<T extends { name: string }>(list: T[], rawName: string): T | undefined {
    const wanted = normalizeIikoName(rawName);
    if (!wanted) return undefined;

    const exact = list.find(x => normalizeIikoName(x.name) === wanted);
    if (exact) return exact;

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
      if (score > bestScore) {
        bestScore = score;
        best = item;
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

  private parseDate(date?: string): string {
    const m = (date || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    const iso = m
      ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
      : new Date().toISOString().slice(0, 10);
    return `${iso}T09:00:00+03:00`;
  }

  async createDraft(draft: IikoDraft): Promise<IikoDraftResult> {
    const invoice = draft.data;
    if (!this.isConfigured()) {
      return { success: false, message: 'iiko не настроен (IIKO_URL / IIKO_LOGIN / IIKO_PASSWORD).' };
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

    let createdId: string | null = null;
    let createdNumber: string | null = null;
    try {
      const [suppliers, storages, conceptionId] = await Promise.all([
        this.getSuppliers(),
        this.getStorages(),
        this.getDefaultConceptionId()
      ]);

      const supplier = this.findEntityByName(suppliers, invoice.supplier || '');
      if (!supplier) {
        return {
          success: false,
          message: `Поставщик «${invoice.supplier}» не найден в iiko. Добавьте его в iikoWeb или поправьте название накладной.`
        };
      }

      const keywords = invoice.warehouse === 'household' ? ['хоз', 'household'] : ['кухн', 'kitchen'];
      const storage = storages.find(s => keywords.some(k => s.name.toLowerCase().includes(k))) || storages[0];
      if (!storage) {
        return { success: false, message: 'В iiko не найдено ни одного склада.' };
      }

      const templates = await this.request<any[]>('/api/documents/product/ids', {
        method: 'POST',
        body: lines.map(l => l.productId)
      });
      const templateById = new Map(templates.map(t => [t.id, t]));

      const header = {
        type: 'INCOMING_INVOICE',
        documentNumber: '',
        status: 'DRAFT',
        dateIncoming: this.parseDate(invoice.date),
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

      const created = await this.request<{ data: { id: string; documentNumber: string } }>('/api/documents/create', {
        method: 'POST',
        body: header
      });
      if (!created?.data?.id) throw new Error('iiko не вернул номер созданного документа');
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
    } catch (err: any) {
      const message = IikoClient.userMessage(err);
      const draft = createdNumber ? `черновик №${createdNumber}` : 'черновик';
      if (createdId) {
        // The document was created but saving its lines failed (or its answer was lost, in which case the draft
        // may even be complete). It is deleted so iiko never holds a half-saved or duplicate document:
        // - single invoice: it stays pending in the bot, a later send creates exactly one document;
        // - household part of a split: the invoice is marked synced (the kitchen draft exists), the partial
        //   message tells the user to enter the household lines in iikoWeb, so nothing is sent twice.
        try {
          await this.request(`/api/documents/update_status/${createdId}`, {
            method: 'POST',
            body: { status: 'DELETED', type: 'INCOMING_INVOICE' }
          });
          return { success: false, message: `${message}. Незавершённый ${draft} в iiko удалён` };
        } catch {
          return {
            success: false,
            message: `${message}. В iiko остался незавершённый ${draft}: удалите его в iikoWeb («Документы») до повторной отправки, иначе будет дубль`
          };
        }
      }
      return { success: false, message };
    }
  }
}
