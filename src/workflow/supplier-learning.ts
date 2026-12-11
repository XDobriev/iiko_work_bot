import type { ConfirmedSupplierPhoto, RecognitionSource, SupplierItemKey, SupplierItemRule } from '../db/invoices.repo.js';
import { getUnitCategory, normalizeIikoName } from '../iiko/matcher.js';
import { isLocalStandInId } from '../iiko/stand-in-ids.js';
import { InvoiceDataSchema } from '../types/index.js';
import { normalizeInvoiceDate } from './invoice-date.js';
import { roundMoney } from './invoice-rules.js';

type Packaging = Required<Pick<SupplierItemRule, 'targetUnit' | 'unitsPerPackage'>>;
type Observation = { id: number; date: string | null; productId: string; package?: Packaging };
type LearningReset = { productThrough: number; packageThrough: number };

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
    if (!verified.success) continue;

    const confirmed = uniqueNames(verified.data.items);
    for (const [name, original] of uniqueNames(recognized.items)) {
      const final = confirmed.get(name);
      const productId = final?.iiko_product_id;
      if (!original || !final || !productId || isLocalStandInId(productId)) continue;
      if (original.unit != null && typeof original.unit !== 'string') continue;
      if (original.ocr_uncertain_fields?.includes('name') || recognized.ocr_uncertain_fields?.includes('items')) continue;
      const originalSum = roundMoney(original.sum || original.qty * original.price);
      if (!(originalSum > 0) || originalSum !== roundMoney(final.sum || final.qty * final.price)) continue;

      const entry: Observation = { id, date: normalizeInvoiceDate(date), productId };
      const target = final.unit?.trim().toLowerCase();
      const explicitCount = final.package_conversion ? final.package_conversion.manual === true : true;
      if (explicitCount && !original.ocr_uncertain_fields?.length && getUnitCategory(original.unit) === 'piece'
        && Number.isSafeInteger(original.qty) && original.qty > 0 && final.qty > 0
        && (target === 'кг' || target === 'г' || target === 'л' || target === 'мл')) {
        const unitsPerPackage = Number((final.qty / original.qty).toPrecision(10));
        if (Number.isFinite(unitsPerPackage) && unitsPerPackage > 0) entry.package = { targetUnit: target, unitsPerPackage };
      }
      const key = itemKey(original.name, original.unit);
      const existing = observations.get(key) || [];
      existing.push(entry);
      observations.set(key, existing);
    }
  }
  return observations;
}

/** A single example is shown as a suggestion. The same factor on two dates can be prefilled. */
export function learnedSupplierRule(
  key: SupplierItemKey, observations: Map<string, Observation[]>, reset?: LearningReset
): (SupplierItemRule & { confirmationDates: number }) | undefined {
  const candidates = observations.get(itemKey(key.item, key.sourceUnit))?.filter(entry => entry.id > (reset?.productThrough ?? 0));
  if (!candidates?.length) return undefined;
  const productId = candidates[0].productId;
  if (candidates.some(entry => entry.productId !== productId)) return undefined;

  const variants = new Map<string, { packaging: Packaging; dates: Set<string> }>();
  for (const entry of candidates) {
    if (!entry.package || !entry.date || entry.id <= (reset?.packageThrough ?? 0)) continue;
    const identity = JSON.stringify(entry.package);
    const variant = variants.get(identity) || { packaging: entry.package, dates: new Set<string>() };
    variant.dates.add(entry.date);
    variants.set(identity, variant);
  }
  if (variants.size !== 1) return { ...key, productId, confirmationDates: 0 };
  const [variant] = variants.values();
  return { ...key, productId, ...variant.packaging, confirmationDates: variant.dates.size };
}
