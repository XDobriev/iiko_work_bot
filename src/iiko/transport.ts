import { InvoiceData } from '../types/index.js';
import { CatalogProduct } from './matcher.js';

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

/**
 * Seam between iiko invoice sync and the iiko accounting system.
 * Adapters: IikoClient (iikoWeb HTTP) and InMemoryIikoTransport (tests and demo mode).
 */
export interface IikoTransport {
  getProducts(options?: IikoGetProductsOptions): Promise<CatalogProduct[]>;
  getSuppliers?(forceRefresh?: boolean): Promise<Array<{ id?: string; name: string }>>;
  createDraft(draft: IikoDraft): Promise<IikoDraftResult>;
  clearProductsCache?(): void;
}

export interface InMemoryIikoTransportOptions {
  products?: CatalogProduct[];
  /** Demo mode: running without iiko credentials, drafts are only recorded locally. */
  demo?: boolean;
  /** Return a message or a failure to make that draft fail (e.g. to simulate a household failure). */
  failDraft?: (draft: IikoDraft, index: number) =>
    string | { message: string; retryable?: boolean; requiresReview?: boolean } | undefined;
  /** Awaited before each draft is recorded — lets tests hold a sync in flight. */
  beforeDraft?: (draft: IikoDraft) => Promise<void> | void;
}

/** In-memory adapter: records drafts, numbers them sequentially. */
export class InMemoryIikoTransport implements IikoTransport {
  readonly drafts: IikoDraft[] = [];
  private products: CatalogProduct[];

  constructor(private options: InMemoryIikoTransportOptions = {}) {
    this.products = options.products || [];
  }

  async getProducts(): Promise<CatalogProduct[]> {
    return this.products;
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
    return {
      success: true,
      documentId: `${prefix.toLowerCase()}-guid-${index + 1}`,
      documentNumber,
      isMock: this.options.demo || undefined,
      message: this.options.demo
        ? 'Демо-режим (пароль iiko не был указан в .env, накладная успешно зафиксирована локально)'
        : undefined
    };
  }
}
