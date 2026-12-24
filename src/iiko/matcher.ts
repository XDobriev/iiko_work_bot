import { isLocalStandInId } from './stand-in-ids.js';

export interface CatalogContainer {
  id: string;
  name: string;
  /** Number of this product's main units in one container. */
  count: number;
}

export interface CatalogProduct {
  id: string;
  name: string;
  unit?: string;
  containers?: CatalogContainer[];
  type?: string;
  isDeleted?: boolean;
}

export interface ProductMappingStore {
  findProductMapping(rawName: string): { iikoProductName: string; iikoProductId?: string } | null;
  saveProductMapping(rawName: string, iikoProductName: string, iikoProductId?: string): void;
}

export type MatchSource = 'mapping' | 'exact' | 'tokens' | 'fuzzy';
export type UnitCategory = 'weight' | 'volume' | 'piece' | 'unknown';
export type MatchStatus = 'matched' | 'needs_selection' | 'not_found';

export interface ProductMatch {
  product: CatalogProduct;
  score: number;
  source: MatchSource;
  unitMismatch: boolean;
  unitWarning?: string;
}

export interface ProductSuggestion {
  product: CatalogProduct;
  score: number;
}

export interface ItemMatchAnalysis {
  status: MatchStatus;
  match: ProductMatch | null;
  suggestions: ProductSuggestion[];
}

export function normalizeIikoName(name: string): string {
  return name
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\|[^|]*\|/g, ' ')
    .replace(/[*«»"'()[\],.:;!?-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findUniqueIikoName<T extends { name: string }>(entities: T[], name: string): T | undefined {
  const wanted = normalizeIikoName(name);
  if (!wanted || wanted === 'не указан') return undefined;
  const matches = entities.filter(entity => normalizeIikoName(entity.name) === wanted);
  return matches.length === 1 ? matches[0] : undefined;
}

export function tokenizeName(name: string): string[] {
  const norm = normalizeIikoName(name);
  return norm
    .split(' ')
    .map(t => t.trim())
    .filter(t => t.length > 0);
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = i;
    for (let j = 1; j <= b.length; j++) {
      const val = a[i - 1] === b[j - 1] ? row[j - 1] : Math.min(row[j - 1], prev, row[j]) + 1;
      row[j - 1] = prev;
      prev = val;
    }
    row[b.length] = prev;
  }
  return row[b.length];
}

function normalizeUnit(unit?: string): string {
  return (unit || '').toLowerCase().replace(/[^a-zа-яё]/gi, '');
}

export function getUnitCategory(unit?: string): UnitCategory {
  const u = normalizeUnit(unit);
  if (!u) return 'unknown';

  if (['кг', 'г', 'гр', 'килограмм', 'килограмма', 'килограммов', 'грамм', 'грамма', 'граммов', 'kg', 'g'].includes(u) || u.startsWith('килограмм') || u.startsWith('грамм')) {
    return 'weight';
  }
  if (['л', 'мл', 'литр', 'литра', 'литров', 'миллилитр', 'миллилитра', 'миллилитров', 'l', 'ml'].includes(u) || u.startsWith('литр') || u.startsWith('миллилитр')) {
    return 'volume';
  }
  if (u === 'кор' || ['шт', 'бан', 'банка', 'бут', 'бутылка', 'уп', 'упаковка', 'пач', 'пачка', 'ящ', 'ящик', 'короб', 'порц', 'порция', 'рулон', 'вед', 'меш', 'канистр', 'лот', 'пак', 'фляг', 'сет', 'туб', 'флак'].some(x => u.startsWith(x))) {
    return 'piece';
  }
  return 'unknown';
}

export function metricUnitFactor(rawUnit?: string, catalogUnit?: string): number {
  const category = getUnitCategory(rawUnit);
  if ((category !== 'weight' && category !== 'volume') || category !== getUnitCategory(catalogUnit)) return 1;
  const usesSmallUnit = (unit?: string) => /^(?:г|гр|g|мл|ml|грамм.*|миллилитр.*)$/.test(normalizeUnit(unit));
  if (usesSmallUnit(rawUnit) === usesSmallUnit(catalogUnit)) return 1;
  return usesSmallUnit(rawUnit) ? 0.001 : 1000;
}

export function convertMetricAmount(qty: number, price: number, factor: number): { qty: number; price: number } {
  if (factor === 1) return { qty, price };
  return {
    qty: Number((qty * factor).toPrecision(15)),
    price: Number((price / factor).toPrecision(15))
  };
}

export function checkUnitMismatch(rawUnit?: string, catalogUnit?: string): { mismatch: boolean; warning?: string } {
  if (!rawUnit || !catalogUnit) {
    return { mismatch: false };
  }
  const catRaw = getUnitCategory(rawUnit);
  const catCatalog = getUnitCategory(catalogUnit);

  const distinctCounts = catRaw === 'piece' && catCatalog === 'piece' &&
    normalizeUnit(rawUnit).slice(0, 3) !== normalizeUnit(catalogUnit).slice(0, 3)
    && ![normalizeUnit(rawUnit), normalizeUnit(catalogUnit)].every(u => u.startsWith('шт'));
  if (distinctCounts || (catRaw !== 'unknown' && catCatalog !== 'unknown' && catRaw !== catCatalog)) {
    return {
      mismatch: true,
      warning: `Внимание: расхождение единиц! В накладной: «${rawUnit}», в номенклатуре iiko: «${catalogUnit}».`
    };
  }
  return { mismatch: false };
}

export class ProductCatalogMatcher {
  private products: CatalogProduct[];
  private mappingStore?: ProductMappingStore;
  private byExactRawName = new Map<string, CatalogProduct>();
  private byName = new Map<string, CatalogProduct>();
  private byId = new Map<string, CatalogProduct>();

  constructor(products: CatalogProduct[], mappingStore?: ProductMappingStore) {
    this.products = products.filter(p => !p.isDeleted);
    this.mappingStore = mappingStore;
    const preferNew = (existing: CatalogProduct | undefined, candidate: CatalogProduct): boolean =>
      !existing || (existing.type !== 'GOODS' && candidate.type === 'GOODS');
    for (const product of this.products) {
      const exactRaw = product.name.trim().toLowerCase();
      if (exactRaw && preferNew(this.byExactRawName.get(exactRaw), product)) {
        this.byExactRawName.set(exactRaw, product);
      }
      const name = normalizeIikoName(product.name);
      if (name && preferNew(this.byName.get(name), product)) {
        this.byName.set(name, product);
      }
      if (!this.byId.has(product.id)) this.byId.set(product.id, product);
    }
  }

  /** Resolves an explicit product by id/raw name/normalized name; if id conflicts with a new name, asks to re-select. */
  private resolveProduct(name?: string, id?: string): CatalogProduct | undefined {
    const trimmed = name?.trim() || '';
    const exactRaw = trimmed ? this.byExactRawName.get(trimmed.toLowerCase()) : undefined;
    if (id && !isLocalStandInId(id)) {
      const byId = this.byId.get(id);
      if (byId) {
        if (!trimmed || byId.name.trim().toLowerCase() === trimmed.toLowerCase()) {
          return byId;
        }
        if (!exactRaw && normalizeIikoName(byId.name) === normalizeIikoName(trimmed)) {
          return byId;
        }
      }
    }
    if (exactRaw) return exactRaw;
    return trimmed ? this.byName.get(normalizeIikoName(trimmed)) : undefined;
  }

  private findStoredMapping(rawName: string, normQuery: string): CatalogProduct | undefined {
    if (!this.mappingStore) return undefined;
    const mapping = this.mappingStore.findProductMapping(rawName) || this.mappingStore.findProductMapping(normQuery);
    if (!mapping) return undefined;
    // Legacy offline mappings saved stand-in ids (known-*, map-*) pointing back to the scanned name.
    if (isLocalStandInId(mapping.iikoProductId) && normalizeIikoName(mapping.iikoProductName) === normQuery) {
      return undefined;
    }
    return this.resolveProduct(mapping.iikoProductName, mapping.iikoProductId);
  }

  private findExactMatch(normQuery: string): CatalogProduct | undefined {
    const exact = this.byName.get(normQuery);
    if (exact) return exact;

    // Supplier invoices may describe the cut in more detail than the stock catalog.
    if (/^филе (?:кур|куриной) грудки(?: охл(?:ажденное)?)?$/.test(normQuery)) {
      return findUniqueIikoName(this.products, 'Куриное филе');
    }
    return undefined;
  }

  getAllProducts(): CatalogProduct[] {
    return [...this.products];
  }

  scoreCandidateProduct(cand: CatalogProduct, queryTokens: string[], normQuery: string): { score: number; source: MatchSource } {
    const candNorm = normalizeIikoName(cand.name);
    if (candNorm === normQuery) {
      return { score: 1.0, source: 'exact' };
    }

    const candTokens = tokenizeName(cand.name);
    if (candTokens.length === 0) return { score: 0, source: 'fuzzy' };

    let matchedWeight = 0;
    let matchedCount = 0;

    for (const qToken of queryTokens) {
      let bestTokenScore = 0;

      for (const cToken of candTokens) {
        if (qToken === cToken) {
          bestTokenScore = Math.max(bestTokenScore, 1.0);
          break;
        }

        // Prefix matching (e.g. томат / томаты, requiring at least 3 chars for prefixes)
        const minLen = Math.min(qToken.length, cToken.length);
        const isNumeric = /^\d+$/.test(qToken) || /^\d+$/.test(cToken);
        if (!isNumeric && minLen >= 3 && (qToken.startsWith(cToken) || cToken.startsWith(qToken)) && Math.abs(qToken.length - cToken.length) <= 3) {
          bestTokenScore = Math.max(bestTokenScore, 0.9);
          continue;
        }

        // Typo / Levenshtein
        if (qToken.length >= 4 && cToken.length >= 4) {
          const dist = levenshteinDistance(qToken, cToken);
          if (dist === 1) {
            bestTokenScore = Math.max(bestTokenScore, 0.9);
          } else if (dist === 2 && (qToken.length >= 5 || cToken.length >= 5)) {
            bestTokenScore = Math.max(bestTokenScore, 0.75);
          }
        }
      }

      if (bestTokenScore > 0) {
        matchedWeight += bestTokenScore;
        matchedCount++;
      }
    }

    const coverage = matchedWeight / queryTokens.length;
    if (coverage < 0.35) {
      return { score: 0, source: 'fuzzy' };
    }

    const jaccard = matchedWeight / (candTokens.length + queryTokens.length - matchedWeight);
    let score = (coverage * 0.65) + (jaccard * 0.35);

    // Substring bonus if exact phrase is contained
    if (candNorm.includes(normQuery)) {
      score += 0.05;
    }

    // Bonus if first word (head noun) matched well — avoid boosting a lone generic prefix on a different multi-word product
    // (e.g. "сыр пармезан" vs "Сыр Брынза"), while still rewarding a specific candidate fully covered by the query (e.g. "|Т| Пармезан").
    let headBoostApplied = false;
    if (candTokens.length > 0 && queryTokens.length > 0 && (candTokens.length === 1 || matchedCount >= 2 || queryTokens.length === 1)) {
      const headDist = levenshteinDistance(queryTokens[0], candTokens[0]);
      if (headDist <= 1 || (headDist <= 2 && queryTokens[0].length >= 5)) {
        score += 0.08;
        headBoostApplied = true;
      }
    }
    if (!headBoostApplied && candTokens.length > 0 && matchedCount === candTokens.length && matchedWeight >= candTokens.length * 0.9 && candTokens.every(t => t.length >= 5)) {
      score += 0.08;
    }

    const source: MatchSource = matchedCount === queryTokens.length && matchedWeight === queryTokens.length ? 'tokens' : 'fuzzy';
    return { score, source };
  }

  match(rawName: string, rawUnit?: string): ProductMatch | null {
    if (!rawName || !rawName.trim()) {
      return null;
    }

    const trimmed = rawName.trim();
    const normQuery = normalizeIikoName(trimmed);
    if (!normQuery) {
      return null;
    }

    // 1. Check explicit mapping in store
    const mapped = this.findStoredMapping(trimmed, normQuery);
    if (mapped) {
      const unitCheck = checkUnitMismatch(rawUnit, mapped.unit);
      return {
        product: mapped,
        score: 1.0,
        source: 'mapping',
        unitMismatch: unitCheck.mismatch,
        unitWarning: unitCheck.warning
      };
    }

    // 2. Exact normalized match
    const exactMatch = this.findExactMatch(normQuery);
    if (exactMatch) {
      const unitCheck = checkUnitMismatch(rawUnit, exactMatch.unit);
      return {
        product: exactMatch,
        score: 1.0,
        source: 'exact',
        unitMismatch: unitCheck.mismatch,
        unitWarning: unitCheck.warning
      };
    }

    // 3. Token-based and similarity scoring
    if (/^перчатки (?:размер )?(?:xxs|xs|s|m|м|l|xl|xxl|xxxl)$/i.test(normQuery)) return null;
    const queryTokens = tokenizeName(trimmed);
    if (queryTokens.length === 0) {
      return null;
    }

    let bestMatch: CatalogProduct | null = null;
    let bestScore = 0;
    let bestSource: MatchSource = 'tokens';

    for (const cand of this.products) {
      const { score, source } = this.scoreCandidateProduct(cand, queryTokens, normQuery);
      if (score < 0.5) continue;

      if (score > bestScore) {
        bestScore = score;
        bestMatch = cand;
        bestSource = source;
      } else if (Math.abs(score - bestScore) < 0.001 && bestMatch) {
        // Tie-breaker: choose candidate whose token count is closer to query token count
        const currentDiff = Math.abs(tokenizeName(bestMatch.name).length - queryTokens.length);
        const newDiff = Math.abs(tokenizeName(cand.name).length - queryTokens.length);
        if (newDiff < currentDiff) {
          bestMatch = cand;
        }
      }
    }

    // Minimum acceptance threshold: 0.60
    if (bestMatch && bestScore >= 0.60) {
      const unitCheck = checkUnitMismatch(rawUnit, bestMatch.unit);
      return {
        product: bestMatch,
        score: Math.round(bestScore * 100) / 100,
        source: bestSource,
        unitMismatch: unitCheck.mismatch,
        unitWarning: unitCheck.warning
      };
    }

    return null;
  }

  findSuggestions(rawName: string, maxSuggestions = 3): ProductSuggestion[] {
    if (!rawName || !rawName.trim()) {
      return [];
    }

    const trimmed = rawName.trim();
    const normQuery = normalizeIikoName(trimmed);
    if (!normQuery) {
      return [];
    }

    const suggestions: ProductSuggestion[] = [];
    const seenIds = new Set<string>();

    // 1. Check explicit mapping
    const mapped = this.findStoredMapping(trimmed, normQuery);
    if (mapped) {
      suggestions.push({ product: mapped, score: 1.0 });
      seenIds.add(mapped.id);
    }

    // 2. Exact match (prefer GOODS via byName index)
    const exact = this.findExactMatch(normQuery);
    if (exact && !seenIds.has(exact.id)) {
      suggestions.push({ product: exact, score: 1.0 });
      seenIds.add(exact.id);
    }

    // 3. Score other candidates
    const queryTokens = tokenizeName(trimmed);
    const scoredList: ProductSuggestion[] = [];

    for (const cand of this.products) {
      if (seenIds.has(cand.id)) continue;
      const { score } = this.scoreCandidateProduct(cand, queryTokens, normQuery);
      if (score >= 0.35) {
        scoredList.push({ product: cand, score: Math.round(score * 100) / 100 });
      }
    }

    // Sort scored candidates descending
    scoredList.sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.001) {
        return b.score - a.score;
      }
      return a.product.name.length - b.product.name.length;
    });

    for (const sc of scoredList) {
      if (!seenIds.has(sc.product.id)) {
        suggestions.push(sc);
        seenIds.add(sc.product.id);
      }
      if (suggestions.length >= maxSuggestions) break;
    }

    return suggestions.slice(0, maxSuggestions);
  }

  analyzeItem(
    rawName: string,
    rawUnit?: string,
    explicitName?: string,
    includeAlternatives = true,
    explicitId?: string,
    requireSelection = false
  ): ItemMatchAnalysis {
    if (!rawName || !rawName.trim()) {
      return { status: 'not_found', match: null, suggestions: [] };
    }

    // 1. Explicit user selection / existing mapping name or id
    const hasExplicitId = Boolean(explicitId && !isLocalStandInId(explicitId));
    const ignoreLegacyExplicit = Boolean(
      isLocalStandInId(explicitId) &&
      explicitName &&
      normalizeIikoName(explicitName) === normalizeIikoName(rawName)
    );
    if (!ignoreLegacyExplicit && ((explicitName && explicitName.trim()) || hasExplicitId)) {
      const found = this.resolveProduct(explicitName, explicitId);
      if (found) {
        const unitCheck = checkUnitMismatch(rawUnit, found.unit);
        const match: ProductMatch = {
          product: found,
          score: 1.0,
          source: 'mapping',
          unitMismatch: unitCheck.mismatch,
          unitWarning: unitCheck.warning
        };
        const suggestions = includeAlternatives ? this.findSuggestions(rawName, 3) : [];
        return { status: 'matched', match, suggestions };
      }
      const suggestions = this.findSuggestions(rawName, 3);
      return { status: suggestions.length ? 'needs_selection' : 'not_found', match: null, suggestions };
    }

    // 2. Check regular match
    if (requireSelection) {
      return { status: 'needs_selection', match: null, suggestions: this.findSuggestions(rawName, 3) };
    }
    const match = this.match(rawName, rawUnit);
    if (match && !includeAlternatives && (match.source === 'mapping' || match.source === 'exact')) {
      return { status: 'matched', match, suggestions: [] };
    }
    const suggestions = this.findSuggestions(rawName, 3);

    if (match) {
      if (match.source === 'mapping' || match.source === 'exact') {
        return { status: 'matched', match, suggestions };
      }

      // Check ambiguity: if there are 2 or more close candidates, do not guess — require user choice
      if (suggestions.length >= 2 && (suggestions[0].score - suggestions[1].score <= 0.12)) {
        return { status: 'needs_selection', match: null, suggestions };
      }

      if (match.score >= 0.88) {
        return { status: 'matched', match, suggestions };
      }

      return { status: 'needs_selection', match, suggestions };
    }

    if (suggestions.length > 0 && suggestions[0].score >= 0.40) {
      return { status: 'needs_selection', match: null, suggestions };
    }

    return { status: 'not_found', match: null, suggestions: [] };
  }

  saveMapping(rawName: string, product: CatalogProduct): void {
    if (this.mappingStore) {
      this.mappingStore.saveProductMapping(rawName, product.name, product.id);
    }
  }
}
