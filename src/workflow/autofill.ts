import {
  convertMetricAmount, findUniqueIikoName, getUnitCategory, levenshteinDistance, metricUnitFactor, normalizeIikoName,
  type CatalogContainer, type CatalogProduct
} from '../iiko/matcher.js';
import type { InvoiceData } from '../types/index.js';

/**
 * Best guesses for fields the photo or iiko does not settle. Every guess is marked
 * in the invoice for review, and anything with two possible answers stays unfilled.
 */

export interface ConfirmedSupplier {
  /** What the photo said; absent when the invoice had no readable supplier. */
  recognized?: string;
  approved: string;
  items: string[];
}

type SupplierGuessSource = NonNullable<InvoiceData['supplier_guess']>['source'];

const LEGAL_FORMS = new Set(['ип', 'ооо', 'оао', 'зао', 'пао', 'ао', 'тд', 'кфх', 'гк']);

function nameWords(name: string): string[] {
  return normalizeIikoName(name).split(' ').filter(word => word.length > 1 && !LEGAL_FORMS.has(word) && !/^\d+$/.test(word));
}

function similarWord(a: string, b: string): boolean {
  if (a === b) return true;
  const length = Math.min(a.length, b.length);
  if (length < 4) return false;
  return levenshteinDistance(a, b) <= (length >= 6 ? 2 : 1);
}

/** Every word of the shorter name is found in the other one: «ИП Озодов» and «ИП Оздоев (Пчелка)». */
function similarNames(a: string, b: string): boolean {
  const [short, long] = [nameWords(a), nameWords(b)].sort((x, y) => x.length - y.length);
  return short.some(word => word.length >= 4) && short.every(word => long.some(other => similarWord(word, other)));
}

const only = <T>(values: T[]): T | undefined => values.length === 1 ? values[0] : undefined;

/** Exact name, then an approved past correction, then the only similar name, then the usual supplier of these items. */
export function resolveSupplier(
  recognized: string, uncertain: boolean, items: string[], suppliers: Array<{ name: string }>, history: ConfirmedSupplier[]
): { name: string; source?: SupplierGuessSource } | undefined {
  const exact = findUniqueIikoName(suppliers, recognized);
  if (exact) return { name: exact.name };

  const wanted = normalizeIikoName(recognized);
  const readable = Boolean(wanted) && wanted !== 'не указан';
  if (readable) {
    const corrected = new Map(history
      .filter(entry => entry.recognized && normalizeIikoName(entry.recognized) === wanted)
      .map(entry => [normalizeIikoName(entry.approved), entry.approved]));
    if (corrected.size) {
      const approved = only([...corrected.values()]);
      const supplier = approved && findUniqueIikoName(suppliers, approved);
      return supplier ? { name: supplier.name, source: 'correction' } : undefined;
    }
    const similar = suppliers.filter(supplier => similarNames(recognized, supplier.name));
    if (similar.length) return similar.length === 1 ? { name: similar[0].name, source: 'similar' } : undefined;
    if (!uncertain) return undefined;
  }

  const wantedItems = new Set(items.map(normalizeIikoName).filter(Boolean));
  const known = new Map<string, Set<string>>();
  for (const entry of history) {
    const supplier = findUniqueIikoName(suppliers, entry.approved);
    if (!supplier) continue;
    const bought = known.get(supplier.name) || new Set<string>();
    for (const item of entry.items) {
      const name = normalizeIikoName(item);
      if (wantedItems.has(name)) bought.add(name);
    }
    known.set(supplier.name, bought);
  }
  const usual = only([...known].filter(([, bought]) => bought.size >= 2 && bought.size * 2 >= wantedItems.size));
  return usual ? { name: usual[0], source: 'items' } : undefined;
}

const BOX = /^(?:ящ|кор)/i;
const PACKAGE = /^(?:уп|пач|ящ|кор)/i;
/** A number with a unit that is not part of «2х1,8 кг», «5-7 кг», «1/5 кг» or «за 1 кг». */
const NAME_AMOUNT = /(\d+(?:[.,]\d+)?)\s*(кг|гр|г|мл|л)(?![а-яёa-z])/gi;

export function amountInName(name: string, unit: string): number | undefined {
  const found = only([...name.matchAll(NAME_AMOUNT)]);
  if (!found || /(?:[\d.,\-–—xх×*/]|(?:^|\s)за)\s*$/i.test(name.slice(0, found.index))) return undefined;
  if (getUnitCategory(found[2]) !== getUnitCategory(unit)) return undefined;
  const { qty } = convertMetricAmount(Number(found[1].replace(',', '.')), 0, metricUnitFactor(found[2], unit));
  return qty > 0 ? qty : undefined;
}

/** How much of the iiko unit one package holds: the only container of the product, or the amount printed in the name. */
export function guessPackage(name: string, unit: string | undefined, product: CatalogProduct):
  { unitsPerPackage: number; container?: CatalogContainer; guess: 'container' | 'name' } | undefined {
  if (!unit || !product.unit || unit === product.unit || getUnitCategory(unit) !== 'piece') return undefined;
  const category = getUnitCategory(product.unit);
  if (category === 'unknown' || (category === 'piece' && !PACKAGE.test(unit))) return undefined;
  const amount = category === 'piece' ? undefined : amountInName(name, product.unit);
  const container = only(product.containers || []);
  if (container && container.count > 0 && (!BOX.test(container.name) || BOX.test(unit))) {
    if (amount && amount !== container.count) return undefined;
    return { unitsPerPackage: container.count, container, guess: 'container' };
  }
  return amount && (product.containers?.length || 0) <= 1 ? { unitsPerPackage: amount, guess: 'name' } : undefined;
}
