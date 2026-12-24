import { InvoiceData } from '../types/index.js';
import { CatalogProduct } from './matcher.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';

/** One line of a draft, already resolved to an iiko product. */
export interface IikoDraftLine {
  productId?: string;
  name: string;
  qty: number;
  price: number;
  sum: number;
  /** Original invoice values, which the HTTP adapter checks against the current iiko template. */
  source?: { qty: number; price: number; unit?: string; catalogUnit?: string; container?: { id: string; count: number } };
}

/**
 * A single INCOMING_INVOICE draft to create in iiko: one warehouse, lines already matched.
 * `data` is the warehouse partition of the invoice it came from.
 */
export interface IikoDraft {
  data: InvoiceData;
  lines: IikoDraftLine[];
}

export interface IikoDraftResult {
  success: boolean;
  documentId?: string;
  documentNumber?: string;
  isMock?: boolean;
  requiresReview?: boolean;
  unitWarnings?: string[];
  message?: string;
  /** Nothing was written to iiko and a later attempt may succeed. */
  retryable?: boolean;
}

export interface IikoGetProductsOptions {
  forceRefresh?: boolean;
  knownUnits?: ReadonlyMap<string, string>;
}

/** One line of a document as iiko stores it. */
export interface IikoDocumentLine {
  productId: string;
  name: string;
  qty: number;
  price: number;
  sum: number;
}

/** The part of an incoming invoice the bot writes and later compares. */
export interface IikoDocumentContent {
  /** YYYY-MM-DD */
  date: string;
  supplierId: string;
  supplierName: string;
  supplierNumber: string;
  storageId: string;
  storageName: string;
  lines: IikoDocumentLine[];
}

export interface IikoDocument extends IikoDocumentContent {
  id: string;
  number: string;
  /** DRAFT, PROCESSED (posted by a person) or DELETED. */
  status: string;
  editable: boolean;
}

export type IikoDraftPreview =
  | { success: true; content: IikoDocumentContent }
  | { success: false; message: string };

/**
 * Seam between iiko invoice sync and the iiko accounting system.
 * Adapters: IikoClient (iikoWeb HTTP) and InMemoryIikoTransport (tests and demo mode).
 */
export interface IikoTransport {
  getProducts(options?: IikoGetProductsOptions): Promise<CatalogProduct[]>;
  getSuppliers?(forceRefresh?: boolean): Promise<Array<{ id?: string; name: string }>>;
  createDraft(draft: IikoDraft): Promise<IikoDraftResult>;
  /** Id of a draft the bot created earlier, looked up by its number around the given date (YYYY-MM-DD). */
  findDraftId?(number: string, date: string): Promise<string | undefined>;
  /** Documents the bot created around the given date (YYYY-MM-DD), without deleted ones. */
  listBotDocuments?(date: string): Promise<Array<{ id: string; number: string }>>;
  getDocument?(id: string): Promise<IikoDocument>;
  /** What createDraft or updateDraft would write, without writing anything. */
  previewDraft?(draft: IikoDraft): Promise<IikoDraftPreview>;
  /** Replaces the content of an existing draft. Never creates a document. */
  updateDraft?(id: string, draft: IikoDraft): Promise<IikoDraftResult>;
  clearProductsCache?(): void;
  /** Rejects when iiko cannot be reached. */
  checkConnection?(): Promise<void>;
}

export interface InMemoryIikoTransportOptions {
  products?: CatalogProduct[];
  suppliers?: Array<string | { id?: string; name: string }>;
  /** Demo mode: running without iiko credentials, drafts are only recorded locally. */
  demo?: boolean;
  /** Return a message or a failure to make that draft fail (e.g. to simulate a household failure). */
  failDraft?: (draft: IikoDraft, index: number) =>
    string | { message: string; retryable?: boolean; requiresReview?: boolean } | undefined;
  /** Awaited before each draft is recorded — lets tests hold a sync in flight. */
  beforeDraft?: (draft: IikoDraft) => Promise<void> | void;
  /** Return a message or a failure to make an update of a draft fail. */
  failUpdate?: (id: string, draft: IikoDraft) => string | { message: string; requiresReview?: boolean } | undefined;
}

/** In-memory adapter: records drafts, numbers them sequentially. */
export class InMemoryIikoTransport implements IikoTransport {
  readonly drafts: IikoDraft[] = [];
  /** Documents as this adapter "stored" them; tests change status or lines to imitate work in iikoWeb. */
  readonly documents = new Map<string, IikoDocument>();
  private products: CatalogProduct[];

  constructor(private options: InMemoryIikoTransportOptions = {}) {
    this.products = options.products || [];
  }

  async getProducts(): Promise<CatalogProduct[]> {
    return this.products;
  }

  async getSuppliers(): Promise<Array<{ id?: string; name: string }>> {
    return (this.options.suppliers || []).map((s, idx) =>
      typeof s === 'string' ? { id: `sup-${idx + 1}`, name: s } : s
    );
  }

  setProducts(products: CatalogProduct[]): void {
    this.products = products;
  }

  async createDraft(draft: IikoDraft): Promise<IikoDraftResult> {
    const index = this.drafts.length;
    await this.options.beforeDraft?.(draft);
    const failure = this.options.failDraft?.(draft, index);
    if (failure) return { success: false, ...(typeof failure === 'string' ? { message: failure } : failure) };

    this.drafts.push(draft);
    const prefix = this.options.demo ? 'MOCK' : 'DOC';
    const documentNumber = `${prefix}-${String(index + 1).padStart(4, '0')}`;
    const documentId = `${prefix.toLowerCase()}-guid-${index + 1}`;
    this.documents.set(documentId, {
      id: documentId, number: documentNumber, status: 'DRAFT', editable: true, ...this.contentOf(draft)
    });
    return {
      success: true,
      documentId,
      documentNumber,
      isMock: this.options.demo || undefined,
      message: this.options.demo
        ? 'Демо-режим (пароль iiko не был указан в .env, накладная успешно зафиксирована локально)'
        : undefined
    };
  }

  async findDraftId(number: string): Promise<string | undefined> {
    return [...this.documents.values()].find(d => d.number === number)?.id;
  }

  async listBotDocuments(): Promise<Array<{ id: string; number: string }>> {
    return [...this.documents.values()].filter(d => d.status !== 'DELETED').map(({ id, number }) => ({ id, number }));
  }

  async getDocument(id: string): Promise<IikoDocument> {
    const document = this.documents.get(id);
    if (!document) throw new Error('Документ не найден');
    return structuredClone(document);
  }

  async previewDraft(draft: IikoDraft): Promise<IikoDraftPreview> {
    return { success: true, content: this.contentOf(draft) };
  }

  async updateDraft(id: string, draft: IikoDraft): Promise<IikoDraftResult> {
    const failure = this.options.failUpdate?.(id, draft);
    if (failure) return { success: false, ...(typeof failure === 'string' ? { message: failure } : failure) };
    const document = this.documents.get(id);
    if (!document || document.status !== 'DRAFT') return { success: false, message: 'Документ проведён или удалён' };
    this.documents.set(id, { ...document, ...this.contentOf(draft) });
    return { success: true, documentId: id, documentNumber: document.number };
  }

  /** What a document created from this draft holds. */
  contentOf({ data, lines }: IikoDraft): IikoDocumentContent {
    const warehouse = data.warehouse || 'kitchen';
    return {
      date: normalizeInvoiceDate(data.date) || '',
      supplierId: data.supplier, supplierName: data.supplier,
      supplierNumber: data.supplier_invoice_number?.trim() || '',
      storageId: warehouse, storageName: warehouse === 'household' ? 'Хоз склад' : 'Склад Кухня',
      lines: lines.map(line => ({ productId: line.productId || '', name: line.name, qty: line.qty, price: line.price, sum: line.sum }))
    };
  }
}
