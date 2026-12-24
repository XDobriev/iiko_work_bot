import type { ConfirmedSupplierPhoto, RecognitionSource, SupplierItemKey, SupplierItemRule } from '../db/invoices.repo.js';
import { getUnitCategory, normalizeIikoName } from '../iiko/matcher.js';
import { isLocalStandInId } from '../iiko/stand-in-ids.js';
import { InvoiceDataSchema, type InvoiceItem, type WarehouseType } from '../types/index.js';
import { normalizeInvoiceDate } from './invoice-date.js';
import { hasUncheckedSupplier, roundMoney } from './invoice-rules.js';

type Packaging = Required<Pick<SupplierItemRule, 'targetUnit' | 'unitsPerPackage'>> & { containerId?: string };
type Observation = {
  id: number; date: string | null; productId: string;
  /** Who stands behind the package: a person, a marked guess sent unchanged, or nobody (filled silently). */
  package?: Packaging & { by?: 'person' | 'guess'; unitPrice: number };
  warehouse?: WarehouseType; sourcePrice?: number;
};
type LearningReset = { productThrough: number; packageThrough: number };
type LearnedRule = SupplierItemKey & { productId: string; warehouse?: WarehouseType; prior?: { date: string; price: number } };

/** A package this supplier brings the product in: how much it holds, on how many dates it was approved, the last price per unit. */
export type PackageVariant = Packaging & { dates: number; unitPrice: number };
export type PackageChoice =
  | { kind: 'use'; variant: PackageVariant; sure: boolean; priceDiffers: boolean }
  | { kind: 'choose'; variants: PackageVariant[] };

const SURE_DATES = 2;
const PRICE_TOLERANCE = 0.2;

export function isSizedGlove(name: string): boolean {
  return /^перчатки (?:размер )?(?:xxs|xs|s|m|м|l|xl|xxl|xxxl)$/i.test(normalizeIikoName(name));
}

const gloveFamily = 'перчатки · все размеры';

// Explicit restaurant decisions for the first import, before confirmed photos exist.
export const approvedGloves = [
  { supplier: 'ИП Оздоев (Пчелка)', product: '|Т| Перчатки черные', sourceUnit: 'уп', unit: 'шт' }
];

function itemKey(name: string, unit = ''): string {
  return JSON.stringify([normalizeIikoName(name), normalizeIikoName(unit)]);
}

function uniqueNames<T extends { name: string }>(items: T[]): Map<string, T | null> {
  const found = new Map<string, T | null>();
  for (const item of items) {
    if (typeof item?.name !== 'string') continue;
    const name = normalizeIikoName(item.name);
    if (name) found.set(name, found.has(name) ? null : item);
  }
  return found;
}

/** Index only unequivocal lines from fully synced photo invoices of this supplier. */
export function collectSupplierObservations(history: Iterable<ConfirmedSupplierPhoto>): Map<string, Observation[]> {
  const observations = new Map<string, Observation[]>();
  for (const { id, date, source, approved } of history) {
    let recognized: RecognitionSource;
    let verified;
    try {
      recognized = JSON.parse(source) as RecognitionSource;
      if (!Array.isArray(recognized?.items)) continue;
      verified = InvoiceDataSchema.safeParse(JSON.parse(approved));
    } catch { continue; }
    if (!verified.success || hasUncheckedSupplier(verified.data)) continue;

    const confirmed = uniqueNames(verified.data.items);
    for (const [name, original] of uniqueNames(recognized.items)) {
      const final = confirmed.get(name);
      const productId = final?.iiko_product_id;
      if (!original || !final || !productId || isLocalStandInId(productId)) continue;
      if (original.unit != null && typeof original.unit !== 'string') continue;
      if (original.ocr_uncertain_fields?.includes('name')) continue;
      const originalSum = roundMoney(original.sum || original.qty * original.price);
      const verifiedSum = roundMoney(final.sum || final.qty * final.price);
      if (!(verifiedSum > 0) || (originalSum > 0 && originalSum !== verifiedSum)) continue;

      const entry: Observation = { id, date: normalizeInvoiceDate(date), productId, warehouse: final.warehouse };
      const target = final.unit?.trim().toLowerCase();
      const conversion = final.package_conversion;
      const reliableQty = original.qty > 0 && !final.supplier_price?.calculatedQty
        && !original.ocr_uncertain_fields?.some(f => f === 'qty' || f === 'unit');
      if (reliableQty && originalSum > 0 && !final.supplier_price?.filled
        && (final.qty === original.qty || conversion?.sourceQty === original.qty || getUnitCategory(original.unit) === 'piece')) {
        entry.sourcePrice = verifiedSum / original.qty;
      }
      if (reliableQty && !original.ocr_uncertain_fields?.length && getUnitCategory(original.unit) === 'piece'
        && originalSum > 0 && Number.isSafeInteger(original.qty) && original.qty > 0 && final.qty > 0
        && (target === 'кг' || target === 'г' || target === 'л' || target === 'мл'
          || ((target === 'шт' || target === 'порц') && (conversion?.containerId || target !== original.unit)))) {
        const unitsPerPackage = Number((final.qty / original.qty).toPrecision(10));
        if (Number.isFinite(unitsPerPackage) && unitsPerPackage > 0) {
          entry.package = {
            targetUnit: target, unitsPerPackage, containerId: conversion?.containerId, unitPrice: verifiedSum / final.qty,
            by: !conversion || conversion.manual ? 'person' : conversion.guess ? 'guess' : undefined
          };
        }
      }
      const key = itemKey(original.name, original.unit);
      const existing = observations.get(key) || [];
      existing.push(entry);
      observations.set(key, existing);
      if (final.all_glove_sizes && isSizedGlove(name)) {
        const familyKey = itemKey(gloveFamily, original.unit);
        const family = observations.get(familyKey) || [];
        family.push({ id, date: entry.date, productId, warehouse: entry.warehouse,
          package: final.unit === 'шт' && original.qty === final.qty && original.unit === 'уп'
            ? { unitsPerPackage: 1, targetUnit: 'шт', by: 'person', unitPrice: verifiedSum / final.qty } : undefined });
        observations.set(familyKey, family);
      }
    }
  }
  return observations;
}

/** The product, warehouse and last price of a line with this exact name and unit. Packages belong to the product, see packageVariants. */
export function learnedSupplierRule(
  key: SupplierItemKey, observations: Map<string, Observation[]>, reset?: LearningReset, invoiceDate?: string
): LearnedRule | undefined {
  const exact = observations.get(itemKey(key.item, key.sourceUnit));
  const family = isSizedGlove(key.item) ? observations.get(itemKey(gloveFamily, key.sourceUnit)) : undefined;
  const candidates = (exact ?? family)?.filter(entry => entry.id > (reset?.productThrough ?? 0));
  if (!candidates?.length) return undefined;
  const productId = candidates[0].productId;
  if (candidates.some(entry => entry.productId !== productId)) return undefined;
  const result: LearnedRule = { ...key, productId };
  if (candidates.every(entry => entry.warehouse === candidates[0].warehouse)) result.warehouse = candidates[0].warehouse;
  const cutoff = normalizeInvoiceDate(invoiceDate);
  const previous = candidates.filter(e => cutoff && e.date && e.date < cutoff && e.sourcePrice)
    .sort((a,b) => b.date!.localeCompare(a.date!));
  const last = previous[0];
  if (last?.date && last.sourcePrice && !previous.some(e => e.date === last.date && e.sourcePrice !== last.sourcePrice)) {
    result.prior = { date: last.date, price: last.sourcePrice };
  }

  // A price per package says nothing when the packages were different.
  const sizes = new Set(candidates.flatMap(entry =>
    entry.package && entry.id > (reset?.packageThrough ?? 0) ? [entry.package.unitsPerPackage] : []));
  if (sizes.size > 1) delete result.prior;
  return result;
}

/** Packages of one product in approved invoices of the supplier, newer than `through`, whatever the lines were called. */
export function packageVariants(observations: Map<string, Observation[]>, productId: string, through = 0): PackageVariant[] {
  const seen = [...observations.values()].flat()
    .flatMap(({ id, date, productId: product, package: pack }) => pack && date && product === productId && id > through ? [{ id, date, ...pack }] : [])
    .sort((a, b) => a.id - b.id);
  const sizeOf = (pack: Packaging) => `${pack.unitsPerPackage} ${pack.targetUnit}`;
  // A person who corrected the package overrules what the bot had filled in before.
  const corrected = seen.filter(entry => entry.by === 'person').at(-1);
  const valid = seen.filter(entry => entry.by === 'person' || !corrected || entry.id > corrected.id || sizeOf(entry) === sizeOf(corrected));

  const variants = new Map<string, PackageVariant & { on: Set<string>; latest: string }>();
  for (const { date, by, unitsPerPackage, targetUnit, containerId, unitPrice } of valid) {
    const size = sizeOf({ unitsPerPackage, targetUnit });
    const variant = variants.get(size) ?? { unitsPerPackage, targetUnit, dates: 0, unitPrice, on: new Set<string>(), latest: date };
    if (by) variant.on.add(date);
    if (date >= variant.latest) Object.assign(variant, { latest: date, unitPrice });
    if (containerId) variant.containerId = containerId;
    variants.set(size, variant);
  }
  return [...variants.values()].filter(variant => variant.on.size)
    .map(({ on, latest: _latest, ...variant }) => ({ ...variant, dates: on.size }))
    .sort((a, b) => a.unitsPerPackage - b.unitsPerPackage);
}

/** Picks the package by the price per unit. `amount` is the weight or volume written in the line name, it settles the choice. */
export function choosePackage(variants: PackageVariant[], line: { qty: number; sum: number; amount?: number }): PackageChoice | undefined {
  const options = line.amount ? variants.filter(variant => variant.unitsPerPackage === line.amount) : variants;
  if (!options.length) return undefined;
  const similar = options.filter(({ unitsPerPackage, unitPrice }) => {
    const now = line.sum / (line.qty * unitsPerPackage);
    return Math.abs(now - unitPrice) <= unitPrice * PRICE_TOLERANCE + 1e-9;
  });
  if (options.length > 1 && similar.length !== 1) return { kind: 'choose', variants: options };
  const variant = similar[0] ?? options[0];
  return { kind: 'use', variant, sure: similar.length === 1 && variant.dates >= SURE_DATES, priceDiffers: !similar.length };
}

/** Never replace a printed price. A missing value stays marked for review. */
export function applySupplierPrice(item: InvoiceItem, rule: LearnedRule): void {
  if (!rule.prior || !item.unit || item.ocr_uncertain_fields?.some(f => f === 'name' || f === 'unit')) return;
  const { price, date } = rule.prior;
  if (item.sum > 0 && item.price > 0 && roundMoney(price) === roundMoney(item.price)
    && roundMoney(item.qty * item.price) !== roundMoney(item.sum)
    && !item.ocr_uncertain_fields?.some(f => f !== 'qty')) {
    const qty = item.sum / item.price;
    if (Number.isSafeInteger(qty) && qty > 0) {
      item.qty = qty;
      item.supplier_price = { supplier: rule.supplier, productId: rule.productId, price, date, unit: item.unit, filled: false, calculatedQty: true };
      item.ocr_uncertain_fields = ['qty'];
    }
    return;
  }
  if (item.qty <= 0 || item.ocr_uncertain_fields?.includes('qty')) return;
  const filled = !item.price && !item.sum;
  if (!item.price && item.sum > 0) item.price = item.sum / item.qty;
  if (filled) {
    item.price = price;
    item.sum = roundMoney(item.qty * price);
    item.ocr_uncertain_fields = [...new Set([...(item.ocr_uncertain_fields || []), 'price' as const])];
  }
  item.supplier_price = { supplier: rule.supplier, productId: rule.productId, price, date, unit: item.unit, filled };
}
