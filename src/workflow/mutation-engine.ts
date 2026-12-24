import { CommitEditOutcome, InvoicesRepository, ProductMappingInput, SupplierRuleChange } from '../db/invoices.repo.js';
import { isCurrentVersion } from './invoice-version.js';
import type { InvoiceRecognizer } from '../gemini/recognizer.js';
import {
  InvoiceData,
  InvoiceItem,
  HistoricalComparison,
  WarehouseType,
  InvoiceDomainRecord
} from '../types/index.js';
import { parseInvoiceEditText } from './edit-commands.js';
import { normalizeIikoName } from '../iiko/matcher.js';
import { InvoicePresentationAdapter } from '../presentation/telegram-adapter.js';
import {
  hasInvoiceChanged,
  invoiceTotal,
  normalizeInvoiceData,
  removeItemAt,
  removePreviousSupplierRules,
  toggleInvoiceWarehouse
} from './invoice-rules.js';

export { haveItemsChanged } from './invoice-rules.js';

export interface EditInvoiceResult {
  success: boolean;
  message: string;
  data?: InvoiceData;
  comparison?: HistoricalComparison;
  cardText?: string;
  editableText?: string;
  hasPhoto?: boolean;
}

export interface DeleteItemResult {
  success: boolean;
  removedItem?: InvoiceItem;
  data?: InvoiceData;
  comparison?: HistoricalComparison;
  cardText?: string;
  editableText?: string;
  hasPhoto?: boolean;
  error?: string;
}

export interface ToggleWarehouseResult {
  success: boolean;
  newWarehouse?: WarehouseType;
  data?: InvoiceData;
  comparison?: HistoricalComparison;
  cardText?: string;
  editableText?: string;
  hasPhoto?: boolean;
  error?: string;
}

export interface MutationEngineDeps {
  repo: InvoicesRepository;
  recognizer: Pick<InvoiceRecognizer, 'recognizeEdit' | 'recognizeVoiceEdit'>;
  presenter: InvoicePresentationAdapter;
  isSyncInProgress: (invoiceId: number) => boolean;
  hasPhoto: (domain: InvoiceDomainRecord) => boolean;
  /** Completes the lines by the rules of a supplier the user has just named; undefined when iiko lists are unavailable. */
  refillForSupplier?: (invoiceId: number, next: InvoiceData, previousSupplier: string) => Promise<InvoiceData | undefined>;
}

/**
 * What an edit strategy decided: either the next InvoiceData (plus a user-facing
 * message), or a rejection that leaves the invoice untouched.
 */
type EditDecision<Extra = object> =
  | ({ ok: true; next: InvoiceData; message: string; mappings?: ProductMappingInput[]; supplierRule?: SupplierRuleChange } & Extra)
  | { ok: false; message: string };

type Committed<Extra = object> = {
  success: true;
  message: string;
  data: InvoiceData;
  comparison: HistoricalComparison;
  cardText: string;
  editableText: string;
  hasPhoto: boolean;
} & Extra;

type Failed = { success: false; message: string };

const BLOCK_MESSAGES: Record<Exclude<CommitEditOutcome, { ok: true }>['reason'], string> = {
  not_found: 'Накладная не найдена в базе',
  synced: 'Накладная уже была создана в iiko и не может быть изменена.',
  rejected: 'Накладная отклонена. Редактирование недоступно.',
  needs_review: 'Накладная ждёт проверки в iikoWeb. Редактирование пока недоступно.',
  partially_synced: 'Черновик кухни уже создан в iiko. Откройте редактор хозсклада из карточки.',
  invalid_household: 'Оставьте хотя бы одну позицию хозсклада с корректной суммой. Строки кухни уже отправлены.',
  no_snapshot: 'Нет предыдущих сохраненных правок для отмены.',
  write_failed: 'Не удалось сохранить изменения в базе',
  stale: 'Накладная изменилась, пока обрабатывалась правка. Посмотрите актуальную карточку и повторите правку.'
};

const SYNC_IN_PROGRESS = 'Накладная сейчас отправляется в iiko. Изменения заблокированы.';

/**
 * Edit pipeline for invoices. Every way of changing an invoice — text command,
 * hybrid/AI text, voice, Mini App editor, line delete, warehouse toggle, undo —
 * goes through one `commit`: sync-lock check → strategy → normalize →
 * atomic snapshot + write (InvoicesRepository.commitEdit) → comparison + card.
 */
export class InvoiceMutationEngine {
  constructor(private deps: MutationEngineDeps) {}

  /**
   * Mini App / structured editor: replace the invoice with `data` and remember the
   * chosen product mappings in the same transaction.
   */
  public applyData(invoiceId: number, data: InvoiceData, mappings: ProductMappingInput[] = []): EditInvoiceResult {
    return this.commitSync(invoiceId, () => ({ ok: true, next: data, mappings, message: 'Накладная успешно обновлена' }));
  }

  public applyCatalogEdit(invoiceId: number, version: string, data: InvoiceData, message: string, supplierRule?: SupplierRuleChange): EditInvoiceResult {
    const current = this.loadEditable(invoiceId);
    if ('success' in current) return current;
    if (!isCurrentVersion(current.invoice.raw_json, version)) return { success: false, message: BLOCK_MESSAGES.stale };
    return this.persist(invoiceId, current, { ok: true, next: data, message, supplierRule });
  }

  public applyHouseholdData(
    invoiceId: number, version: string, items: InvoiceItem[], mappings: ProductMappingInput[]
  ): Committed<{ version: string }> | (Failed & { stale?: boolean }) {
    if (this.deps.isSyncInProgress(invoiceId)) return { success: false, message: SYNC_IN_PROGRESS };
    const outcome = this.deps.repo.replaceUnsentHousehold(invoiceId, version, items, mappings);
    if (!outcome.ok) return { success: false, message: BLOCK_MESSAGES[outcome.reason], stale: outcome.reason === 'stale' };
    return this.finish(invoiceId, outcome, 'Позиции хозсклада сохранены', { version: outcome.version });
  }

  /** Deterministic regex/text command edit. */
  public applyText(invoiceId: number, text: string): EditInvoiceResult {
    return this.commitSync(invoiceId, current => {
      const res = parseInvoiceEditText(text, current);
      return res.success && res.data
        ? { ok: true, next: res.data, message: res.message }
        : { ok: false, message: res.message };
    });
  }

  /** Regex command first; if it is not a command, ask the recognizer to interpret free text. */
  public async applyHybrid(invoiceId: number, text: string): Promise<EditInvoiceResult> {
    return this.commit(invoiceId, async current => {
      const regexRes = parseInvoiceEditText(text, current);
      if (regexRes.success && regexRes.data) {
        return { ok: true, next: regexRes.data, message: regexRes.message };
      }
      if (regexRes.isDeterministicError) {
        return { ok: false, message: regexRes.message };
      }
      try {
        const aiRes = await this.deps.recognizer.recognizeEdit(current, text);
        return requireChange(current, keepAutofill(current, aiRes.data), {
          message: `🤖 ${aiRes.summary || 'Правка применена через ИИ'}`,
          noChange: aiRes.summary
            ? `ИИ: ${aiRes.summary}\n(Изменения не применились к накладной)`
            : 'Не удалось распознать изменения в тексте. Попробуйте написать точнее.'
        });
      } catch {
        return { ok: false, message: regexRes.message || 'Не удалось распознать формат правки.' };
      }
    });
  }

  /** Voice edit transcribed and interpreted by the recognizer. */
  public async applyVoice(invoiceId: number, audioBuffer: Buffer, mimeType = 'audio/ogg'): Promise<EditInvoiceResult> {
    return this.commit(invoiceId, async current => {
      try {
        const aiRes = await this.deps.recognizer.recognizeVoiceEdit(current, audioBuffer, mimeType);
        return requireChange(current, keepAutofill(current, aiRes.data), {
          message: `🎙 ${aiRes.summary}`,
          noChange: aiRes.summary
            ? `Голос: ${aiRes.summary}\n(Изменения не применились к накладной)`
            : 'Не удалось распознать изменения в голосовом сообщении. Попробуйте наговорить точнее.'
        });
      } catch (err: any) {
        return { ok: false, message: `Не удалось распознать голосовую правку: ${err.message}` };
      }
    });
  }

  public deleteItem(invoiceId: number, itemIndex: number): DeleteItemResult {
    const res = this.commitSync<{ removedItem: InvoiceItem }>(invoiceId, current => {
      const removed = removeItemAt(current, itemIndex);
      return removed
        ? { ok: true, next: removed.data, removedItem: removed.removedItem, message: 'Позиция удалена' }
        : { ok: false, message: 'Некорректный индекс позиции' };
    });
    return asErrorResult(res);
  }

  public toggleWarehouse(invoiceId: number, target?: WarehouseType): ToggleWarehouseResult {
    const res = this.commitSync<{ newWarehouse: WarehouseType }>(invoiceId, current => {
      const toggled = toggleInvoiceWarehouse(current, target);
      return { ok: true, next: toggled.data, newWarehouse: toggled.warehouse, message: 'Склад переключён' };
    });
    return asErrorResult(res);
  }

  /** Rolls back to the most recent snapshot (pop + write in one transaction). */
  public undo(invoiceId: number): EditInvoiceResult {
    if (this.deps.isSyncInProgress(invoiceId)) return { success: false, message: SYNC_IN_PROGRESS };
    const photo = this.deps.repo.getRecognitionSource(invoiceId);
    const outcome = this.deps.repo.undoLastEdit(invoiceId, data => normalizeInvoiceData(data, photo ? data : undefined));
    if (!outcome.ok && outcome.reason === 'write_failed') {
      return { success: false, message: 'Не удалось восстановить накладную в базе.' };
    }
    return this.finish(invoiceId, outcome, '↩️ Предыдущая правка отменена, данные возвращены!', {});
  }

  // ---------------------------------------------------------------------------

  private async commit<Extra extends object = object>(
    invoiceId: number,
    decide: (current: InvoiceData) => Promise<EditDecision<Extra>>
  ): Promise<Committed<Extra> | Failed> {
    const current = this.loadEditable(invoiceId);
    if ('success' in current) return current;
    const decision = await decide(current.data);
    if (decision.ok && normalizeIikoName(decision.next.supplier) !== normalizeIikoName(current.data.supplier)) {
      decision.next = await this.deps.refillForSupplier?.(invoiceId, decision.next, current.data.supplier) ?? decision.next;
    }
    return this.persist(invoiceId, current, decision);
  }

  private commitSync<Extra extends object = object>(
    invoiceId: number,
    decide: (current: InvoiceData) => EditDecision<Extra>
  ): Committed<Extra> | Failed {
    const current = this.loadEditable(invoiceId);
    if ('success' in current) return current;
    return this.persist(invoiceId, current, decide(current.data));
  }

  private loadEditable(invoiceId: number): InvoiceDomainRecord | Failed {
    if (this.deps.isSyncInProgress(invoiceId)) return { success: false, message: SYNC_IN_PROGRESS };
    const domain = this.deps.repo.getInvoice(invoiceId);
    if (!domain) return { success: false, message: BLOCK_MESSAGES.not_found };
    if (domain.invoice.status === 'synced' || domain.invoice.status === 'rejected' || domain.invoice.status === 'needs_review') {
      return { success: false, message: BLOCK_MESSAGES[domain.invoice.status] };
    }
    if (domain.invoice.iiko_kitchen_document) return { success: false, message: BLOCK_MESSAGES.partially_synced };
    return domain;
  }

  private persist<Extra extends object>(
    invoiceId: number,
    current: InvoiceDomainRecord,
    decision: EditDecision<Extra>
  ): Committed<Extra> | Failed {
    if (!decision.ok) return { success: false, message: decision.message };
    // A long AI call may have overlapped with a sync that started meanwhile.
    if (this.deps.isSyncInProgress(invoiceId)) return { success: false, message: SYNC_IN_PROGRESS };

    const { ok: _ok, next, message, mappings, supplierRule, ...extra } = decision;
    const photo = this.deps.repo.getRecognitionSource(invoiceId);
    // Editors and the model do not send the blank paper lines back.
    const complete = { ...removePreviousSupplierRules(next, current.data.supplier), blank_items: current.data.blank_items };
    const normalized = normalizeInvoiceData(complete, photo ? current.data : undefined);
    if (!Number.isFinite(invoiceTotal(normalized))) {
      return { success: false, message: 'Сумма позиций слишком велика. Проверьте количество и цены.' };
    }

    // A repeated or no-op save must not grow the undo stack or rewrite the invoice.
    const unchanged = !hasInvoiceChanged(current.data, normalized);
    if (unchanged && !supplierRule) {
      for (const m of mappings || []) {
        this.deps.repo.saveProductMapping(m.rawName, m.iikoProductName, m.iikoProductId);
      }
      return this.finish(invoiceId, { ok: true, data: current.data }, message, extra as unknown as Extra, current);
    }

    // Optimistic check: a concurrent edit during a long AI call must not be overwritten.
    const outcome = this.deps.repo.commitEdit(invoiceId, current.data, unchanged ? current.data : normalized, {
      mappings,
      supplierRule,
      unchanged,
      expectedRawJson: current.invoice.raw_json ?? null
    });
    return this.finish(invoiceId, outcome, message, extra as unknown as Extra, current);
  }

  private finish<Extra extends object>(
    invoiceId: number,
    outcome: CommitEditOutcome,
    message: string,
    extra: Extra,
    known?: InvoiceDomainRecord
  ): Committed<Extra> | Failed {
    if (!outcome.ok) return { success: false, message: BLOCK_MESSAGES[outcome.reason] };
    const data = outcome.data;
    const domain = known || this.deps.repo.getInvoice(invoiceId);
    const comparison = this.deps.repo.compareWithHistory(data, 'beyni', invoiceId);
    return {
      success: true,
      message,
      data,
      comparison,
      cardText: this.deps.presenter.formatCard(invoiceId, data, comparison),
      editableText: this.deps.presenter.formatEditable(data),
      hasPhoto: domain ? this.deps.hasPhoto(domain) : false,
      ...extra
    };
  }
}

/** The model returns only visible fields, so products, packages and review marks of untouched lines are carried over. */
function keepAutofill(current: InvoiceData, next: InvoiceData): InvoiceData {
  return {
    ...next,
    ...(next.supplier === current.supplier && current.supplier_guess ? { supplier_guess: current.supplier_guess } : {}),
    items: next.items.map(item => {
      const old = current.items.filter(row => row.name === item.name && row.qty === item.qty && row.unit === item.unit);
      if (old.length !== 1 || item.iiko_product_id) return item;
      const { iiko_product_id, iiko_product_name, iiko_mapping_scope, package_conversion, package_options } = old[0];
      return { ...item, iiko_product_id, iiko_product_name, iiko_mapping_scope, package_conversion, package_options };
    })
  };
}

function requireChange(
  current: InvoiceData,
  proposed: InvoiceData,
  texts: { message: string; noChange: string }
): EditDecision {
  return hasInvoiceChanged(current, normalizeInvoiceData(proposed))
    ? { ok: true, next: proposed, message: texts.message }
    : { ok: false, message: texts.noChange };
}

/** Delete/toggle results historically report failures in `error`, not `message`. */
function asErrorResult<Extra extends object>(res: Committed<Extra> | Failed) {
  if (!res.success) return { success: false as const, error: res.message };
  const { message: _message, ...rest } = res;
  return rest;
}
