import { InvoiceData, InvoiceDataSchema, InvoiceItem, WarehouseType } from '../types/index.js';
import { convertMetricAmount, normalizeIikoName } from '../iiko/matcher.js';
import { classifyItemWarehouse, partitionItemsByWarehouse } from './warehouse-classifier.js';

/**
 * Pure invoice rules: line sums, totals, normalization and the edit strategies
 * that turn "current InvoiceData + user input" into the next InvoiceData.
 * No I/O here — persistence happens in InvoicesRepository.commitEdit.
 */

export { roundMoney, lineSum, isRoundedReceiptSum, hasAmountConflict, invoiceTotal } from '../shared/amounts.js';
import { lineSum, roundMoney } from '../shared/amounts.js';

export function currentPackageConversion(item: InvoiceItem, supplier: string) {
  const conversion = item.package_conversion;
  if (!conversion || conversion.supplier !== supplier || conversion.productId !== item.iiko_product_id
    || conversion.targetUnit !== item.unit) return undefined;
  const { qty } = convertMetricAmount(conversion.sourceQty, 0, conversion.unitsPerPackage);
  return qty === item.qty ? conversion : undefined;
}

export function currentPackageSuggestion(item: InvoiceItem, supplier: string) {
  const suggestion = item.package_suggestion;
  return suggestion && suggestion.supplier === supplier && suggestion.productId === item.iiko_product_id
    && suggestion.sourceUnit === item.unit && suggestion.sourceQty === item.qty ? suggestion : undefined;
}

export function currentPackageOptions(item: InvoiceItem, supplier: string) {
  const options = item.package_options;
  return options && options.supplier === supplier && options.productId === item.iiko_product_id
    && options.sourceUnit === item.unit ? options : undefined;
}

/** The bot chose this supplier and nobody has confirmed it. A repeated approved correction counts as checked. */
export function hasUncheckedSupplier(data: InvoiceData): boolean {
  return Boolean(data.supplier_guess && data.supplier_guess.name === data.supplier && data.supplier_guess.source !== 'correction');
}

/** Paper lines without a quantity that nobody has added to the invoice since. */
export function openBlankItems(data: InvoiceData): string[] {
  const added = new Set(data.items.map(item => normalizeIikoName(item.name)));
  return (data.blank_items ?? []).filter(name => !added.has(normalizeIikoName(name)));
}

/** Restore document quantities when the draft is switched to a different supplier. A package the user chose stays. */
export function removePreviousSupplierRules(input: InvoiceData, previousSupplier: string): InvoiceData {
  const { rules_supplier: applied = previousSupplier, ...data } = input;
  if (normalizeIikoName(data.supplier) === normalizeIikoName(applied)) return data;
  return { ...data, items: data.items.map(item => {
    const conversion = currentPackageConversion(item, applied);
    if (conversion?.manual) {
      return { ...item, supplier_price: undefined, package_conversion: { ...conversion, supplier: data.supplier },
        iiko_mapping_scope: item.iiko_mapping_scope && 'invoice' as const };
    }
    const source = conversion ? { qty: conversion.sourceQty, unit: conversion.sourceUnit,
      price: lineSum(item) / conversion.sourceQty, package_conversion: undefined } : {};
    const product = item.iiko_mapping_scope === 'supplier'
      ? { iiko_product_id: undefined, iiko_product_name: undefined, iikoMapping: undefined, iiko_mapping_scope: undefined }
      : {};
    const price = item.supplier_price?.filled ? { price: 0, sum: 0 } : {};
    return { ...item, ...source, ...product, ...price, supplier_price: undefined,
      all_glove_sizes: item.iiko_mapping_scope === 'invoice' ? item.all_glove_sizes : undefined };
  }) };
}

/**
 * Documents with VAT print the exact line sum and a unit price rounded to kopecks, so qty × price misses the sum a little.
 * The sum wins. A bigger difference is a real contradiction and stays for the user.
 */
export function priceFromPrintedSum(item: InvoiceItem): InvoiceItem {
  const { qty, price, sum } = item;
  return qty > 0 && price > 0 && sum > 0 && Math.abs(qty * price - sum) <= qty * 0.005 + 0.01
    ? { ...item, price: sum / qty } : item;
}

/** Enforces schema invariants: non-negative qty/price, recomputed sums, warehouse and unit per line. */
export function normalizeInvoiceData(data: InvoiceData, previous?: InvoiceData): InvoiceData {
  const fallbackWh: WarehouseType = data.warehouse || 'kitchen';
  const items = (data.items || []).map(({ amount_input, ...item }, index) => {
    const qty = typeof item.qty === 'number' && !isNaN(item.qty) ? Math.max(0, item.qty) : 0;
    const price = amount_input === 'sum' && qty > 0 ? roundMoney(item.sum) / qty
      : typeof item.price === 'number' && !isNaN(item.price) ? Math.max(0, item.price) : 0;
    // A header or mapping edit must not silently resolve contradictory figures on paper.
    const old = previous?.items.length === data.items.length ? previous.items[index]
      : previous?.items.find(row => row.name === item.name && row.qty === qty && row.price === price);
    const keepSum = !amount_input && old && old.qty === qty && old.price === price && old.sum > 0;
    return {
      ...item,
      qty,
      price,
      sum: keepSum ? old.sum : roundMoney(qty * price),
      warehouse: item.warehouse || classifyItemWarehouse(item.name, undefined, fallbackWh),
      unit: item.unit || undefined,
      supplier_price: item.supplier_price?.productId === item.iiko_product_id && item.supplier_price?.supplier === data.supplier
        ? item.supplier_price : undefined,
      package_conversion: currentPackageConversion(item, data.supplier),
      package_suggestion: currentPackageSuggestion(item, data.supplier),
      package_options: currentPackageOptions(item, data.supplier)
    };
  });

  const { rules_supplier: _applied, supplier_guess: guess, ...fields } = data;
  const candidate = { ...fields, ...(guess?.name === data.supplier ? { supplier_guess: guess } : {}), warehouse: fallbackWh, items };
  const parsed = InvoiceDataSchema.safeParse(candidate);
  return parsed.success ? parsed.data : candidate;
}

export function haveItemsChanged(a: InvoiceItem[], b: InvoiceItem[]): boolean {
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    const itemA = a[i];
    const itemB = b[i];
    if (
      itemA.name !== itemB.name ||
      itemA.qty !== itemB.qty ||
      itemA.price !== itemB.price ||
      lineSum(itemA) !== lineSum(itemB) ||
      (itemA.warehouse || 'kitchen') !== (itemB.warehouse || 'kitchen') ||
      itemA.unit !== itemB.unit ||
      (itemA.iiko_product_name || '') !== (itemB.iiko_product_name || '') ||
      (itemA.iiko_product_id || '') !== (itemB.iiko_product_id || '') ||
      itemA.iiko_mapping_scope !== itemB.iiko_mapping_scope ||
      Boolean(itemA.all_glove_sizes) !== Boolean(itemB.all_glove_sizes) ||
      JSON.stringify(itemA.package_conversion ?? null) !== JSON.stringify(itemB.package_conversion ?? null)
    ) {
      return true;
    }
  }
  return false;
}

/** True when `next` differs from `prev` in anything the user can see or iiko receives. */
export function hasInvoiceChanged(prev: InvoiceData, next: InvoiceData): boolean {
  return (
    haveItemsChanged(next.items, prev.items) ||
    next.supplier !== prev.supplier ||
    Boolean(next.supplier_guess) !== Boolean(prev.supplier_guess) ||
    next.supplier_invoice_number !== prev.supplier_invoice_number ||
    next.date !== prev.date ||
    next.warehouse !== prev.warehouse ||
    (next.total_written ?? null) !== (prev.total_written ?? null) ||
    (next.notes || '') !== (prev.notes || '')
  );
}

/** Removes the line at `index`. Returns null for an out-of-range index. */
export function removeItemAt(
  data: InvoiceData,
  index: number
): { data: InvoiceData; removedItem: InvoiceItem } | null {
  if (!Number.isInteger(index) || index < 0 || index >= data.items.length) return null;
  const items = [...data.items];
  const [removedItem] = items.splice(index, 1);
  return { data: { ...data, items }, removedItem };
}

/** Moves the whole invoice (header and every line) to `target`, by default to the warehouse its lines are not on. */
export function toggleInvoiceWarehouse(data: InvoiceData, target?: WarehouseType): { data: InvoiceData; warehouse: WarehouseType } {
  const { kitchen, household, isMixed } = partitionItemsByWarehouse(data.items, data.warehouse);
  const current = isMixed || !data.items.length ? data.warehouse : household.length > kitchen.length ? 'household' : 'kitchen';
  const warehouse: WarehouseType = target ?? (current === 'household' ? 'kitchen' : 'household');
  return {
    warehouse,
    data: { ...data, warehouse, items: data.items.map(it => ({ ...it, warehouse })) }
  };
}
