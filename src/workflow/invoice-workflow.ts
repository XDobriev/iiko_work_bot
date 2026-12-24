import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { InvoicesRepository, ProductMappingInput, RecognitionSource, ReminderInvoice, SaveInvoiceMeta, SupplierItemKey, SupplierItemRule } from '../db/invoices.repo.js';
import { invoiceVersion, isCurrentVersion } from './invoice-version.js';
import { GeminiInvoiceRecognizer, InvoiceRecognizer, RecognizerProgress } from '../gemini/recognizer.js';
import { IikoClient } from '../iiko/client.js';
import { InMemoryIikoTransport, IikoTransport } from '../iiko/transport.js';
import { formatSplitDocumentLabel, IikoInvoiceSync, isLocalStandInId, NomenclatureItemAnalysis, SyncInvoiceResult } from '../iiko/invoice-sync.js';
import { CatalogProduct, convertMetricAmount, findUniqueIikoName, getUnitCategory, ItemMatchAnalysis, metricUnitFactor, normalizeIikoName, ProductCatalogMatcher } from '../iiko/matcher.js';
import {
  InvoiceData,
  InvoiceDataSchema,
  HistoricalComparison,
  InvoiceDomainRecord,
  InvoiceItem,
  InvoiceStatus,
  PACKAGE_TARGET_UNITS,
  WarehouseType
} from '../types/index.js';
import { InvoiceMutationEngine } from './mutation-engine.js';
import { SendQueue } from './send-queue.js';
import { isPdf, PdfError, renderPdf } from './pdf-preview.js';
import { DraftSearchRunner } from './draft-search.js';
import { LostDrafts, type DraftSearchOutcome, type TypedDraftCheck } from '../iiko/lost-draft.js';
import { SentCheckResult, SentInvoices, SentUpdateResult } from '../iiko/sent-invoices.js';
import type { EditInvoiceResult, DeleteItemResult, ToggleWarehouseResult } from './mutation-engine.js';
import { applyCaptionOverrides, parseCaptionOverrides } from './edit-commands.js';
import { amountInName, guessPackage, resolveSupplier } from './autofill.js';
import { classifyItemWarehouse, HOUSEHOLD_KEYWORD_ROOTS, partitionItemsByWarehouse } from './warehouse-classifier.js';
import { currentPackageConversion, hasUncheckedSupplier, lineSum, normalizeInvoiceData, priceFromPrintedSum, removePreviousSupplierRules, roundMoney } from './invoice-rules.js';
import { normalizeInvoiceDate } from './invoice-date.js';
import { applySupplierPrice, approvedGloves, choosePackage, collectSupplierObservations, isSizedGlove, learnedSupplierRule, packageVariants } from './supplier-learning.js';
import {
  InvoicePresentationAdapter,
  TelegramPresentationAdapter
} from '../presentation/telegram-adapter.js';
import { buildQualityReport, type QualityReport } from './quality-report.js';

export type { EditInvoiceResult, DeleteItemResult, ToggleWarehouseResult, SyncInvoiceResult, SentCheckResult, SentUpdateResult };

export interface InvoiceWorkflowDeps {
  repo?: InvoicesRepository;
  recognizer?: InvoiceRecognizer;
  /** iiko adapter. Defaults to IikoClient when credentials are set, otherwise a demo in-memory transport. */
  iiko?: IikoTransport;
  presenter?: InvoicePresentationAdapter;
  photosDir?: string;
  /** Clock of the send queue, epoch milliseconds. */
  now?: () => number;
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
  /** Версия накладной в момент чтения карточки: её же нужно возвращать при правке и отправке. */
  version: string;
}

/** Reference data the Mini App editor needs for autocomplete and matching. */
export interface EditorReferences {
  approvedGloves?: typeof approvedGloves;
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
  refreshIssue?: string;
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
  /** Invoice ids whose photos belong to this invoice: its own and those of merged sheets. */
  photoSheets: number[];
  /** Assembled from several sheets: recognizing one photo again would lose the others. */
  merged?: true;
  /** This sheet was closed because it was merged into another invoice. */
  mergedInto?: number;
  /** Send back on save: a save based on an outdated version is refused. */
  version: string;
  /** Confirmed and waiting for iiko to become reachable. */
  queued?: true;
  /** iiko did not confirm the last send: the draft has to be looked for before anything else. */
  review?: { token: string; warehouse: WarehouseType; outcome?: DraftSearchOutcome };
}

export interface EditorView extends EditorInvoice, EditorReferences {
  matcherAnalysis: { items: NomenclatureItemAnalysis[]; hasUnmatched: boolean };
}

export type EditorSaveResult =
  | (EditInvoiceResult & { success: true; version: string })
  | { success: false; message: string; errors?: unknown; stale?: boolean; notFound?: boolean };

/** What the evening reminder tells one chat. */
export interface ChatReminder {
  chatId: number;
  unsent: ReminderInvoice[];
  /** Sent, but still drafts in iiko. */
  drafts: ReminderInvoice[];
  /** iiko did not answer for these. */
  unchecked: ReminderInvoice[];
}

/** Read-only reporting the bot shows (/stats, /export, model usage). */
export type InvoiceReports = Pick<
  InvoicesRepository,
  'getDailyStats' | 'getRecentInvoices' | 'getInvoiceWorkList' | 'getSentInvoices' | 'exportCsv' | 'getModelStats'
>;

/** What approved invoices of the supplier teach; read from the database once per invoice. */
interface SupplierMemory {
  data: InvoiceData;
  knowsSupplier: boolean;
  observations?: ReturnType<typeof collectSupplierObservations>;
}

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
  private iiko: IikoTransport;
  private iikoSync: IikoInvoiceSync;
  readonly sendQueue: SendQueue;
  readonly draftSearch: DraftSearchRunner;
  private sentInvoices: SentInvoices;
  private lostDrafts: LostDrafts;
  private mutationEngine: InvoiceMutationEngine;
  private presenter: InvoicePresentationAdapter;
  private photosDir: string;
  private reprocessing = new Set<number>();
  private batchCheckChain: Promise<unknown> = Promise.resolve();

  constructor(deps: InvoiceWorkflowDeps = {}) {
    this.repo = deps.repo || new InvoicesRepository();
    this.recognizer = deps.recognizer || new GeminiInvoiceRecognizer();
    this.photosDir = deps.photosDir || path.resolve(path.dirname(config.db.path), 'photos');
    const iiko = this.iiko = deps.iiko || defaultIikoTransport();
    this.iikoSync = new IikoInvoiceSync(iiko, this.repo);
    this.sentInvoices = new SentInvoices(this.repo, iiko, this.iikoSync);
    this.lostDrafts = new LostDrafts(this.repo, iiko, this.iikoSync);
    this.draftSearch = new DraftSearchRunner(id => this.lostDrafts.find(id), () => this.repo.getUnconfirmedSends());
    this.sendQueue = new SendQueue(
      this.repo,
      (id, version) => this.send(id, version),
      id => this.iikoSync.isInFlight(id),
      deps.now
    );
    this.presenter = deps.presenter || new TelegramPresentationAdapter(() => this.iikoSync.productsForDisplay());

    this.mutationEngine = new InvoiceMutationEngine({
      repo: this.repo,
      recognizer: this.recognizer,
      presenter: this.presenter,
      isSyncInProgress: (id: number) => this.isSyncInProgress(id),
      hasPhoto: domain => this.hasPhoto(domain),
      refillForSupplier: (id, next, previousSupplier) => this.refillForSupplier(id, next, previousSupplier)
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

  get telegramInputs(): InvoicesRepository['telegramInputs'] {
    return this.repo.telegramInputs;
  }

  get staff(): InvoicesRepository['staff'] {
    return this.repo.staff;
  }

  /** ALLOWED_USER_IDS plus people the administrator let in. Without the list there is no administrator, so nobody gets in. */
  hasAccess(userId: number, configured: readonly number[] = config.telegram.allowedUserIds): boolean {
    return configured.includes(userId) || (configured.length > 0 && this.repo.staff.get(userId)?.status === 'allowed');
  }

  get editSessions(): InvoicesRepository['editSessions'] {
    return this.repo.editSessions;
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
    // A file nobody can open is refused before the model is asked.
    const preview = isPdf(input.photoBuffer) ? await this.previewPdf(input.photoBuffer) : undefined;
    const data = await this.recognizing(() => this.recognizer.recognize(input.photoBuffer, {
      knownItemsWithUnits: this.repo.getKnownItemsWithUnits(60),
      knownSuppliers: this.repo.getKnownSuppliers(30),
      recognitionCorrections: this.repo.getRecognitionCorrections(),
      userHint: input.caption?.trim(),
      onProgress: input.onProgress
    }));
    if (preview !== undefined) data.items = data.items.map(priceFromPrintedSum);
    // The restaurant appears in the buyer field and on blank forms. It must
    // never become a learned alias for whichever supplier the user enters.
    if (normalizeIikoName(data.supplier) === 'бейни') {
      data.supplier = 'Не указан';
      data.ocr_uncertain_fields = [...new Set([...(data.ocr_uncertain_fields || []), 'supplier' as const])];
    }
    const recognitionSource = {
      date: data.date,
      supplier: data.supplier,
      supplier_invoice_number: data.supplier_invoice_number,
      warehouse: data.warehouse,
      total_written: data.total_written,
      ocr_uncertain_fields: data.ocr_uncertain_fields,
      items: data.items.map(({ name, qty, price, unit, sum, warehouse, ocr_uncertain_fields }) =>
        ({ name, qty, price, unit, sum, warehouse, ocr_uncertain_fields }))
    };
    // On blank forms the day can be written on the line printed after "№".
    // Keep the original reading in recognitionSource and never filter manual edits.
    const number = data.supplier_invoice_number;
    const date = normalizeInvoiceDate(data.date);
    if (number && date && (data.ocr_uncertain_fields?.includes('supplier_invoice_number')
      || (data.supplier === 'Не указан' && data.ocr_uncertain_fields?.includes('items')))) {
      const [year, month, day] = date.split('-');
      if ([String(Number(day)), day, day + month + year.slice(-2), day + month + year].includes(number)) {
        delete data.supplier_invoice_number;
        data.ocr_uncertain_fields = [...new Set([...(data.ocr_uncertain_fields || []), 'supplier_invoice_number' as const])];
      }
    }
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
      if (preview !== undefined) fs.writeFileSync(this.pdfPath(invoiceId), input.photoBuffer);
      const image = preview === undefined ? input.photoBuffer : preview;
      if (image) {
        localPhotoPath = path.resolve(this.photosDir, `${invoiceId}.${preview ? 'png' : 'jpg'}`);
        fs.writeFileSync(localPhotoPath, image);
        this.repo.updateLocalPhotoPath(invoiceId, localPhotoPath);
      }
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
    const data = await this.recognizing(() => this.recognizer.recognizeVoice(input.audioBuffer, input.mimeType || 'audio/ogg', {
      knownItemsWithUnits: this.repo.getKnownItemsWithUnits(60),
      knownSuppliers: this.repo.getKnownSuppliers(30),
      userHint: input.userHint?.trim(),
      onProgress: input.onProgress
    }));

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
    for (const item of data.items) {
      delete item.package_conversion;
      delete item.package_suggestion;
      delete item.package_options;
      delete item.supplier_price;
      delete item.all_glove_sizes;
    }
    delete data.supplier_guess;
    delete data.rules_supplier;
    await this.prefillCatalogMatches(data, Boolean(meta.recognitionSource));
    const comparison = this.repo.compareWithHistory(data);
    const { invoiceId } = this.repo.saveInvoice(data, { ...meta, modelUsed: data.model_used });
    return { invoiceId, comparison };
  }

  /**
   * Fills the supplier, products, packages and units the bot can work out by itself.
   * With `edit` it completes a draft the user is working on: the supplier is theirs, so are
   * products that differ from the automatic match and warehouses that differ from the photo.
   * Returns false when the iiko catalog was unavailable and nothing could be filled.
   */
  private async prefillCatalogMatches(
    data: InvoiceData, isPhoto: boolean, edit?: { source?: RecognitionSource; only?: number }
  ): Promise<boolean> {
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
      const uncertainSupplier = Boolean(data.ocr_uncertain_fields?.includes('supplier'));
      if (!edit) {
        const names = data.items.flatMap(item => item.ocr_uncertain_fields?.includes('name') ? [] : [item.name]);
        const found = resolveSupplier(data.supplier, uncertainSupplier, names, suppliers, this.repo.getConfirmedSuppliers());
        if (found) {
          if (found.source) data.supplier_guess = { name: found.name, recognized: data.supplier, source: found.source };
          data.supplier = found.name;
        }
      }
      const supplier = findUniqueIikoName(suppliers, data.supplier || '');
      if (supplier) data.supplier = supplier.name;
      if (products.length === 0) return false;

      const byId = new Map(products.map(p => [p.id, p]));
      const context = {
        data, products, edit,
        matcher: new ProductCatalogMatcher(products, this.repo),
        knowsSupplier: Boolean(isPhoto && supplier),
        observations: undefined as ReturnType<typeof collectSupplierObservations> | undefined
      };
      const unconfirmedSupplier = Boolean(data.supplier_guess) || uncertainSupplier;
      for (const [index, item] of data.items.entries()) {
        if (edit?.only !== undefined && edit.only !== index) continue;
        if (edit) {
          item.package_conversion = currentPackageConversion(item, data.supplier);
          if (item.package_conversion) continue;
        }
        const warehouse = item.warehouse;
        const mayGuess = this.applyLineRules(item, context);
        if (edit && warehouse && warehouse !== this.photoWarehouse(item.name, edit.source)) item.warehouse = warehouse;

        const product = byId.get(item.iiko_product_id || '');
        if (product && !item.package_conversion) {
          if (!item.ocr_uncertain_fields?.length || !item.unit) this.useCatalogUnit(item, product);
          if (mayGuess && this.applyPackageMemory(item, product, context) && (isPhoto || edit)) this.applyPackageGuess(data.supplier, item, product);
        }
        // A rule of a supplier nobody confirmed is itself a guess.
        if (unconfirmedSupplier && item.package_conversion) item.package_conversion.guess ??= 'history';
      }
      return true;
    } catch {
      // Non-blocking: the invoice is still saved without pre-filled matches
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private photoWarehouse(name: string, source?: RecognitionSource): WarehouseType {
    const original = source?.items.find(item => typeof item?.name === 'string' && normalizeIikoName(item.name) === normalizeIikoName(name));
    return original?.warehouse || classifyItemWarehouse(name, undefined, source?.warehouse || 'kitchen');
  }

  /** Applies what is known about one line. Returns false when its package is settled and must not be guessed. */
  private applyLineRules(item: InvoiceItem, context: {
    data: InvoiceData; products: CatalogProduct[]; matcher: ProductCatalogMatcher; knowsSupplier: boolean;
    edit?: { only?: number }; observations?: ReturnType<typeof collectSupplierObservations>;
  }): boolean {
    const { data, products, matcher, knowsSupplier, edit } = context;
    const matchByName = () => {
      const analysis = matcher.analyzeItem(item.name, item.unit, undefined, false);
      return analysis.status === 'matched' ? analysis.match?.product : undefined;
    };
    const boundId = edit && !isLocalStandInId(item.iiko_product_id) ? item.iiko_product_id : undefined;
    const chosenId = boundId && (edit?.only !== undefined || matchByName()?.id !== boundId) ? boundId : undefined;
    if (item.ocr_uncertain_fields?.includes('name')) return Boolean(chosenId);

    const key = { supplier: data.supplier, item: item.name, sourceUnit: item.unit || '' };
    const remembered = knowsSupplier ? this.repo.findSupplierRule(key) : undefined;
    const rules = knowsSupplier
      ? config.iiko.packageRules.filter(rule => normalizeIikoName(rule.supplier) === normalizeIikoName(data.supplier)) : [];
    if (!remembered && rules.length && this.applyPackageRule(data.supplier, item, products, rules)) return false;
    const reset = knowsSupplier ? this.repo.getSupplierLearningReset(key) : undefined;
    const learned = knowsSupplier
      ? learnedSupplierRule(key, context.observations ??= collectSupplierObservations(this.repo.getConfirmedSupplierPhotos(key.supplier)), reset, data.date)
      : undefined;
    const approval = knowsSupplier && !remembered && !reset && isSizedGlove(item.name)
      ? approvedGloves.find(r => normalizeIikoName(r.supplier) === normalizeIikoName(key.supplier) && r.sourceUnit === item.unit)
      : undefined;
    if (approval && !item.ocr_uncertain_fields?.some(f => f !== 'price' && f !== 'sum')) {
      const gloves = findUniqueIikoName(products, approval.product);
      if (gloves && (!chosenId || chosenId === gloves.id)) {
        if (learned?.productId === gloves.id) applySupplierPrice(item, learned);
        if (gloves.unit === approval.unit && (!learned || learned.productId === gloves.id)
          && this.packagesOf(context, gloves.id, key).every(pack => pack.unitsPerPackage === 1)
          && roundMoney(item.qty * item.price) === lineSum(item)
          && this.convertPackageLine(key.supplier, item, gloves, item.qty, approval.sourceUnit, 1, 'шт')) {
          item.iiko_mapping_scope = 'supplier';
          item.warehouse = 'household';
          return false;
        }
      }
    }

    const selected = remembered ?? learned;
    if (selected && (!chosenId || chosenId === selected.productId)) {
      const product = products.find(entry => entry.id === selected.productId && !entry.isDeleted);
      if (!product) return true;
      item.iiko_product_name = product.name;
      item.iiko_product_id = product.id;
      item.iiko_mapping_scope = 'supplier';
      if (learned?.productId === product.id) {
        if (learned.warehouse) item.warehouse = learned.warehouse;
        // The last price per package says nothing about a package of another size.
        const packages = remembered?.unitsPerPackage ? this.packagesOf(context, product.id, key) : [];
        if (!remembered?.unitsPerPackage || (packages.length && packages.every(pack =>
          pack.unitsPerPackage === remembered.unitsPerPackage && pack.targetUnit === remembered.targetUnit))) applySupplierPrice(item, learned);
      }
      if (remembered?.unitsPerPackage && remembered.targetUnit && this.isReadablePackage(item)
        && this.convertPackageLine(data.supplier, item, product, item.qty, item.unit!, remembered.unitsPerPackage, remembered.targetUnit)) return false;
      return true;
    }
    if (chosenId || (item.iiko_product_name && !isLocalStandInId(item.iiko_product_id))) return true;
    const product = matchByName();
    if (product) {
      item.iiko_product_name = product.name;
      item.iiko_product_id = product.id;
    }
    return true;
  }

  private observationsOf(context: SupplierMemory) {
    return context.observations ??= collectSupplierObservations(this.repo.getConfirmedSupplierPhotos(context.data.supplier));
  }

  private packagesOf(context: SupplierMemory, productId: string, key: SupplierItemKey) {
    const forgottenProduct = this.repo.getPackageReset(key.supplier, productId);
    const forgottenLines = new Map<string, number>();
    return packageVariants(this.observationsOf(context), productId, key, ({ item, sourceUnit }) => {
      const line = JSON.stringify([item, sourceUnit]);
      if (!forgottenLines.has(line)) {
        forgottenLines.set(line, this.repo.getSupplierLearningReset({ supplier: key.supplier, item, sourceUnit })?.packageThrough ?? 0);
      }
      return Math.max(forgottenProduct, forgottenLines.get(line)!);
    });
  }

  /** A whole number of packages whose count, unit and sum are all clear on the photo. */
  private isReadablePackage(item: InvoiceItem): boolean {
    return getUnitCategory(item.unit) === 'piece' && !item.ocr_uncertain_fields?.some(f => f !== 'price' && f !== 'sum')
      && roundMoney(item.qty * item.price) === lineSum(item);
  }

  /** Converts a line by the packages this supplier brought the product in. Returns false when nothing is left to guess. */
  private applyPackageMemory(item: InvoiceItem, product: CatalogProduct, context: SupplierMemory): boolean {
    delete item.package_options;
    if (!context.knowsSupplier || !item.unit || !product.unit || !this.isReadablePackage(item)) return true;
    const { supplier } = context.data;
    const variants = this.packagesOf(context, product.id, { supplier, item: item.name, sourceUnit: item.unit })
      .filter(pack => getUnitCategory(pack.targetUnit) === getUnitCategory(product.unit) && metricUnitFactor(pack.targetUnit, product.unit) === 1);
    if (!variants.length) return true;
    const convert = (units: number, target: typeof variants[number]['targetUnit']) =>
      this.convertPackageLine(supplier, item, product, item.qty, item.unit!, units, target);

    const amount = amountInName(item.name, product.unit);
    const choice = choosePackage(variants, { qty: item.qty, sum: lineSum(item), amount });
    if (!choice) {
      if (!amount) return true;
      if (convert(amount, variants[0].targetUnit)) item.package_conversion!.guess = 'name';
      return false;
    }
    if (choice.kind === 'weighed') return false;
    if (choice.kind === 'choose') {
      item.package_options = { supplier, productId: product.id, sourceUnit: item.unit, targetUnit: variants[0].targetUnit,
        units: choice.variants.map(pack => pack.unitsPerPackage) };
      return false;
    }
    const { variant, sure, priceDiffers } = choice;
    const container = product.containers?.find(c => c.id === variant.containerId && c.count === variant.unitsPerPackage);
    // The approved container was changed in iiko: the user has to choose again.
    if (variant.containerId && !container) return false;
    if (!convert(variant.unitsPerPackage, variant.targetUnit)) return true;
    const countedPieces = isSizedGlove(item.name) && variant.targetUnit === 'шт' && variant.unitsPerPackage === 1;
    if (container) Object.assign(item.package_conversion!, { containerId: container.id, containerName: container.name });
    if (!sure && !countedPieces) item.package_conversion!.guess = priceDiffers ? 'price' : 'history';
    return false;
  }

  /** Converts a package by the product's only container or the weight in the line name, marked for review. */
  private applyPackageGuess(supplier: string, item: InvoiceItem, product: CatalogProduct): boolean {
    if (item.ocr_uncertain_fields?.some(f => f === 'qty' || f === 'unit') || !item.unit
      || roundMoney(item.qty * item.price) !== lineSum(item)) return false;
    const guess = guessPackage(item.ocr_uncertain_fields?.includes('name') ? '' : item.name, item.unit, product);
    const target = PACKAGE_TARGET_UNITS.find(unit => unit === product.unit);
    if (!guess || !target
      || !this.convertPackageLine(supplier, item, product, item.qty, item.unit, guess.unitsPerPackage, target)) return false;
    Object.assign(item.package_conversion!, { guess: guess.guess,
      ...(guess.container ? { containerId: guess.container.id, containerName: guess.container.name } : {}) });
    return true;
  }

  /** Re-applies supplier rules after the user named another supplier. Offline, only the old rules are removed. */
  private async refillForSupplier(invoiceId: number, next: InvoiceData, previousSupplier: string): Promise<InvoiceData | undefined> {
    const source = this.repo.getRecognitionSource(invoiceId);
    const data = structuredClone(removePreviousSupplierRules(next, previousSupplier));
    delete data.supplier_guess;
    data.ocr_uncertain_fields = data.ocr_uncertain_fields?.filter(field => field !== 'supplier');
    if (!await this.prefillCatalogMatches(data, Boolean(source), { source })) return undefined;
    return { ...data, rules_supplier: data.supplier };
  }

  /**
   * Completes the unsaved Mini App form `{ version, data, index? }`: all lines after a supplier
   * was chosen, or one line after its product was. Nothing is written to the database.
   */
  async prefillEditor(invoiceId: number, payload: unknown): Promise<
    { success: true; data: InvoiceData } | { success: false; message: string; stale?: boolean; notFound?: boolean }
  > {
    const read = this.readEditorPayload(payload);
    if ('errors' in read) return { success: false, message: 'Ошибка валидации полей накладной' };
    const current = this.repo.getInvoice(invoiceId);
    if (!current) return { success: false, notFound: true, message: 'Накладная не найдена в базе' };
    if (current.invoice.status !== 'pending' || current.invoice.iiko_kitchen_document) {
      return { success: false, message: 'Подстановка доступна только для накладной в работе.' };
    }
    const { body, parsed } = read;
    if (typeof body.version !== 'string' || !isCurrentVersion(current.invoice.raw_json, body.version)) {
      return { success: false, stale: true, message: 'Накладная изменилась. Откройте редактор заново.' };
    }
    const unavailable = { success: false as const, message: 'Справочник iiko недоступен. Заполните строки вручную.' };
    if (body.index === undefined) {
      const data = await this.refillForSupplier(invoiceId, parsed.data, current.data.supplier);
      return data ? { success: true, data } : unavailable;
    }
    const only = Number(body.index);
    if (!Number.isInteger(only) || !parsed.data.items[only]) return { success: false, message: 'Строка не найдена.' };
    const source = this.repo.getRecognitionSource(invoiceId);
    const filled = await this.prefillCatalogMatches(parsed.data, Boolean(source), { source, only });
    return filled ? { success: true, data: parsed.data } : unavailable;
  }

  private useCatalogUnit(item: InvoiceItem, product: CatalogProduct): void {
    const unit = product.unit;
    if (!unit || item.unit === unit) return;
    if (!item.unit) {
      item.unit = unit;
      return;
    }
    // A package count is never a mass, a volume or a number of portions.
    const category = getUnitCategory(unit);
    if ((category !== 'weight' && category !== 'volume') || getUnitCategory(item.unit) !== category) return;
    const converted = convertMetricAmount(item.qty, item.price, metricUnitFactor(item.unit, unit));
    if (Number.isFinite(converted.qty) && Number.isFinite(converted.price)
      && roundMoney(converted.qty * converted.price) === lineSum(item)) Object.assign(item, converted, { unit });
  }

  private applyPackageRule(
    supplier: string, item: InvoiceItem, products: CatalogProduct[], rules: typeof config.iiko.packageRules
  ): boolean {
    const sourceUnit = item.unit;
    if (!sourceUnit || getUnitCategory(sourceUnit) !== 'piece' || item.ocr_uncertain_fields?.length
      || !Number.isSafeInteger(item.qty) || item.qty <= 0) return false;
    const matching = rules.filter(rule => normalizeIikoName(rule.item) === normalizeIikoName(item.name)
      && normalizeIikoName(rule.sourceUnit) === normalizeIikoName(sourceUnit));
    if (matching.length !== 1) return false;

    const rule = matching[0];
    const product = findUniqueIikoName(products.filter(entry => !entry.isDeleted), rule.product);
    if (!product) return false;
    if (item.iiko_product_id && !isLocalStandInId(item.iiko_product_id) && item.iiko_product_id !== product.id) return false;
    if (Math.abs(lineSum(item) - roundMoney(item.qty * item.price)) > 0.01) return false;
    const converted = this.convertPackageLine(supplier, item, product, item.qty, sourceUnit, rule.unitsPerPackage, rule.targetUnit);
    if (converted) item.iiko_mapping_scope = 'supplier';
    return converted;
  }

  private convertPackageLine(
    supplier: string, item: InvoiceItem, product: CatalogProduct, sourceQty: number, sourceUnit: string,
    unitsPerPackage: number, targetUnit: NonNullable<InvoiceItem['package_conversion']>['targetUnit']
  ): boolean {
    if (!product.unit || getUnitCategory(product.unit) !== getUnitCategory(targetUnit)
      || (getUnitCategory(targetUnit) === 'piece' && product.unit !== targetUnit)
      || metricUnitFactor(targetUnit, product.unit) !== 1 || getUnitCategory(sourceUnit) !== 'piece'
      || !Number.isSafeInteger(sourceQty) || sourceQty <= 0 || !Number.isFinite(unitsPerPackage) || unitsPerPackage <= 0) return false;
    const sum = lineSum(item);
    if (sum <= 0 || !Number.isFinite(sum)) return false;
    const { qty, price } = convertMetricAmount(sourceQty, sum / sourceQty, unitsPerPackage);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || roundMoney(qty * price) !== sum) return false;

    Object.assign(item, {
      qty, price, sum, unit: targetUnit, iiko_product_name: product.name, iiko_product_id: product.id,
      package_conversion: { supplier, productId: product.id, sourceQty, sourceUnit, unitsPerPackage, targetUnit }
    });
    return true;
  }

  async searchCatalog(query: string): Promise<CatalogProduct[]> {
    const wanted = normalizeIikoName(query);
    if (!wanted) return [];
    const products = (await this.iikoSync.getProducts()).filter(product => !product.isDeleted && !isLocalStandInId(product.id));
    const words = wanted.split(' ');
    const hits = products.filter(product => words.every(word => normalizeIikoName(product.name).includes(word)));
    const exact = hits.filter(product => normalizeIikoName(product.name) === wanted);
    const partial = hits.filter(product => !exact.includes(product));
    if (hits.length) return [...exact, ...partial].slice(0, 6);
    return new ProductCatalogMatcher(products).findSuggestions(query, 6).map(hit => hit.product);
  }

  private supplierLine(invoiceId: number, data: InvoiceData, item: InvoiceItem): { key: SupplierItemKey; sourceQty: number } {
    const matching = this.repo.getRecognitionSource(invoiceId)?.items.filter(original =>
      typeof original?.name === 'string' && normalizeIikoName(original.name) === normalizeIikoName(item.name));
    const original = matching?.length === 1 ? matching[0] : undefined;
    const conversion = currentPackageConversion(item, data.supplier);
    const source = conversion ? { unit: conversion.sourceUnit, qty: conversion.sourceQty }
      : getUnitCategory(item.unit) === 'piece' ? item : original || item;
    return { key: { supplier: data.supplier, item: item.name, sourceUnit: source.unit || '' }, sourceQty: source.qty };
  }

  /** What approved invoices say about a saved line: its own rule and the packages of its product. */
  private supplierMemory(data: InvoiceData, item: InvoiceItem, key: SupplierItemKey, invoiceDate?: string) {
    const context: SupplierMemory = { data: { ...data, supplier: key.supplier }, knowsSupplier: true };
    const stored = this.repo.findSupplierRule(key);
    const learned = learnedSupplierRule(key, this.observationsOf(context), this.repo.getSupplierLearningReset(key), invoiceDate);
    // Packages belong to the product the line is bound to now, even if the rule names another one.
    const bound = isLocalStandInId(item.iiko_product_id) ? undefined : item.iiko_product_id;
    const ruleProductId = stored?.productId ?? learned?.productId ?? bound;
    const productId = bound ?? ruleProductId;
    return { stored, learned, ruleProductId, productId, packages: productId ? this.packagesOf(context, productId, key) : [] };
  }

  async describeSupplierRule(invoiceId: number, index: number, version: string): Promise<string> {
    const domain = this.repo.getInvoice(invoiceId);
    const item = domain?.data.items[index];
    if (!domain || !item || !isCurrentVersion(domain.invoice.raw_json, version)) return 'Откройте свежую карточку и выберите строку заново.';
    const { key } = this.supplierLine(invoiceId, domain.data, item);
    const { stored, learned, ruleProductId, productId, packages } = this.supplierMemory(domain.data, item, key, domain.data.date);
    if (!stored && !learned && !packages.length) return `Для строки №${index + 1} пока нет правила.`;
    const products = (await this.iikoSync.getProducts()).filter(entry => !entry.isDeleted);
    const product = products.find(entry => entry.id === productId);
    const name = products.find(entry => entry.id === ruleProductId)?.name || 'Товар сейчас не найден в каталоге iiko';
    const amount = (units: number, unit?: string) => `${units.toLocaleString('ru-RU', { maximumFractionDigits: 10 })} ${unit}`;
    const label = productId === ruleProductId ? 'Фасовка' : `Фасовка товара «${product?.name || ''}»`;
    const packing = stored?.unitsPerPackage && productId === ruleProductId ? [`1 ${key.sourceUnit} = ${amount(stored.unitsPerPackage, stored.targetUnit)}.`]
      : packages.map(pack => {
        const container = product?.containers?.find(c => c.id === pack.containerId && c.count === pack.unitsPerPackage);
        return `1 ${key.sourceUnit} = ${amount(pack.unitsPerPackage, pack.targetUnit)}. Проверено дат: ${pack.dates}. `
          + `Последняя цена ${roundMoney(pack.unitPrice)} ₽/${pack.targetUnit}.${container ? ' Тара iiko — ' + container.name : ''}`;
      });
    const prior = learned?.productId === ruleProductId && learned?.prior
      ? `\nЦена за ${key.sourceUnit} от ${learned.prior.date} — ${roundMoney(learned.prior.price)} ₽.` : '';
    return `Поставщик: ${key.supplier}\nСтрока: ${key.item}\nТовар: ${name}${packing.map(text => `\n${label}: ${text}`).join('')}${prior}`;
  }

  async catalogProduct(id?: string): Promise<CatalogProduct | undefined> {
    if (!id || isLocalStandInId(id)) return;
    return (await this.iikoSync.getProducts()).find(p => p.id === id && !p.isDeleted);
  }

  async editCatalogLine(invoiceId: number, index: number, version: string, edit:
    | { productId: string; remember: boolean }
    | { containerId: string; count: number; unit: string; remember: false }
    | { unitsPerPackage: number; targetUnit: NonNullable<SupplierItemRule['targetUnit']>; remember: boolean }
    | { forget: true; packageOnly?: boolean }): Promise<EditInvoiceResult> {
    const domain = this.repo.getInvoice(invoiceId);
    const current = domain?.data.items[index];
    if (!domain || !current || !isCurrentVersion(domain.invoice.raw_json, version)) {
      return { success: false, message: 'Накладная изменилась. Откройте свежую карточку и выберите строку заново.' };
    }
    const { key, sourceQty } = this.supplierLine(invoiceId, domain.data, current);
    if ('forget' in edit) {
      const { stored, learned, ruleProductId, productId, packages } = this.supplierMemory(domain.data, current, key);
      const otherProduct = productId !== ruleProductId;
      if (!packages.length && (otherProduct || !stored?.unitsPerPackage) && (edit.packageOnly || (!stored && !learned))) {
        return { success: false, message: 'Для этой строки и поставщика нет такого правила.' };
      }
      const message = edit.packageOnly ? 'Фасовка забыта. Связь с товаром iiko сохранена.' : 'Правило для следующих накладных удалено.';
      return this.mutationEngine.applyCatalogEdit(invoiceId, version, domain.data, message, { forget: key, packageOnly: edit.packageOnly, productId, otherProduct });
    }
    if (edit.remember && (!key.supplier.trim() || normalizeIikoName(key.supplier) === 'не указан')) {
      return { success: false, message: 'Укажите поставщика перед сохранением правила.' };
    }

    const productId = 'productId' in edit ? edit.productId : current.iiko_product_id;
    const product = await this.catalogProduct(productId);
    if (!product) return { success: false, message: 'Сначала выберите действующий товар из каталога iiko.' };
    const item: InvoiceItem = { ...current, iiko_product_name: product.name, iiko_product_id: product.id,
      iiko_mapping_scope: edit.remember ? 'supplier' : 'invoice' };
    const next = { ...domain.data, items: domain.data.items.map((row, at) => at === index ? item : row) };
    const remembered: SupplierItemRule = { ...key, productId: product.id };
    let message = `Строка №${index + 1} связана с товаром «${product.name}»${product.unit ? ` (${product.unit})` : ''}.`;
    if ('containerId' in edit) {
      const container = product.containers?.find(c => c.id === edit.containerId && c.count === edit.count);
      const unit = product.unit;
      if (!container || unit !== edit.unit || !(unit === 'кг' || unit === 'л' || unit === 'шт' || unit === 'порц' || unit === 'г' || unit === 'мл')) {
        return { success: false, message: 'Тара изменилась в iiko. Откройте список заново.' };
      }
      if (!this.convertPackageLine(key.supplier, item, product, sourceQty, key.sourceUnit, container.count, unit) || !item.package_conversion) {
        return { success: false, message: 'Укажите число упаковок в строке и проверьте сумму.' };
      }
      item.package_conversion.containerId = container.id;
      item.package_conversion.containerName = container.name;
      item.package_conversion.manual = true;
      item.iiko_mapping_scope = current.iiko_mapping_scope;
      delete item.package_suggestion;
      message += ` Тара «${container.name}» × ${sourceQty} = ${item.qty} ${unit}. Сумма ${item.sum} ₽.`;
    } else if ('unitsPerPackage' in edit) {
      if (!this.convertPackageLine(key.supplier, item, product, sourceQty, key.sourceUnit, edit.unitsPerPackage, edit.targetUnit)) {
        return { success: false, message: 'Пересчёт не выполнен. Проверьте число упаковок, сумму и единицу товара в iiko.' };
      }
      if (item.package_conversion) item.package_conversion.manual = true;
      Object.assign(remembered, { unitsPerPackage: edit.unitsPerPackage, targetUnit: edit.targetUnit });
      message += ` ${sourceQty} ${key.sourceUnit} × ${edit.unitsPerPackage} ${edit.targetUnit} = ${item.qty} ${item.unit}. Сумма ${item.sum} ₽.`;
    } else {
      const pack = currentPackageConversion(current, key.supplier);
      if (pack && pack.productId !== product.id) {
        Object.assign(item, { qty: pack.sourceQty, unit: pack.sourceUnit, price: lineSum(item) / pack.sourceQty });
        delete item.package_conversion;
      }
      this.useCatalogUnit(item, product);
      if (!item.package_conversion) {
        const knowsSupplier = Boolean(this.repo.getRecognitionSource(invoiceId)) && !hasUncheckedSupplier(domain.data);
        if (this.applyPackageMemory(item, product, { data: domain.data, knowsSupplier })) this.applyPackageGuess(key.supplier, item, product);
      }
      if (item.package_conversion && item.package_conversion !== current.package_conversion) {
        const { sourceQty: packs, sourceUnit, unitsPerPackage, guess } = item.package_conversion;
        message += ` ${guess ? 'Подставлено, проверьте' : 'Пересчитано по прошлым поставкам'}: ${packs} ${sourceUnit} × ${unitsPerPackage} ${item.unit} = ${item.qty} ${item.unit}.`;
      } else if (product.containers?.length) message += ` Выбрать тару iiko — «тара ${index + 1}».`;
      else if (product.unit && item.unit !== product.unit) message += ` В документе ${item.qty} ${item.unit}. Уточните количество в ${product.unit}.`;
    }
    if (edit.remember) message += ` Правило сохранено для «${key.supplier}».`;
    return this.mutationEngine.applyCatalogEdit(invoiceId, version, next, message, edit.remember ? { save: remembered } : undefined);
  }

  // --- Edits -----------------------------------------------------------------

  /** Without `target` switches to the other warehouse. */
  toggleWarehouse(invoiceId: number, target?: WarehouseType): ToggleWarehouseResult {
    return this.mutationEngine.toggleWarehouse(invoiceId, target);
  }

  /** An open invoice whose lines go to both warehouses: switching it as a whole would lose the split. */
  hasWarehouseSplit(invoiceId: number): boolean {
    const domain = this.getInvoiceCard(invoiceId)?.domain;
    return !!domain && ['pending', 'confirmed'].includes(domain.invoice.status)
      && partitionItemsByWarehouse(domain.data.items, domain.data.warehouse).isMixed;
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
    const read = this.readEditorPayload(payload);
    if ('errors' in read) return { success: false, message: 'Ошибка валидации полей накладной', errors: read.errors };
    const { body, parsed, mappings } = read;

    // Version check and write run synchronously (no await in between), so nothing can slip in.
    const current = this.repo.getInvoice(invoiceId);
    if (!current) return { success: false, notFound: true, message: 'Накладная не найдена в базе' };
    if (typeof body.version === 'string' && !isCurrentVersion(current.invoice.raw_json, body.version)) {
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
      ? this.mutationEngine.applyHouseholdData(invoiceId, invoiceVersion(current.invoice.raw_json), parsed.data.items, mappings)
      : this.mutationEngine.applyData(invoiceId, parsed.data, mappings);
    if (!res.success) return { success: false, message: res.message, ...('stale' in res && res.stale ? { stale: true } : {}) };
    return {
      ...res,
      success: true,
      data: householdOnly && res.data ? this.householdEditorData(res.data) : res.data,
      version: 'version' in res && typeof res.version === 'string' ? res.version : this.repo.getInvoiceVersion(invoiceId) || ''
    };
  }

  /** Parses what the Mini App sends: `{ data, mappings? }` or bare InvoiceData. */
  private readEditorPayload(payload: unknown) {
    const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const parsed = InvoiceDataSchema.safeParse(body.data ?? body);
    if (!parsed.success) return { errors: parsed.error.format() };
    const mappings: ProductMappingInput[] = Array.isArray(body.mappings)
      ? body.mappings
          .filter((m: any) => m && m.rawName && m.iikoProductName)
          .map((m: any) => ({ rawName: String(m.rawName), iikoProductName: String(m.iikoProductName), iikoProductId: m.iikoProductId ? String(m.iikoProductId) : undefined }))
      : parsed.data.items
          .filter(it => it.name && it.iiko_product_name && !it.iiko_mapping_scope)
          .map(it => ({ rawName: it.name, iikoProductName: it.iiko_product_name!, iikoProductId: it.iiko_product_id }));
    return { body, parsed, mappings };
  }

  // --- Sent invoices -----------------------------------------------------------

  checkSentInvoice(invoiceId: number): Promise<SentCheckResult> {
    return this.sentInvoices.check(invoiceId);
  }

  /** Rewrites the drafts of a sent invoice with `{ version, iikoVersion, data, mappings? }`. */
  async updateSentInvoice(invoiceId: number, payload: unknown): Promise<SentUpdateResult> {
    const read = this.readEditorPayload(payload);
    if ('errors' in read) return { success: false, message: 'Ошибка валидации полей накладной' };
    const { body, parsed, mappings } = read;
    const current = this.repo.getInvoice(invoiceId);
    if (!current) return { success: false, message: 'Накладная не найдена в базе' };
    if (typeof body.version !== 'string' || typeof body.iikoVersion !== 'string') {
      return { success: false, stale: true, message: 'Сначала проверьте документ в iiko.' };
    }
    const result = await this.sentInvoices.update(invoiceId, normalizeInvoiceData({ ...parsed.data, blank_items: current.data.blank_items }, current.data),
      { version: body.version, iikoVersion: body.iikoVersion }, mappings);
    if (!result.success && !result.stale && !result.inProgress) {
      this.repo.recordEvent('update_failed', invoiceId, result.message);
    }
    return result;
  }

  async editorReferences(
    knownItemsLimit = 80,
    options?: { forceRefresh?: boolean; waitForRefresh?: boolean }
  ): Promise<EditorReferences> {
    const { products: catalogProducts, suppliers, updatedAt, refreshFailed, refreshIssue } = await this.iikoSync.getReferences(options);
    return {
      approvedGloves: approvedGloves.filter(r => findUniqueIikoName(suppliers, r.supplier) && findUniqueIikoName(catalogProducts, r.product)?.unit === r.unit),
      catalogProducts,
      knownItems: this.repo.getKnownItems(knownItemsLimit),
      suppliers: suppliers.map(supplier => supplier.name),
      mappings: this.repo.getAllProductMappings(),
      householdRoots: HOUSEHOLD_KEYWORD_ROOTS,
      ...(updatedAt ? { referencesUpdatedAt: updatedAt } : {}),
      ...(refreshIssue ? { refreshIssue } : {}),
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
      photoSheets: this.photoSheets(id),
      ...(this.repo.getMergedSheets(id).length ? { merged: true as const } : {}),
      ...(invoice.merged_into ? { mergedInto: invoice.merged_into } : {}),
      version: invoiceVersion(domain.invoice.raw_json),
      ...(this.sendQueue.has(id) ? { queued: true as const } : {}),
      ...this.pendingReview(id)
    };
  }

  private pendingReview(invoiceId: number): Pick<EditorInvoice, 'review'> {
    const invoice = this.repo.getInvoice(invoiceId)?.invoice;
    if (invoice?.status !== 'needs_review' || !invoice.iiko_attempt_token) return {};
    const token = invoice.iiko_attempt_token;
    const outcome = this.draftSearch.last(invoiceId, token)?.outcome;
    return { review: { token, warehouse: this.lostDrafts.pendingWarehouse(invoiceId), ...(outcome ? { outcome } : {}) } };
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

  deleteProductMapping(rawName: string): boolean {
    return this.repo.deleteProductMapping(rawName);
  }

  getAllMappingsAndRules() {
    const products = this.iikoSync.productsForDisplay();
    const productNames = new Map(products.map(p => [p.id, p.name]));
    return {
      mappings: this.repo.getAllProductMappings(),
      supplierRules: this.repo.getAllSupplierRules().map(rule => ({
        ...rule,
        productName: productNames.get(rule.productId) || rule.productId
      }))
    };
  }

  deleteSupplierRule(key: SupplierItemKey, packageOnly = false): boolean {
    return this.repo.deleteSupplierRule(key, packageOnly);
  }

  async reprocessPhotoInvoice(
    invoiceId: number,
    options?: { photoBuffer?: Buffer; expectedVersion?: string; downloadPhoto?: (fileId: string) => Promise<Buffer> }
  ): Promise<EditInvoiceResult & { version?: string; stale?: boolean }> {
    if (this.isSyncInProgress(invoiceId) || this.reprocessing.has(invoiceId)) {
      return { success: false, message: 'Накладная сейчас обрабатывается. Дождитесь завершения.' };
    }
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return { success: false, message: 'Накладная не найдена в базе' };
    if (domain.invoice.status !== 'pending' || domain.invoice.iiko_kitchen_document) {
      return { success: false, message: 'Повторное распознавание доступно только для черновика в работе.' };
    }
    if (this.repo.getMergedSheets(invoiceId).length) {
      return { success: false, message: 'Накладная собрана из нескольких листов. Повторное распознавание убрало бы позиции остальных, поэтому оно недоступно.' };
    }
    if (options?.expectedVersion !== undefined && !isCurrentVersion(domain.invoice.raw_json, options.expectedVersion)) {
      return { success: false, stale: true, message: 'Накладная изменилась. Обновите редактор перед перераспознаванием.' };
    }
    const expectedRawJson = domain.invoice.raw_json ?? null;

    // The editor uploads a rotated picture. For a PDF that is only a copy of its pages, the file itself reads better.
    const originalPdf = await this.originalPdf(invoiceId);
    let buffer = originalPdf ?? options?.photoBuffer;
    const hasUploadedPhoto = !originalPdf && Boolean(buffer?.length);
    if (hasUploadedPhoto && !isValidImageBuffer(buffer!)) {
      return { success: false, message: 'Некорректный формат изображения (ожидается JPEG, PNG или WebP).' };
    }
    if (!buffer?.length) {
      const existingPath = this.getPhotoPath(invoiceId);
      if (existingPath) {
        buffer = await fs.promises.readFile(existingPath).catch(() => undefined);
      }
      if (!buffer?.length && domain.invoice.photo_file_id && options?.downloadPhoto) {
        buffer = await options.downloadPhoto(domain.invoice.photo_file_id).catch(() => undefined);
      }
    }
    if (!buffer?.length) {
      return { success: false, message: 'Фото накладной не найдено. Отправьте фото повторно.' };
    }

    this.reprocessing.add(invoiceId);
    try {
      const data = await this.recognizing(() => this.recognizer.recognize(buffer!, {
        task: 'complex',
        phase: 'escalation',
        knownItemsWithUnits: this.repo.getKnownItemsWithUnits(60),
        knownSuppliers: this.repo.getKnownSuppliers(30),
        recognitionCorrections: this.repo.getRecognitionCorrections()
      }));
      if (isPdf(buffer)) data.items = data.items.map(priceFromPrintedSum);
      if (normalizeIikoName(data.supplier) === 'бейни') {
        data.supplier = 'Не указан';
        data.ocr_uncertain_fields = [...new Set([...(data.ocr_uncertain_fields || []), 'supplier' as const])];
      }
      const recognitionSource = {
        date: data.date,
        supplier: data.supplier,
        supplier_invoice_number: data.supplier_invoice_number,
        warehouse: data.warehouse,
        total_written: data.total_written,
        ocr_uncertain_fields: data.ocr_uncertain_fields,
        items: data.items.map(({ name, qty, price, unit, sum, warehouse, ocr_uncertain_fields }) =>
          ({ name, qty, price, unit, sum, warehouse, ocr_uncertain_fields }))
      };
      if (domain.data.notes && !data.notes) {
        data.notes = domain.data.notes;
      }
      await this.prefillCatalogMatches(data, true);
      const normalized = normalizeInvoiceData(data, data); // printed sums stay, so contradictions are still shown
      const outcome = this.repo.commitReprocess(invoiceId, domain.data, normalized, {
        expectedRawJson,
        recognitionSource
      });
      if (!outcome.ok) {
        const stale = outcome.reason === 'stale';
        return {
          success: false,
          ...(stale ? { stale: true } : {}),
          message: stale
            ? 'Накладная изменилась во время перераспознавания. Откройте актуальную версию.'
            : 'Не удалось сохранить результат перераспознавания.'
        };
      }

      if (hasUploadedPhoto) {
        try {
          const localPhotoPath = path.resolve(this.photosDir, `${invoiceId}.jpg`);
          const tmpPhotoPath = path.resolve(this.photosDir, `${invoiceId}.tmp.${Date.now()}.jpg`);
          fs.writeFileSync(tmpPhotoPath, buffer!);
          fs.renameSync(tmpPhotoPath, localPhotoPath);
          this.repo.updateLocalPhotoPath(invoiceId, localPhotoPath);
        } catch (err) {
          console.warn('[Workflow] Не удалось сохранить повёрнутое фото:', err);
        }
      }

      const comparison = this.repo.compareWithHistory(outcome.data, 'beyni', invoiceId);
      const updated = this.repo.getInvoice(invoiceId);
      return {
        success: true,
        message: 'Накладная распознана заново',
        data: outcome.data,
        comparison,
        cardText: this.presenter.formatCard(invoiceId, outcome.data, comparison),
        editableText: this.presenter.formatEditable(outcome.data),
        hasPhoto: updated ? this.hasPhoto(updated) : true,
        version: this.repo.getInvoiceVersion(invoiceId) || undefined
      };
    } finally {
      this.reprocessing.delete(invoiceId);
    }
  }

  mergeInvoices(
    targetId: number,
    sourceId: number,
    expectedVersion?: string
  ): EditInvoiceResult & { version?: string; stale?: boolean } {
    if (targetId === sourceId) {
      return { success: false, message: 'Выберите другую накладную для объединения.' };
    }
    if (this.isSyncInProgress(targetId) || this.isSyncInProgress(sourceId)
      || this.reprocessing.has(targetId) || this.reprocessing.has(sourceId)) {
      return { success: false, message: 'Одна из накладных сейчас обрабатывается.' };
    }
    const target = this.repo.getInvoice(targetId);
    const source = this.repo.getInvoice(sourceId);
    if (!target || !source) return { success: false, message: 'Накладная не найдена в базе.' };
    if (target.invoice.status !== 'pending' || target.invoice.iiko_kitchen_document) {
      return { success: false, message: `Накладная #${targetId} уже не черновик — объединение недоступно.` };
    }
    if (source.invoice.status !== 'pending' || source.invoice.iiko_kitchen_document) {
      return { success: false, message: `Накладная #${sourceId} уже не черновик — объединение недоступно.` };
    }
    if (expectedVersion !== undefined && !isCurrentVersion(target.invoice.raw_json, expectedVersion)) {
      return { success: false, stale: true, message: 'Накладная изменилась. Обновите редактор перед объединением.' };
    }

    const notesParts = [
      target.data.notes?.trim(),
      source.data.notes?.trim(),
      `Объединено с #${sourceId}`
    ].filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx) as string[];

    const targetItems = target.data.items.map(it => ({ ...it, warehouse: it.warehouse || target.data.warehouse }));
    const sourceItems = source.data.items.map(it => ({ ...it, warehouse: it.warehouse || source.data.warehouse }));

    const merged = normalizeInvoiceData({
      ...target.data,
      supplier: target.data.supplier && target.data.supplier !== 'Не указан' ? target.data.supplier : source.data.supplier,
      date: target.data.date || source.data.date,
      supplier_invoice_number: target.data.supplier_invoice_number || source.data.supplier_invoice_number,
      items: [...targetItems, ...sourceItems],
      total_written: target.data.total_written != null && source.data.total_written != null
        ? roundMoney(target.data.total_written + source.data.total_written)
        : null,
      notes: notesParts.join('; '),
      blank_items: [...(target.data.blank_items ?? []), ...(source.data.blank_items ?? [])]
    });

    const outcome = this.repo.mergePendingInvoices(targetId, sourceId, merged, {
      targetRawJson: target.invoice.raw_json ?? null,
      sourceRawJson: source.invoice.raw_json ?? null
    });
    if (!outcome.ok) {
      const stale = outcome.reason === 'stale';
      return {
        success: false,
        ...(stale ? { stale: true } : {}),
        message: stale ? 'Одна из накладных изменилась. Обновите список и попробуйте снова.' : 'Не удалось объединить накладные.'
      };
    }

    const comparison = this.repo.compareWithHistory(outcome.data, 'beyni', targetId);
    const updated = this.repo.getInvoice(targetId);
    return {
      success: true,
      message: `Накладная #${sourceId} объединена с #${targetId} (+${source.data.items.length} поз.).`,
      data: outcome.data,
      comparison,
      cardText: this.presenter.formatCard(targetId, outcome.data, comparison),
      editableText: this.presenter.formatEditable(outcome.data),
      hasPhoto: updated ? this.hasPhoto(updated) : false,
      version: this.repo.getInvoiceVersion(targetId) || undefined
    };
  }

  async checkSentInvoicesBatch(invoiceIds: number[]): Promise<Record<number, SentCheckResult>> {
    const unique = [...new Set(invoiceIds.filter(id => Number.isInteger(id) && id > 0))].slice(0, 15);
    const run = this.batchCheckChain.then(async () => {
      const results: Record<number, SentCheckResult> = {};
      for (const id of unique) {
        const checked = await this.iikoSync.exclusive(id, () => this.sentInvoices.check(id));
        results[id] = checked ?? {
          success: false,
          message: 'Накладная сейчас отправляется в iiko.',
          documents: [],
          canEdit: false
        };
      }
      return results;
    });
    this.batchCheckChain = run.catch(() => undefined);
    return run;
  }

  /** Unsent invoices and unposted drafts by chat, for chats without a reminder on the given day. */
  async collectReminders(now: Date, day: string, hasAccess: (chatId: number) => boolean): Promise<ChatReminder[]> {
    const chats = new Map<number, ChatReminder>();
    for (const invoice of this.repo.getReminderInvoices(now, day)) {
      const { id, chatId, status } = invoice;
      if (!hasAccess(chatId)) continue;
      const chat = chats.get(chatId) ?? { chatId, unsent: [], drafts: [], unchecked: [] };
      chats.set(chatId, chat);
      if (status !== 'synced') {
        if (!this.iikoSync.isInFlight(id)) chat.unsent.push(invoice);
        continue;
      }
      try {
        const waits = await this.iikoSync.exclusive(id, () => this.sentInvoices.awaitsPosting(id));
        if (waits === undefined) chat.unchecked.push(invoice);
        else if (waits) chat.drafts.push(invoice);
      } catch (err) {
        console.warn(`[iiko] Напоминание: не удалось прочитать накладную #${id}:`, err instanceof Error ? err.message : err);
        chat.unchecked.push(invoice);
      }
    }
    return [...chats.values()];
  }

  markReminded(chatId: number, day: string): void {
    this.repo.markReminded(chatId, day);
  }

  /** Rejects when iiko cannot be reached. */
  async checkIikoConnection(): Promise<void> {
    await this.iiko.checkConnection?.();
  }

  async refreshIikoReferences() {
    const refs = await this.editorReferences(80, { forceRefresh: true, waitForRefresh: true });
    if (refs.catalogProducts.length > 0 && !refs.refreshFailed) {
      try {
        this.repo.iikoReferences.save('catalog_types_v2', 'goods_prepared_service');
      } catch {}
    }
    return refs;
  }

  hasCatalogTypesV2(): boolean {
    return this.repo.iikoReferences.get<string>('catalog_types_v2')?.data === 'goods_prepared_service';
  }

  markCatalogTypesV2(): void {
    try {
      this.repo.iikoReferences.save('catalog_types_v2', 'goods_prepared_service');
    } catch {}
  }

  getRecentInvoicesWithData(limit = 10) {
    return this.repo.getRecentInvoicesWithData(limit).map(inv => ({
      ...inv,
      ...(this.sendQueue.has(inv.id) ? { queued: true as const } : {})
    }));
  }

  // --- iiko ------------------------------------------------------------------

  async confirmAndSync(invoiceId: number, version?: string): Promise<SyncInvoiceResult> {
    const result = await this.send(invoiceId, version);
    if (result.inProgress) return result;
    if (!result.retryable) {
      // A press on an outdated card says nothing about the queued version.
      if (!result.stale) this.repo.queuedSends.remove(invoiceId);
      return result;
    }
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return result;
    this.sendQueue.add(invoiceId, invoiceVersion(domain.invoice.raw_json));
    return { ...result, queued: true };
  }

  /** One sync attempt, with its failure counted for /stats. */
  private async send(invoiceId: number, version?: string): Promise<SyncInvoiceResult> {
    const result = await this.iikoSync.sync(invoiceId, version);
    if (result.success || result.inProgress || result.alreadySynced || result.stale || result.rejected) return result;
    const kind = result.retryable ? 'send_no_connection' : result.requiresReview ? 'send_uncertain' : 'send_rejected';
    this.repo.recordEvent(kind, invoiceId, result.message);
    if (result.requiresReview) this.draftSearch.schedule(invoiceId);
    return result;
  }

  qualityReport(days: number): QualityReport {
    const { rows, events, since } = this.repo.getQualityData(days);
    return buildQualityReport(days, rows, events, since);
  }

  private async recognizing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      this.repo.recordEvent('recognition_failed', undefined, err instanceof Error ? err.message : String(err));
      throw err;
    }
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

  /** Links the draft the user confirmed. iiko is read again: the draft may have changed since it was shown. */
  async linkFoundDraft(invoiceId: number, token: string, number: string): Promise<boolean> {
    const search = await this.draftSearch.run(invoiceId);
    if (search?.token !== token || search.outcome.status !== 'found' || search.outcome.document.number !== number) return false;
    if (!this.confirmIikoDraftFound(invoiceId, token, number)) return false;
    this.repo.saveIikoDocument(invoiceId, { warehouse: search.warehouse, number, documentId: search.outcome.document.id });
    return true;
  }

  /**
   * Records a number the user typed in. Without `anyway` only a document that matches the invoice is taken;
   * otherwise the answer says what is wrong, so the user can decide.
   */
  async linkTypedDraft(
    invoiceId: number, token: string, number: string, anyway = false
  ): Promise<{ linked: true } | { linked: false; check?: TypedDraftCheck }> {
    const waits = () => {
      const invoice = this.repo.getInvoice(invoiceId)?.invoice;
      return invoice?.status === 'needs_review' && invoice.iiko_attempt_token === token && !this.isSyncInProgress(invoiceId);
    };
    if (!waits()) return { linked: false };
    const check = await this.lostDrafts.checkNumber(invoiceId, number);
    if (check.status === 'taken' || (check.status !== 'match' && !anyway)) return { linked: false, ...(waits() ? { check } : {}) };
    if (!this.confirmIikoDraftFound(invoiceId, token, number)) return { linked: false };
    if ('documentId' in check) this.repo.saveIikoDocument(invoiceId, { warehouse: check.warehouse, number, documentId: check.documentId });
    return { linked: true };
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
    this.repo.queuedSends.remove(invoiceId);
    return { success: this.repo.updateInvoiceStatus(invoiceId, 'rejected') };
  }

  restoreInvoice(invoiceId: number): { success: boolean; error?: string } {
    const invoice = this.repo.getInvoice(invoiceId)?.invoice;
    if (!invoice) return { success: false, error: 'Накладная не найдена' };
    if (invoice.merged_into) {
      return { success: false, error: `Позиции этого листа уже в накладной #${invoice.merged_into}.` };
    }
    if (!this.repo.restoreRejected(invoiceId)) return { success: false, error: 'Накладная не отклонена, возвращать её не нужно.' };
    return { success: true };
  }

  // --- Cards, photos, sessions -----------------------------------------------

  getInvoiceCard(invoiceId: number): InvoiceCard | null {
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return null;
    const comparison = this.repo.compareWithHistory(domain.data, 'beyni', invoiceId);
    return {
      domain,
      comparison,
      cardText: this.presenter.formatCard(invoiceId, domain.data, comparison, { sent: domain.invoice.status === 'synced' || domain.invoice.status === 'rejected' }),
      editableText: this.presenter.formatEditable(domain.data),
      hasPhoto: this.hasPhoto(domain),
      version: invoiceVersion(domain.invoice.raw_json)
    };
  }

  /** The total and the open checks of an invoice, as HTML. */
  getInvoiceSummary(invoiceId: number): string {
    const domain = this.repo.getInvoice(invoiceId);
    return domain ? this.presenter.formatSummary(domain.data, this.repo.compareWithHistory(domain.data, 'beyni', invoiceId)) : '';
  }

  /**
   * A similar invoice that already went to iiko, so sending this one needs a separate confirmation.
   * The household part of a half-sent invoice was confirmed together with its kitchen part.
   */
  findSentDuplicate(invoiceId: number): number | undefined {
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain || (domain.invoice.status !== 'pending' && domain.invoice.status !== 'confirmed')
      || domain.invoice.iiko_kitchen_document) return undefined;
    return this.repo.checkDuplicate(domain.data, 'beyni', invoiceId, true).duplicateInvoiceId;
  }

  /** Version to send from outside the card; undefined when the invoice has no ordinary send step now. */
  sendableVersion(invoiceId: number): string | undefined {
    const invoice = this.repo.getInvoice(invoiceId)?.invoice;
    if (!invoice || (invoice.status !== 'pending' && invoice.status !== 'confirmed') || invoice.iiko_kitchen_document
      || this.sendQueue.has(invoiceId) || this.isSyncInProgress(invoiceId)) return undefined;
    return invoiceVersion(invoice.raw_json);
  }

  private pdfPath(invoiceId: number): string {
    return path.resolve(this.photosDir, `${invoiceId}.pdf`);
  }

  /** The file an invoice was sent as, when it was a PDF. */
  async originalPdf(invoiceId: number): Promise<Buffer | undefined> {
    const file = await fs.promises.readFile(this.pdfPath(invoiceId)).catch(() => undefined);
    return file?.length ? file : undefined;
  }

  /** Null when the file is fine but its pages could not be drawn: the invoice is still worth reading. */
  private async previewPdf(file: Buffer): Promise<Buffer | null> {
    try {
      return await renderPdf(file);
    } catch (err) {
      if (err instanceof PdfError) throw err;
      console.warn('[Workflow] Не удалось показать страницы PDF:', err);
      return null;
    }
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

  /** Invoices whose photos show this one: itself, then the sheets merged into it. */
  photoSheets(invoiceId: number): number[] {
    return [invoiceId, ...this.repo.getMergedSheets(invoiceId)]
      .filter(id => this.getPhotoFileId(id) || this.getPhotoPath(id));
  }

  private hasPhoto(domain: InvoiceDomainRecord): boolean {
    return Boolean(domain.invoice.photo_file_id || this.photoSheets(domain.invoice.id).length);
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

    // In a group people also talk to each other: only a reply to the bot is an edit there.
    if (input.chatId < 0) return null;
    const session = this.repo.editSessions.get(input.userId);
    if (session?.chatId !== input.chatId) return null;
    // The invoice may have been sent or closed from the Mini App or by a colleague meanwhile.
    const status = this.repo.getInvoice(session.invoiceId)?.invoice.status;
    if (status !== 'pending' && status !== 'confirmed') return null;
    this.repo.editSessions.touch(input.userId);
    return session.invoiceId;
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
}

function isValidImageBuffer(buffer: Buffer): boolean {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true; // JPEG
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true; // PNG
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return true; // WebP
  return false;
}

function defaultIikoTransport(): IikoTransport {
  const client = new IikoClient();
  return client.isConfigured() ? client : new InMemoryIikoTransport({ demo: true });
}
