import { z } from 'zod';

export type WarehouseType = 'kitchen' | 'household';

export const OCR_INVOICE_FIELDS = ['date', 'supplier', 'supplier_invoice_number', 'total_written', 'items'] as const;
export const OCR_ITEM_FIELDS = ['name', 'qty', 'unit', 'price', 'sum'] as const;
export const OcrInvoiceFields = z.array(z.enum(OCR_INVOICE_FIELDS)).optional().catch(undefined)
  .transform(fields => fields?.length ? [...new Set(fields)] : undefined).optional();
export const OcrItemFields = z.array(z.enum(OCR_ITEM_FIELDS)).optional().catch(undefined)
  .transform(fields => fields?.length ? [...new Set(fields)] : undefined).optional();

export const PACKAGE_TARGET_UNITS = ['кг', 'г', 'л', 'мл', 'шт', 'порц'] as const;

export const PackageConversionSchema = z.object({
  supplier: z.string(),
  productId: z.string(),
  sourceQty: z.number().int().positive(),
  sourceUnit: z.string(),
  unitsPerPackage: z.number().finite().positive(),
  targetUnit: z.enum(PACKAGE_TARGET_UNITS),
  containerId: z.string().min(1).optional(),
  containerName: z.string().optional(),
  manual: z.boolean().optional(),
  /** Filled by the bot without a confirmed rule; shown for review until the user accepts or changes it. */
  guess: z.enum(['history', 'price', 'container', 'name']).optional()
}).optional().catch(undefined);

/** Packages the supplier has brought this product in, when the price cannot tell which one it is now. */
export const PackageOptionsSchema = z.object({
  supplier: z.string(), productId: z.string(), sourceUnit: z.string(),
  targetUnit: z.enum(PACKAGE_TARGET_UNITS), units: z.array(z.number().finite().positive()).min(2)
}).optional().catch(undefined);

export const BlankItems = z.array(z.string().trim().min(1)).optional().catch(undefined)
  .transform(names => names?.length ? [...new Set(names)] : undefined).optional();

/** The supplier was filled by the bot; valid while `supplier` still equals `name`. */
export const SupplierGuessSchema = z.object({
  name: z.string(), recognized: z.string(), source: z.enum(['correction', 'similar', 'items'])
}).optional().catch(undefined);

export const InvoiceItemSchema = z.object({
  name: z.preprocess((val) => String(val || 'Товар').trim(), z.string().min(1)),
  qty: z.preprocess((val) => {
    const n = Number(val);
    return isNaN(n) ? 1 : Math.max(0, n);
  }, z.number().finite().nonnegative().default(1)),
  price: z.preprocess((val) => {
    const n = Number(val);
    return isNaN(n) ? 0 : Math.max(0, n);
  }, z.number().finite().nonnegative().default(0)),
  sum: z.preprocess((val) => {
    const n = Number(val);
    return isNaN(n) ? 0 : Math.max(0, n);
  }, z.number().finite().nonnegative().default(0)),
  // Only for the current editor request. Normalization consumes this before persistence.
  amount_input: z.enum(['sum', 'price']).optional(),
  unit: z.string().optional(),
  warehouse: z.preprocess((val) => {
    if (!val) return undefined;
    const s = String(val).toLowerCase();
    if (s.includes('house') || s.includes('хоз')) return 'household';
    if (s.includes('kitchen') || s.includes('кухн')) return 'kitchen';
    return undefined;
  }, z.enum(['kitchen', 'household']).optional()),
  iiko_product_name: z.string().optional(),
  iiko_product_id: z.string().optional(),
  all_glove_sizes: z.boolean().optional(),
  supplier_price: z.object({
    supplier: z.string(), productId: z.string(), date: z.string(), unit: z.string(),
    price: z.number().positive().finite(), filled: z.boolean(), calculatedQty: z.boolean().optional()
  }).optional().catch(undefined),
  iiko_mapping_scope: z.enum(['invoice', 'supplier']).optional().catch(undefined),
  iikoMapping: z.string().optional(),
  package_conversion: PackageConversionSchema,
  package_suggestion: PackageConversionSchema,
  package_options: PackageOptionsSchema,
  ocr_uncertain_fields: OcrItemFields
}).refine(item => item.amount_input !== 'sum' || (
  item.qty > 0 && Number.isFinite(item.sum / item.qty) &&
  Number.isSafeInteger(Math.round(item.sum * 100)) && Math.round(item.sum * 100) / 100 === item.sum
), { path: ['sum'], message: 'Укажите положительное количество и сумму с точностью до копейки' });

export type InvoiceItem = z.infer<typeof InvoiceItemSchema>;

export const InvoiceDataSchema = z.object({
  supplier_invoice_number: z.string().trim().nullish().transform(value => value || undefined).optional(),
  date: z.preprocess((val) => (val == null ? '' : String(val).trim()), z.string().default('')),
  supplier: z.preprocess((val) => (val == null || !String(val).trim() ? 'Не указан' : String(val).trim()), z.string().default('Не указан')),
  warehouse: z.preprocess((val) => {
    const s = String(val || '').toLowerCase();
    if (s.includes('house') || s.includes('хоз')) return 'household';
    return 'kitchen';
  }, z.enum(['kitchen', 'household']).default('kitchen')),
  items: z.preprocess((val) => (Array.isArray(val) ? val : []), z.array(InvoiceItemSchema).default([])),
  total_written: z.preprocess((val) => {
    if (val == null) return null;
    const n = Number(val);
    return isNaN(n) ? null : n;
  }, z.number().finite().nullable().default(null)),
  notes: z.string().optional(),
  model_used: z.string().optional(),
  ocr_uncertain_fields: OcrInvoiceFields,
  /** Names on the paper without a quantity: not delivered, shown on the card and never sent to iiko. */
  blank_items: BlankItems,
  supplier_guess: SupplierGuessSchema,
  /** Only for the current request: the supplier whose rules are already applied to the lines. Never persisted. */
  rules_supplier: z.string().optional()
}).refine(data => Number.isFinite(data.items.reduce((total, item) => total + item.qty * item.price, 0) * 100), {
  path: ['items'],
  message: 'Сумма позиций слишком велика'
});

export type InvoiceData = z.infer<typeof InvoiceDataSchema>;

export type InvoiceStatus = 'pending' | 'confirmed' | 'rejected' | 'synced' | 'needs_review';

export interface InvoiceRecord {
  id: number;
  restaurant_id?: string;
  date: string;
  supplier: string;
  warehouse: WarehouseType;
  total_calculated: number;
  total_written: number | null;
  status: InvoiceStatus;
  iiko_attempt_token?: string | null;
  iiko_kitchen_document?: string | null;
  iiko_document_id?: string | null;
  telegram_user_id?: number | null;
  telegram_chat_id?: number | null;
  telegram_message_id?: number | null;
  card_message_id?: number | null;
  photo_file_id?: string | null;
  local_photo_path?: string | null;
  /** The invoice this sheet was merged into; such a sheet is closed with status 'rejected'. */
  merged_into?: number | null;
  raw_json?: string | null;
  model_used?: string | null;
  created_at: string;
}

export interface InvoiceItemRecord {
  id: number;
  invoice_id: number;
  name: string;
  qty: number;
  price: number;
  sum: number;
  unit?: string;
  warehouse?: WarehouseType;
  iiko_product_name?: string | null;
  iiko_product_id?: string | null;
  created_at: string;
}

export interface InvoiceDomainRecord {
  invoice: InvoiceRecord & { local_photo_path?: string; raw_json?: string };
  items: InvoiceItemRecord[];
  data: InvoiceData;
}

export interface ProductMappingRecord {
  id: number;
  raw_name: string;
  normalized_name: string;
  iiko_product_name: string;
  iiko_product_id?: string | null;
  updated_at: string;
}

export interface PriceComparisonItem {
  name: string;
  currentPrice: number;
  currentQty: number;
  currentSum: number;
  currentUnit?: string;
  previousPrice: number | null;
  previousDate: string | null;
  previousUnit?: string | null;
  deltaRub: number | null;
  deltaPercent: number | null;
  trend: 'up' | 'down' | 'same' | 'new';
  isAnomaly?: boolean;
  anomalyMessage?: string;
}

export interface KnownItemWithUnit {
  name: string;
  unit?: string;
}

export interface ModelUsageStat {
  model: string;
  count: number;
  lastUsed: string;
}

export interface HistoricalComparison {
  isDuplicate: boolean;
  duplicateInvoiceId?: number;
  duplicateDate?: string;
  priceComparisons: PriceComparisonItem[];
  totalPriceDelta: number;
  mathDiscrepancy: boolean;
  discrepancyDiff: number;
}
