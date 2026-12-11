import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { InvoicesRepository, ProductMappingInput, SaveInvoiceMeta, invoiceVersion } from '../db/invoices.repo.js';
import { GeminiInvoiceRecognizer, InvoiceRecognizer, RecognizerProgress } from '../gemini/recognizer.js';
import { IikoClient } from '../iiko/client.js';
import { InMemoryIikoTransport, IikoTransport } from '../iiko/transport.js';
import { formatSplitDocumentLabel, IikoInvoiceSync, isLocalStandInId, NomenclatureItemAnalysis, SyncInvoiceResult } from '../iiko/invoice-sync.js';
import { CatalogProduct, findUniqueIikoName, ItemMatchAnalysis, ProductCatalogMatcher } from '../iiko/matcher.js';
import {
  InvoiceData,
  InvoiceDataSchema,
  HistoricalComparison,
  InvoiceDomainRecord,
  InvoiceStatus
} from '../types/index.js';
import { InvoiceMutationEngine } from './mutation-engine.js';
import type { EditInvoiceResult, DeleteItemResult, ToggleWarehouseResult } from './mutation-engine.js';
import { applyCaptionOverrides, parseCaptionOverrides } from './edit-commands.js';
import { HOUSEHOLD_KEYWORD_ROOTS, partitionItemsByWarehouse } from './warehouse-classifier.js';
import {
  InvoicePresentationAdapter,
  TelegramPresentationAdapter
} from '../presentation/telegram-adapter.js';

export type { EditInvoiceResult, DeleteItemResult, ToggleWarehouseResult, SyncInvoiceResult };

export interface InvoiceWorkflowDeps {
  repo?: InvoicesRepository;
  recognizer?: InvoiceRecognizer;
  /** iiko adapter. Defaults to IikoClient when credentials are set, otherwise a demo in-memory transport. */
  iiko?: IikoTransport;
  presenter?: InvoicePresentationAdapter;
  photosDir?: string;
}

export interface ProcessInvoiceResult {
  invoiceId: number;
  data: InvoiceData;
  comparison: HistoricalComparison;
  cardText: string;
  localPhotoPath?: string;
  hasPhoto: boolean;
  version?: string;
}

export interface InvoiceCard {
  domain: InvoiceDomainRecord;
  comparison: HistoricalComparison;
  cardText: string;
  editableText: string;
  hasPhoto: boolean;
}

/** Reference data the Mini App editor needs for autocomplete and matching. */
export interface EditorReferences {
  catalogProducts: CatalogProduct[];
  knownItems: string[];
  suppliers: string[];
  mappings: ReturnType<InvoicesRepository['getAllProductMappings']>;
  /** The server's household keyword roots, so the editor classifies renamed lines by the same rule. */
  householdRoots: readonly string[];
  /** ISO timestamp when iiko reference lists were last fetched from iikoWeb (if cached). */
  referencesUpdatedAt?: string;
  /** True when an awaited refresh encountered an error (previous cached lists may still be returned). */
  refreshFailed?: boolean;
}

/** Everything the Mini App editor shows for one invoice. */
export interface EditorInvoice {
  invoiceId: number;
  status: InvoiceStatus;
  iikoDocument?: string;
  iikoKitchenDocument?: string;
  householdOnly?: boolean;
  data: InvoiceData;
  comparison: HistoricalComparison;
  recentInvoices: ReturnType<InvoicesRepository['getRecentInvoicesWithData']>;
  householdRoots: readonly string[];
  hasPhoto: boolean;
  /** Send back on save: a save based on an outdated version is refused. */
  version: string;
}

export interface EditorView extends EditorInvoice, EditorReferences {
  matcherAnalysis: { items: NomenclatureItemAnalysis[]; hasUnmatched: boolean };
}

export type EditorSaveResult =
  | (EditInvoiceResult & { success: true; version: string })
  | { success: false; message: string; errors?: unknown; stale?: boolean; notFound?: boolean };

/** Read-only reporting the bot shows (/stats, /export, model usage). */
export type InvoiceReports = Pick<
  InvoicesRepository,
  'getDailyStats' | 'getRecentInvoices' | 'getInvoiceWorkList' | 'exportCsv' | 'getModelStats'
>;

/**
 * Invoice lifecycle, organized by scenario:
 *  - intake: processPhotoInvoice / processVoiceInvoice
 *  - edits: all go through InvoiceMutationEngine (one atomic commit path)
 *  - Mini App: editorView / editorReferences / saveFromEditor / matchItem
 *  - iiko: confirmAndSync (IikoInvoiceSync behind an IikoTransport seam)
 *  - cards and reports for the bot
 */
export class InvoiceWorkflow {
  private repo: InvoicesRepository;
  private recognizer: InvoiceRecognizer;
  private iikoSync: IikoInvoiceSync;
  private mutationEngine: InvoiceMutationEngine;
  private presenter: InvoicePresentationAdapter;
  private photosDir: string;

  constructor(deps: InvoiceWorkflowDeps = {}) {
    this.repo = deps.repo || new InvoicesRepository();
    this.recognizer = deps.recognizer || new GeminiInvoiceRecognizer();
    this.photosDir = deps.photosDir || path.resolve(path.dirname(config.db.path), 'photos');
    this.presenter = deps.presenter || new TelegramPresentationAdapter();
    this.iikoSync = new IikoInvoiceSync(deps.iiko || defaultIikoTransport(), this.repo);

    this.mutationEngine = new InvoiceMutationEngine({
      repo: this.repo,
      recognizer: this.recognizer,
      presenter: this.presenter,
      isSyncInProgress: (id: number) => this.isSyncInProgress(id),
      hasPhoto: domain => this.hasPhoto(domain)
    });

    if (!fs.existsSync(this.photosDir)) {
      try {
        fs.mkdirSync(this.photosDir, { recursive: true });
      } catch {
        // ignore if already exists or read-only
      }
    }
  }

  get reports(): InvoiceReports {
    return this.repo;
  }

  get telegramIntake(): Pick<InvoicesRepository, 'addTelegramInvoiceInput' | 'getTelegramInvoiceInput'
    | 'getPendingTelegramInvoiceInputs' | 'removePendingTelegramInvoiceInput' | 'markTelegramInvoiceInputFailed'> {
    return this.repo;
  }

  isSyncInProgress(invoiceId: number): boolean {
    return this.iikoSync.isInFlight(invoiceId);
  }

  // --- Intake ----------------------------------------------------------------

  async processPhotoInvoice(input: {
    photoBuffer: Buffer;
    userId?: number;
    chatId?: number;
    messageId?: number;
    photoFileId?: string;
    caption?: string;
    onProgress?: (progress: RecognizerProgress) => void;
  }): Promise<ProcessInvoiceResult> {
    const data = await this.recognizer.recognize(input.photoBuffer, {
      knownItemsWithUnits: this.repo.getKnownItemsWithUnits(60),
      knownSuppliers: this.repo.getKnownSuppliers(30),
      recognitionCorrections: this.repo.getRecognitionCorrections(),
      userHint: input.caption?.trim(),
      onProgress: input.onProgress
    });
    const recognitionSource = {
      date: data.date,
      supplier: data.supplier,
      warehouse: data.warehouse,
      total_written: data.total_written,
      items: data.items.map(({ name, qty, price, unit, sum, warehouse }) => ({ name, qty, price, unit, sum, warehouse }))
    };
    applyCaptionOverrides(data, parseCaptionOverrides(input.caption));

    const { invoiceId, comparison } = await this.ingest(data, {
      userId: input.userId,
      chatId: input.chatId,
      messageId: input.messageId,
      photoFileId: input.photoFileId,
      recognitionSource
    });

    let localPhotoPath: string | undefined;
    try {
      localPhotoPath = path.resolve(this.photosDir, `${invoiceId}.jpg`);
      fs.writeFileSync(localPhotoPath, input.photoBuffer);
      this.repo.updateLocalPhotoPath(invoiceId, localPhotoPath);
    } catch (err) {
      console.warn('[Workflow] Не удалось сохранить локальное фото:', err);
      localPhotoPath = undefined;
    }

    return {
      invoiceId,
      data,
      comparison,
      cardText: this.presenter.formatCard(invoiceId, data, comparison),
      localPhotoPath,
      hasPhoto: true,
      version: invoiceVersion(JSON.stringify(data))
    };
  }

  async processVoiceInvoice(input: {
    audioBuffer: Buffer;
    mimeType?: string;
    userId?: number;
    chatId?: number;
    messageId?: number;
    userHint?: string;
    onProgress?: (progress: RecognizerProgress) => void;
  }): Promise<ProcessInvoiceResult> {
    const data = await this.recognizer.recognizeVoice(input.audioBuffer, input.mimeType || 'audio/ogg', {
      knownItemsWithUnits: this.repo.getKnownItemsWithUnits(60),
      knownSuppliers: this.repo.getKnownSuppliers(30),
      userHint: input.userHint?.trim(),
      onProgress: input.onProgress
    });

    const { invoiceId, comparison } = await this.ingest(data, {
      userId: input.userId, chatId: input.chatId, messageId: input.messageId
    });

    return {
      invoiceId,
      data,
      comparison,
      cardText: this.presenter.formatVoiceCard(invoiceId, data, comparison),
      hasPhoto: false,
      version: invoiceVersion(JSON.stringify(data))
    };
  }

  /** Pre-fills confident catalog matches, compares with history and stores a new pending invoice. */
  private async ingest(
    data: InvoiceData,
    meta: SaveInvoiceMeta
  ): Promise<{ invoiceId: number; comparison: HistoricalComparison }> {
    await this.prefillCatalogMatches(data);
    const comparison = this.repo.compareWithHistory(data);
    const { invoiceId } = this.repo.saveInvoice(data, { ...meta, modelUsed: data.model_used });
    return { invoiceId, comparison };
  }

  private async prefillCatalogMatches(data: InvoiceData): Promise<void> {
    // Keep an unavailable iiko instance from holding up the recognized invoice.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<{ products: CatalogProduct[]; suppliers: Array<{ name: string }> }>(
      resolve => { timer = setTimeout(() => resolve({ products: [], suppliers: [] }), 5000); }
    );
    try {
      const { products, suppliers } = await Promise.race([
        this.iikoSync.getReferences(),
        deadline
      ]);
      const supplier = findUniqueIikoName(suppliers, data.supplier || '');
      if (supplier) data.supplier = supplier.name;
      if (products.length === 0) return;
      const matcher = new ProductCatalogMatcher(products, this.repo);
      for (const item of data.items) {
        if (item.iiko_product_name && !isLocalStandInId(item.iiko_product_id)) continue;
        const analysis = matcher.analyzeItem(item.name, item.unit, undefined, false);
        if (analysis.status === 'matched' && analysis.match) {
          item.iiko_product_name = analysis.match.product.name;
          item.iiko_product_id = analysis.match.product.id;
        }
      }
    } catch {
      // Non-blocking: the invoice is still saved without pre-filled matches
    } finally {
      clearTimeout(timer);
    }
  }

  // --- Edits -----------------------------------------------------------------

  toggleWarehouse(invoiceId: number): ToggleWarehouseResult {
    return this.mutationEngine.toggleWarehouse(invoiceId);
  }

  applyTextEdit(invoiceId: number, text: string): EditInvoiceResult {
    return this.mutationEngine.applyText(invoiceId, text);
  }

  applyDataEdit(invoiceId: number, data: InvoiceData, mappings?: ProductMappingInput[]): EditInvoiceResult {
    return this.mutationEngine.applyData(invoiceId, data, mappings);
  }

  async applyHybridEdit(invoiceId: number, text: string): Promise<EditInvoiceResult> {
    return this.mutationEngine.applyHybrid(invoiceId, text);
  }

  async applyVoiceEdit(invoiceId: number, audioBuffer: Buffer, mimeType = 'audio/ogg'): Promise<EditInvoiceResult> {
    return this.mutationEngine.applyVoice(invoiceId, audioBuffer, mimeType);
  }

  deleteItem(invoiceId: number, itemIndex: number): DeleteItemResult {
    return this.mutationEngine.deleteItem(invoiceId, itemIndex);
  }

  undoEdit(invoiceId: number): EditInvoiceResult {
    return this.mutationEngine.undo(invoiceId);
  }

  canUndo(invoiceId: number): boolean {
    return this.repo.hasSnapshot(invoiceId);
  }

  // --- Mini App --------------------------------------------------------------

  /**
   * Saves what the Mini App editor sent: `{ data, mappings? }` (or bare InvoiceData).
   * Validates, then writes data + mappings in one transaction. When no explicit
   * mappings are sent, every line's chosen iiko product is remembered.
   */
  saveFromEditor(invoiceId: number, payload: unknown): EditorSaveResult {
    const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const parsed = InvoiceDataSchema.safeParse(body.data ?? body);
    if (!parsed.success) {
      return { success: false, message: 'Ошибка валидации полей накладной', errors: parsed.error.format() };
    }

    const mappings: ProductMappingInput[] = Array.isArray(body.mappings)
      ? body.mappings
          .filter((m: any) => m && m.rawName && m.iikoProductName)
          .map((m: any) => ({ rawName: String(m.rawName), iikoProductName: String(m.iikoProductName), iikoProductId: m.iikoProductId ? String(m.iikoProductId) : undefined }))
      : parsed.data.items
          .filter(it => it.name && it.iiko_product_name)
          .map(it => ({ rawName: it.name, iikoProductName: it.iiko_product_name!, iikoProductId: it.iiko_product_id }));

    // Version check and write run synchronously (no await in between), so nothing can slip in.
    const current = this.repo.getInvoice(invoiceId);
    if (!current) return { success: false, notFound: true, message: 'Накладная не найдена в базе' };
    const currentVersion = invoiceVersion(current.invoice.raw_json);
    if (typeof body.version === 'string' && body.version !== currentVersion) {
      return {
        success: false,
        stale: true,
        message: 'Накладную изменили, пока был открыт редактор (в чате или в другом окне). Закройте и откройте редактор заново, чтобы не затереть эти правки.'
      };
    }

    const householdOnly = current.invoice.status === 'confirmed' && Boolean(current.invoice.iiko_kitchen_document);
    if (householdOnly && typeof body.version !== 'string') {
      return { success: false, stale: true, message: 'Откройте актуальную версию редактора хозсклада.' };
    }
    const res = householdOnly
      ? this.mutationEngine.applyHouseholdData(invoiceId, currentVersion, parsed.data.items, mappings)
      : this.mutationEngine.applyData(invoiceId, parsed.data, mappings);
    if (!res.success) return { success: false, message: res.message, ...('stale' in res && res.stale ? { stale: true } : {}) };
    return {
      ...res,
      success: true,
      data: householdOnly && res.data ? this.householdEditorData(res.data) : res.data,
      version: 'version' in res && typeof res.version === 'string' ? res.version : this.repo.getInvoiceVersion(invoiceId) || ''
    };
  }

  async editorReferences(
    knownItemsLimit = 80,
    options?: { forceRefresh?: boolean; waitForRefresh?: boolean }
  ): Promise<EditorReferences> {
    const { products: catalogProducts, suppliers, updatedAt, refreshFailed } = await this.iikoSync.getReferences(options);
    return {
      catalogProducts,
      knownItems: this.repo.getKnownItems(knownItemsLimit),
      suppliers: suppliers.map(supplier => supplier.name),
      mappings: this.repo.getAllProductMappings(),
      householdRoots: HOUSEHOLD_KEYWORD_ROOTS,
      ...(updatedAt ? { referencesUpdatedAt: updatedAt } : {}),
      ...(refreshFailed ? { refreshFailed: true } : {})
    };
  }

  /** Loads saved invoice data without contacting iiko. */
  editorInvoice(invoiceId: number | 'latest'): EditorInvoice | null {
    const id = invoiceId === 'latest'
      ? (this.repo.getLatestInvoice('pending') || this.repo.getLatestInvoice())?.invoice.id
      : invoiceId;
    if (!id) return null;
    const domain = this.repo.getInvoice(id);
    if (!domain) return null;
    const { invoice, data } = domain;
    const householdOnly = invoice.status === 'confirmed' && Boolean(invoice.iiko_kitchen_document)
      && partitionItemsByWarehouse(data.items, data.warehouse).isMixed;

    return {
      invoiceId: id,
      status: invoice.status,
      iikoDocument: invoice.iiko_document_id || undefined,
      iikoKitchenDocument: invoice.status !== 'synced' ? invoice.iiko_kitchen_document || undefined : undefined,
      ...(householdOnly ? { householdOnly: true } : {}),
      data: householdOnly ? this.householdEditorData(data) : data,
      comparison: this.repo.compareWithHistory(data, 'beyni', id),
      recentInvoices: this.repo.getRecentInvoicesWithData(15),
      householdRoots: HOUSEHOLD_KEYWORD_ROOTS,
      hasPhoto: this.hasPhoto(domain),
      version: invoiceVersion(domain.invoice.raw_json)
    };
  }

  private householdEditorData(data: InvoiceData): InvoiceData {
    const { household } = partitionItemsByWarehouse(data.items, data.warehouse);
    return { ...data, warehouse: 'household', total_written: null, items: household };
  }

  async editorView(invoiceId: number | 'latest'): Promise<EditorView | null> {
    const invoice = this.editorInvoice(invoiceId);
    if (!invoice) return null;
    const refs = await this.editorReferences();
    const { items, hasUnmatched } = this.iikoSync.analyzeNomenclature(invoice.data.items, refs.catalogProducts);
    return { ...invoice, ...refs, matcherAnalysis: { items, hasUnmatched } };
  }

  async matchItem(name: string, unit?: string, explicit?: string, explicitId?: string): Promise<ItemMatchAnalysis> {
    const matcher = new ProductCatalogMatcher(await this.iikoSync.getProducts(), this.repo);
    return matcher.analyzeItem(name, unit, explicit, true, explicitId);
  }

  saveProductMapping(rawName: string, iikoProductName: string, iikoProductId?: string): void {
    this.repo.saveProductMapping(rawName, iikoProductName, iikoProductId);
  }

  getRecentInvoicesWithData(limit = 10) {
    return this.repo.getRecentInvoicesWithData(limit);
  }

  // --- iiko ------------------------------------------------------------------

  confirmAndSync(invoiceId: number, version?: string): Promise<SyncInvoiceResult> {
    return this.iikoSync.sync(invoiceId, version);
  }

  allowIikoRetry(invoiceId: number, token: string): boolean {
    return !this.isSyncInProgress(invoiceId) && this.repo.allowIikoRetry(invoiceId, token);
  }

  confirmIikoDraftFound(invoiceId: number, token: string, documentNumber: string): boolean {
    if (this.isSyncInProgress(invoiceId)) return false;
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return false;
    const kitchen = domain.invoice.iiko_kitchen_document;
    const isMixed = partitionItemsByWarehouse(domain.data.items, domain.data.warehouse).isMixed;
    return this.repo.confirmIikoDraftFound(invoiceId, token, documentNumber, {
      kitchenOnly: isMixed && !kitchen,
      documentLabel: kitchen ? formatSplitDocumentLabel(kitchen, documentNumber) : undefined
    });
  }

  rejectInvoice(invoiceId: number): { success: boolean; error?: string } {
    if (this.isSyncInProgress(invoiceId)) {
      return { success: false, error: 'Накладная сейчас отправляется в iiko. Отклонение заблокировано.' };
    }
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return { success: false, error: 'Накладная не найдена' };
    if (domain.invoice.status === 'synced') {
      return { success: false, error: 'Накладная уже была создана в iiko и не может быть отклонена.' };
    }
    if (domain.invoice.status === 'needs_review') {
      return { success: false, error: 'Накладная ждёт проверки в iikoWeb. Отклонение пока недоступно.' };
    }
    if (domain.invoice.iiko_kitchen_document) {
      return { success: false, error: 'Черновик кухни уже создан в iiko. Продолжите отправку хозсклада из карточки.' };
    }
    return { success: this.repo.updateInvoiceStatus(invoiceId, 'rejected') };
  }

  // --- Cards, photos, sessions -----------------------------------------------

  getInvoiceCard(invoiceId: number): InvoiceCard | null {
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return null;
    const comparison = this.repo.compareWithHistory(domain.data, 'beyni', invoiceId);
    return {
      domain,
      comparison,
      cardText: this.presenter.formatCard(invoiceId, domain.data, comparison),
      editableText: this.presenter.formatEditable(domain.data),
      hasPhoto: this.hasPhoto(domain)
    };
  }

  getPhotoPath(invoiceId: number): string | null {
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain?.invoice.local_photo_path && !domain?.invoice.photo_file_id) return null;
    if (domain.invoice.local_photo_path && fs.existsSync(domain.invoice.local_photo_path)) {
      return domain.invoice.local_photo_path;
    }
    const p = path.resolve(this.photosDir, `${invoiceId}.jpg`);
    return fs.existsSync(p) ? p : null;
  }

  getPhotoFileId(invoiceId: number): string | null {
    return this.repo.getInvoice(invoiceId)?.invoice.photo_file_id || null;
  }

  private hasPhoto(domain: InvoiceDomainRecord): boolean {
    return Boolean(domain.invoice.photo_file_id || this.getPhotoPath(domain.invoice.id));
  }

  saveEditSession(userId: number, session: {
    invoiceId: number;
    cardMessageId: number;
    chatId: number;
    editPromptMessageId?: number;
  }): void {
    this.repo.saveEditSession(userId, session);
  }

  getEditSession(userId: number) {
    return this.repo.getEditSession(userId);
  }

  deleteEditSession(userId: number): boolean {
    return this.repo.deleteEditSession(userId);
  }

  /**
   * Replies target the referenced card or edit prompt. A session is only a fallback in its own chat.
   */
  resolveEditTarget(input: {
    userId: number;
    chatId: number;
    replyTo?: { messageId: number; text?: string };
  }): number | null {
    if (input.replyTo) {
      const byCard = this.repo.findInvoiceIdByCardMessage(input.chatId, input.replyTo.messageId);
      if (byCard) return byCard;

      const match = input.replyTo.text?.match(/накладн(?:ая|ой) #(\d+)/i);
      const invoice = match ? this.repo.getInvoice(Number(match[1]))?.invoice : undefined;
      if (invoice && (!invoice.telegram_chat_id || invoice.telegram_chat_id === input.chatId)) return invoice.id;
    }

    const session = this.repo.getEditSession(input.userId);
    return session?.chatId === input.chatId ? session.invoiceId : null;
  }

  updateInvoiceTelegramMessage(invoiceId: number, chatId: number, cardMessageId: number): boolean {
    return this.repo.updateInvoiceTelegramMessage(invoiceId, chatId, cardMessageId);
  }

  findInvoiceByTelegramInput(chatId: number, messageId: number) {
    return this.repo.findInvoiceByTelegramInput(chatId, messageId);
  }

  getInvoiceVersion(invoiceId: number): string | null {
    return this.repo.getInvoiceVersion(invoiceId);
  }

  getLatestInvoice(status?: InvoiceStatus): InvoiceDomainRecord | null {
    return this.repo.getLatestInvoice(status);
  }
}

function defaultIikoTransport(): IikoTransport {
  const client = new IikoClient();
  return client.isConfigured() ? client : new InMemoryIikoTransport({ demo: true });
}
