import type { InvoicesRepository } from '../db/invoices.repo.js';
import type { WarehouseType } from '../types/index.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';
import { roundMoney } from '../workflow/invoice-rules.js';
import { partitionItemsByWarehouse } from '../workflow/warehouse-classifier.js';
import { IikoClient } from './client.js';
import type { IikoInvoiceSync } from './invoice-sync.js';
import { documentDifferences } from './sent-invoices.js';
import type { IikoDocument, IikoDocumentContent, IikoTransport } from './transport.js';

export interface FoundDraft {
  id: string;
  number: string;
  sum: number;
  lineCount: number;
  posted: boolean;
}

export type DraftSearchOutcome =
  /** Exactly one document has the same supplier, date, warehouse and lines. */
  | { status: 'found'; document: FoundDraft }
  /** iiko created the document, but its lines were never saved. */
  | { status: 'incomplete'; numbers: string[] }
  /** Same supplier, date and warehouse, other lines. */
  | { status: 'different'; numbers: string[] }
  | { status: 'many'; numbers: string[] }
  | { status: 'none' }
  /** The search did not happen, so nothing is known about the draft. */
  | { status: 'unavailable'; reason: string };

/** What iiko knows about a number the user typed in. */
export type TypedDraftCheck =
  | { status: 'match'; warehouse: WarehouseType; documentId: string }
  | { status: 'different'; warehouse: WarehouseType; documentId: string; differences: string[] }
  /** Another invoice already has this document. */
  | { status: 'taken' }
  | { status: 'absent' }
  | { status: 'unavailable'; reason: string };

export interface DraftSearch {
  /** The attempt that was searched for: a new send makes the result outdated. */
  token: string;
  warehouse: WarehouseType;
  outcome: DraftSearchOutcome;
  at: Date;
}

const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason });
const numbers = (documents: IikoDocument[]) => documents.map(d => d.number);

/** Looks for the draft of a send that iiko never confirmed. Only reads iiko. */
export class LostDrafts {
  constructor(
    private repo: InvoicesRepository,
    private transport: IikoTransport,
    private sync: IikoInvoiceSync
  ) {}

  /** Undefined when the invoice does not wait for a check, also if that changed during the search. */
  async find(invoiceId: number): Promise<DraftSearch | undefined> {
    const token = this.pendingToken(invoiceId);
    if (!token) return undefined;
    const warehouse = this.pendingWarehouse(invoiceId);
    let outcome: DraftSearchOutcome;
    try {
      outcome = await this.sync.reading(() => this.search(invoiceId, warehouse));
    } catch (err) {
      console.warn(`[iiko] Не удалось поискать черновик накладной #${invoiceId}:`, err instanceof Error ? err.message : err);
      outcome = unavailable(IikoClient.userMessage(err));
    }
    return this.pendingToken(invoiceId) === token ? { token, warehouse, outcome, at: new Date() } : undefined;
  }

  /** Compares the document with this number with the invoice. */
  async checkNumber(invoiceId: number, number: string): Promise<TypedDraftCheck> {
    const warehouse = this.pendingWarehouse(invoiceId);
    try {
      return await this.sync.reading(async () => {
        const { transport } = this;
        const expected = await this.expectedContent(invoiceId, warehouse);
        if ('status' in expected) return expected;
        const documentId = await transport.findDraftId?.(number, expected.date);
        const document = documentId ? await transport.getDocument!(documentId) : undefined;
        if (this.repo.isIikoDocumentTaken(invoiceId, documentId ?? '', number)) return { status: 'taken' };
        if (!documentId || !document || document.status === 'DELETED') return { status: 'absent' };
        const differences = documentDifferences(expected, document);
        return differences.length ? { status: 'different', warehouse, documentId, differences } : { status: 'match', warehouse, documentId };
      });
    } catch (err) {
      console.warn(`[iiko] Не удалось сверить номер черновика накладной #${invoiceId}:`, err instanceof Error ? err.message : err);
      return { status: 'unavailable', reason: IikoClient.userMessage(err) };
    }
  }

  /** The part of the invoice whose send was not confirmed. */
  private pendingWarehouse(invoiceId: number): WarehouseType {
    const { invoice, data } = this.repo.getInvoice(invoiceId)!;
    return invoice.iiko_kitchen_document || !partitionItemsByWarehouse(data.items, data.warehouse).kitchen.length ? 'household' : 'kitchen';
  }

  private pendingToken(invoiceId: number): string | undefined {
    const invoice = this.repo.getInvoice(invoiceId)?.invoice;
    if (invoice?.status !== 'needs_review' || this.sync.isInFlight(invoiceId)) return undefined;
    return invoice.iiko_attempt_token || undefined;
  }

  /** The document this part of the invoice must have become. */
  private async expectedContent(
    invoiceId: number, warehouse: WarehouseType
  ): Promise<IikoDocumentContent | { status: 'unavailable'; reason: string }> {
    const { transport } = this;
    if (!transport.getDocument || !transport.previewDraft) return unavailable('чтение документов iiko недоступно');
    const { data } = this.repo.getInvoice(invoiceId)!;
    // Without a date the draft got the day of the send, which is not stored.
    if (!normalizeInvoiceDate(data.date)) return unavailable('в накладной нет даты');
    const planned = await this.sync.planDrafts(data);
    if ('message' in planned) return unavailable(planned.message);
    const draft = planned.drafts.find(d => d.warehouse === warehouse)?.draft;
    if (!draft) return unavailable('в накладной нет строк этого склада');
    const preview = await transport.previewDraft(draft);
    if (!preview.success) return unavailable(preview.message);
    return preview.content;
  }

  private async search(invoiceId: number, warehouse: WarehouseType): Promise<DraftSearchOutcome> {
    const { transport } = this;
    if (!transport.listBotDocuments || !transport.getDocument) return unavailable('чтение документов iiko недоступно');
    const expected = await this.expectedContent(invoiceId, warehouse);
    if ('status' in expected) return expected;
    const { invoice } = this.repo.getInvoice(invoiceId)!;

    // iiko returned the number before the connection broke: no other document can be the lost one.
    const known = invoice.iiko_document_id || undefined;
    const exact: IikoDocument[] = [];
    const empty: IikoDocument[] = [];
    const different: IikoDocument[] = [];
    for (const ref of await transport.listBotDocuments(expected.date)) {
      if (known ? ref.number !== known : this.repo.isIikoDocumentTaken(invoiceId, ref.id, ref.number)) continue;
      const document = await transport.getDocument(ref.id);
      if (document.status === 'DELETED') continue;
      const sameDelivery = document.supplierId === expected.supplierId && document.date === expected.date
        && document.storageId === expected.storageId;
      if (!sameDelivery && !known) continue;
      if (sameDelivery && !document.lines.length) empty.push(document);
      else (documentDifferences(expected, document).length ? different : exact).push(document);
    }

    if (exact.length > 1) return { status: 'many', numbers: numbers(exact) };
    if (exact.length) {
      const [{ id, number, lines, status }] = exact;
      return { status: 'found', document: {
        id, number, sum: roundMoney(lines.reduce((total, line) => total + line.sum, 0)),
        lineCount: lines.length, posted: status === 'PROCESSED'
      } };
    }
    if (empty.length) return { status: 'incomplete', numbers: numbers(empty) };
    return different.length ? { status: 'different', numbers: numbers(different) } : { status: 'none' };
  }
}
