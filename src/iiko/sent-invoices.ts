import crypto from 'node:crypto';
import { InvoicesRepository, IikoDocumentRef, ProductMappingInput } from '../db/invoices.repo.js';
import { isCurrentVersion } from '../workflow/invoice-version.js';
import { InvoiceData, WarehouseType } from '../types/index.js';
import { partitionItemsByWarehouse } from '../workflow/warehouse-classifier.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';
import { hasAmountConflict, invoiceTotal, lineSum, roundMoney } from '../workflow/invoice-rules.js';
import { IikoClient } from './client.js';
import type { IikoInvoiceSync } from './invoice-sync.js';
import { IikoDocument, IikoDocumentContent, IikoDraft, IikoTransport } from './transport.js';

export type SentDocumentStatus = 'draft' | 'posted' | 'deleted' | 'missing' | 'other';

export interface SentDocumentView {
  warehouse: WarehouseType;
  number: string;
  status: SentDocumentStatus;
  sum?: number;
  lineCount?: number;
  differences: string[];
}

export interface SentCheckResult {
  success: boolean;
  message?: string;
  documents: SentDocumentView[];
  /** Every document is still a draft, so the bot may rewrite it. */
  canEdit: boolean;
  /** Send back with an update: it is refused when the documents changed in iiko since this check. */
  iikoVersion?: string;
}

export interface SentUpdateResult {
  success: boolean;
  message: string;
  stale?: boolean;
  inProgress?: boolean;
  version?: string;
  numbers?: string[];
  lineCount?: number;
  total?: number;
}

interface Located {
  warehouse: WarehouseType;
  number: string;
  document?: IikoDocument;
}

const WAREHOUSE_NAMES: Record<WarehouseType, string> = { kitchen: 'Склад Кухня', household: 'Хоз склад' };
const money = (value: number) => `${roundMoney(value).toLocaleString('ru-RU')} ₽`;
const amount = (value: number) => value.toLocaleString('ru-RU', { maximumFractionDigits: 3 });

function statusOf(document?: IikoDocument): SentDocumentStatus {
  if (!document) return 'missing';
  if (document.status === 'DRAFT') return document.editable ? 'draft' : 'other';
  if (document.status === 'PROCESSED') return 'posted';
  return document.status === 'DELETED' ? 'deleted' : 'other';
}

function hashDocuments(located: Located[]): string {
  return crypto.createHash('sha1').update(JSON.stringify(located.map(l => l.document))).digest('hex').slice(0, 16);
}

function byProduct(content: IikoDocumentContent) {
  const rows = new Map<string, { name: string; qty: number; sum: number; count: number }>();
  for (const line of content.lines) {
    const row = rows.get(line.productId) ?? { name: line.name, qty: 0, sum: 0, count: 0 };
    rows.set(line.productId, { name: row.name, qty: row.qty + line.qty, sum: row.sum + line.sum, count: row.count + 1 });
  }
  return rows;
}

/** What differs between the document iiko holds and the one the bot would write. */
export function documentDifferences(expected: IikoDocumentContent, actual: IikoDocumentContent): string[] {
  const result: string[] = [];
  const header = (label: string, inIiko: string, inBot: string) =>
    result.push(`${label}: в iiko «${inIiko || 'пусто'}», в боте «${inBot || 'пусто'}»`);
  if (expected.supplierId !== actual.supplierId) header('Поставщик', actual.supplierName, expected.supplierName);
  if (expected.date !== actual.date) header('Дата', actual.date, expected.date);
  if (expected.supplierNumber.trim() !== actual.supplierNumber.trim()) {
    header('Номер поставщика', actual.supplierNumber, expected.supplierNumber);
  }
  if (expected.storageId !== actual.storageId) header('Склад', actual.storageName, expected.storageName);

  const wanted = byProduct(expected);
  const stored = byProduct(actual);
  for (const [productId, row] of wanted) {
    const other = stored.get(productId);
    if (!other) {
      result.push(`В iiko нет строки «${row.name}»: ${amount(row.qty)} на ${money(row.sum)}`);
    } else if (Math.abs(other.qty - row.qty) > 0.001 || Math.abs(other.sum - row.sum) > 0.01 || other.count !== row.count) {
      const lines = other.count !== row.count ? ` (строк: ${other.count} вместо ${row.count})` : '';
      result.push(`«${row.name}»: в iiko ${amount(other.qty)} на ${money(other.sum)}, в боте ${amount(row.qty)} на ${money(row.sum)}${lines}`);
    }
  }
  for (const [productId, row] of stored) {
    if (!wanted.has(productId)) result.push(`Лишняя строка в iiko «${row.name}»: ${amount(row.qty)} на ${money(row.sum)}`);
  }
  return result;
}

/** Sent invoices: compare them with iiko and rewrite drafts that nobody has posted yet. */
export class SentInvoices {
  constructor(
    private repo: InvoicesRepository,
    private transport: IikoTransport,
    private sync: IikoInvoiceSync
  ) {}

  async check(invoiceId: number): Promise<SentCheckResult> {
    const failed = (message: string): SentCheckResult => ({ success: false, message, documents: [], canEdit: false });
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return failed('Накладная не найдена в базе');
    if (domain.invoice.status !== 'synced') return failed('Проверка доступна для отправленных накладных.');
    if (!this.transport.getDocument || !this.transport.previewDraft) return failed('Чтение документов iiko недоступно.');

    try {
      const located = await this.locate(invoiceId);
      const planned = await this.sync.planDrafts(domain.data);
      const documents: SentDocumentView[] = [];
      for (const { warehouse, number, document } of located) {
        const view: SentDocumentView = { warehouse, number, status: statusOf(document), differences: [] };
        documents.push(view);
        if (!document) continue;
        view.sum = roundMoney(document.lines.reduce((total, line) => total + line.sum, 0));
        view.lineCount = document.lines.length;
        if (view.status === 'deleted') continue;
        const draft = 'drafts' in planned ? planned.drafts.find(d => d.warehouse === warehouse)?.draft : undefined;
        const preview = draft ? await this.transport.previewDraft(draft) : undefined;
        if (preview?.success) view.differences = documentDifferences(preview.content, document);
        else view.differences = [`Не удалось сравнить: ${preview?.message || ('message' in planned ? planned.message : 'в боте нет строк этого склада')}`];
      }
      return {
        success: true, documents,
        canEdit: documents.length > 0 && documents.every(d => d.status === 'draft'),
        iikoVersion: hashDocuments(located)
      };
    } catch (err) {
      console.warn(`[iiko] Не удалось проверить накладную #${invoiceId}:`, err);
      return failed(`Не удалось прочитать документы iiko: ${IikoClient.userMessage(err)}.`);
    }
  }

  /** Whether a sent invoice still waits for a person to post it. Only reads iiko; throws when it does not answer. */
  async awaitsPosting(invoiceId: number): Promise<boolean> {
    if (!this.transport.getDocument) throw new Error('Чтение документов iiko недоступно');
    const documents = (await this.locate(invoiceId)).map(l => l.document);
    if (documents.some(d => d?.status === 'DRAFT')) return true;
    if (documents.length && documents.every(d => d?.status === 'PROCESSED' || d?.status === 'DELETED')) {
      this.repo.markDocumentsSettled(invoiceId);
    } else {
      console.warn(`[iiko] Напоминание: состояние документов накладной #${invoiceId} не определено`);
    }
    return false;
  }

  async update(
    invoiceId: number,
    data: InvoiceData,
    versions: { version: string; iikoVersion: string },
    mappings: ProductMappingInput[] = []
  ): Promise<SentUpdateResult> {
    const result = await this.sync.exclusive(invoiceId, () => this.updateLocked(invoiceId, data, versions, mappings));
    return result ?? { success: false, inProgress: true, message: 'Накладная уже отправляется в iiko. Дождитесь результата.' };
  }

  private async updateLocked(
    invoiceId: number,
    data: InvoiceData,
    versions: { version: string; iikoVersion: string },
    mappings: ProductMappingInput[]
  ): Promise<SentUpdateResult> {
    const refuse = (message: string, stale?: boolean): SentUpdateResult => ({ success: false, message, ...(stale ? { stale } : {}) });
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain || domain.invoice.status !== 'synced') return refuse('Изменить в iiko можно только отправленную накладную.');
    const rawJson = domain.invoice.raw_json;
    if (!isCurrentVersion(rawJson, versions.version)) return refuse('Накладная изменилась. Откройте её заново.', true);
    const { transport } = this;
    if (!transport.getDocument || !transport.previewDraft || !transport.updateDraft) return refuse('Изменение документов iiko недоступно.');

    // Without a date the client would write today's.
    if (!data.date?.trim()) return refuse('Укажите дату накладной.');
    if (!normalizeInvoiceDate(data.date)) return refuse(`Проверьте дату «${data.date}». Нужен вид ДД.ММ.ГГГГ.`);
    if (!data.items.length) return refuse('В накладной нет позиций. Удалить документ можно только в iikoWeb.');
    const badQuantity = data.items.find(item => !Number.isFinite(item.qty) || item.qty <= 0);
    if (badQuantity) return refuse(`Укажите количество больше нуля для позиции «${badQuantity.name}».`);
    const conflict = data.items.findIndex(item => hasAmountConflict(item));
    if (conflict >= 0) {
      const item = data.items[conflict];
      return refuse(`Проверьте сумму строки №${conflict + 1}. Указано ${lineSum(item)} ₽, по количеству и цене выходит ${roundMoney(item.qty * item.price)} ₽.`);
    }
    const duplicate = this.repo.findDuplicateDelivery(invoiceId, data);
    if (duplicate) return refuse(`Номер поставщика ${data.supplier_invoice_number} за эту дату уже есть в карточке №${duplicate}.`);

    let written: string[] = [];
    try {
      const located = await this.locate(invoiceId);
      const blocked = located.find(l => statusOf(l.document) !== 'draft');
      if (blocked) {
        const reason = { posted: 'уже проведён', deleted: 'удалён', missing: 'не найден' }[statusOf(blocked.document) as 'posted'] ?? 'закрыт для правок';
        return refuse(`Документ №${blocked.number} ${reason} в iiko. Изменить накладную из бота нельзя.`);
      }
      if (hashDocuments(located) !== versions.iikoVersion) {
        return refuse('Документ в iiko изменился после проверки. Проверьте его ещё раз перед изменением.', true);
      }

      const planned = await this.sync.planDrafts(data);
      if (!('drafts' in planned)) return refuse(planned.message || 'Проверьте позиции накладной.');
      const have = located.map(l => l.warehouse).sort().join();
      const want = planned.drafts.map(d => d.warehouse).sort().join();
      if (have !== want) {
        return refuse(`Нельзя менять набор складов: в iiko есть ${located.map(l => `${WAREHOUSE_NAMES[l.warehouse]} №${l.number}`).join(' и ')}. Добавить или удалить документ можно в iikoWeb.`);
      }

      // Every draft is prepared before the first write, so a bad line cannot leave one document updated.
      const jobs: Array<{ target: Located; draft: IikoDraft; content: IikoDocumentContent }> = [];
      for (const target of located) {
        const draft = planned.drafts.find(d => d.warehouse === target.warehouse)!.draft;
        const preview = await transport.previewDraft(draft);
        if (!preview.success) return refuse(preview.message);
        jobs.push({ target, draft, content: preview.content });
      }

      const partial = () => written.length ? `Черновик №${written.join(', №')} обновлён, а №` : 'Черновик №';
      for (const { target, draft } of jobs) {
        const result = await transport.updateDraft(target.document!.id, draft);
        if (!result.success) {
          return refuse(`${partial()}${target.number} не подтверждён: ${result.message || 'ошибка iiko'}. Проверьте документ и повторите: повтор не создаёт новых документов.`);
        }
        written.push(target.number);
      }

      for (const { target, content } of jobs) {
        const differences = documentDifferences(content, await transport.getDocument(target.document!.id));
        if (differences.length) {
          return refuse(`iiko сохранил №${target.number} не так, как отправлено: ${differences.join('; ')}. Проверьте документ в iikoWeb.`);
        }
      }
    } catch (err) {
      console.warn(`[iiko] Не удалось изменить накладную #${invoiceId}:`, err);
      const done = written.length ? ` Обновлены: №${written.join(', №')}.` : '';
      return refuse(`Не удалось изменить документ в iiko: ${IikoClient.userMessage(err)}.${done} Проверьте документ и повторите.`);
    }

    if (!this.repo.replaceSyncedData(invoiceId, rawJson, data, mappings)) {
      return refuse('iiko обновлён, но накладная в боте изменилась. Откройте её заново и проверьте.', true);
    }
    return {
      success: true,
      message: `Черновик в iiko обновлён: №${written.join(', №')}`,
      version: this.repo.getInvoiceVersion(invoiceId) || undefined,
      numbers: written,
      lineCount: data.items.length,
      total: invoiceTotal(data)
    };
  }

  /** The documents of a sent invoice, by stored id or, for older sends, by number. */
  private async locate(invoiceId: number): Promise<Located[]> {
    const { invoice, data } = this.repo.getInvoice(invoiceId)!;
    const kitchen = invoice.iiko_kitchen_document;
    let expected: Array<{ warehouse: WarehouseType; number: string }>;
    if (kitchen) {
      const household = invoice.iiko_document_id?.match(/Хоз: (.+)$/)?.[1];
      expected = [{ warehouse: 'kitchen', number: kitchen }, ...(household ? [{ warehouse: 'household' as const, number: household }] : [])];
    } else {
      const parts = partitionItemsByWarehouse(data.items, data.warehouse);
      const warehouse: WarehouseType = parts.household.length ? 'household' : 'kitchen';
      expected = invoice.iiko_document_id ? [{ warehouse, number: invoice.iiko_document_id }] : [];
    }

    const known = this.repo.getIikoDocuments(invoiceId);
    const located: Located[] = [];
    for (const { warehouse, number } of expected) {
      let ref: IikoDocumentRef | undefined = known.find(d => d.warehouse === warehouse && d.number === number);
      if (!ref) {
        const id = await this.transport.findDraftId?.(number, normalizeInvoiceDate(data.date) || String(invoice.created_at).slice(0, 10));
        if (id) {
          ref = { warehouse, number, documentId: id };
          this.repo.saveIikoDocument(invoiceId, ref);
        }
      }
      located.push({ warehouse, number, ...(ref ? { document: await this.transport.getDocument!(ref.documentId) } : {}) });
    }
    return located;
  }
}
