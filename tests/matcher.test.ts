import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ProductCatalogMatcher,
  CatalogProduct,
  ProductMappingStore,
  normalizeIikoName,
  checkUnitMismatch,
  levenshteinDistance
} from '../src/iiko/matcher.js';

const mockCatalog: CatalogProduct[] = [
  { id: 'prod-beef', name: 'Говядина б/к мякоть охл', unit: 'кг' },
  { id: 'prod-onion', name: 'Лук репчатый свежий', unit: 'кг' },
  { id: 'prod-cheese', name: 'Сыр', unit: 'кг' },
  { id: 'prod-suluguni', name: 'Сыр Сулугуни', unit: 'кг' },
  { id: 'prod-gauda', name: 'Сыр Гауда 45% брусок', unit: 'кг' },
  { id: 'prod-olives', name: 'Оливки черные без косточки', unit: 'бан' },
  { id: 'prod-oil', name: 'Масло подсолнечное рафинированное', unit: 'л' },
  { id: 'prod-mayo', name: 'Майонез Провансаль 67%', unit: 'кг' }
];

test('levenshteinDistance computes correct edit distance', () => {
  assert.strictEqual(levenshteinDistance('говядина', 'говядина'), 0);
  assert.strictEqual(levenshteinDistance('майанез', 'майонез'), 1);
  assert.strictEqual(levenshteinDistance('маянез', 'майонез'), 2);
  assert.strictEqual(levenshteinDistance('лук', 'люк'), 1);
  assert.strictEqual(levenshteinDistance('томат', 'помидор'), 5);
});

test('checkUnitMismatch flags mismatched packaging categories', () => {
  // Cans vs kg -> mismatch!
  const res1 = checkUnitMismatch('бан', 'кг');
  assert.strictEqual(res1.mismatch, true);
  assert.match(res1.warning || '', /расхождение единиц/i);

  // Pieces vs kg -> mismatch!
  const res2 = checkUnitMismatch('шт', 'кг');
  assert.strictEqual(res2.mismatch, true);

  // Liters vs kg -> mismatch!
  const res3 = checkUnitMismatch('л', 'кг');
  assert.strictEqual(res3.mismatch, true);

  // kg vs kg -> compatible
  const res4 = checkUnitMismatch('кг', 'кг');
  assert.strictEqual(res4.mismatch, false);

  // g vs kg -> both weight, compatible
  const res5 = checkUnitMismatch('г', 'кг');
  assert.strictEqual(res5.mismatch, false);

  // Units with trailing dots: "кг." vs "шт" -> mismatch!
  const res6 = checkUnitMismatch('кг.', 'шт');
  assert.strictEqual(res6.mismatch, true, 'Unit with trailing dot must not be treated as unknown');

  // "бан." vs "кг" -> mismatch!
  const res7 = checkUnitMismatch('бан.', 'кг');
  assert.strictEqual(res7.mismatch, true);
});

test('ProductCatalogMatcher performs exact normalized match', () => {
  const matcher = new ProductCatalogMatcher(mockCatalog);
  const match = matcher.match('Сыр');
  assert.ok(match);
  assert.strictEqual(match.product.id, 'prod-cheese');
  assert.strictEqual(match.source, 'exact');
  assert.strictEqual(match.score, 1.0);
});

test('ProductCatalogMatcher eliminates naive substring bias: specific item matches specific product', () => {
  const matcher = new ProductCatalogMatcher(mockCatalog);

  // Query "Сыр Сулугуни" must match "Сыр Сулугуни", NOT "Сыр"
  const matchSuluguni = matcher.match('Сыр Сулугуни');
  assert.ok(matchSuluguni);
  assert.strictEqual(matchSuluguni.product.id, 'prod-suluguni');

  // Query "Сыр Гауда" must match "Сыр Гауда 45% брусок", NOT "Сыр"
  const matchGauda = matcher.match('Сыр Гауда');
  assert.ok(matchGauda);
  assert.strictEqual(matchGauda.product.id, 'prod-gauda');

  // Query "Говядина мякоть" must match "Говядина б/к мякоть охл"
  const matchBeef = matcher.match('Говядина мякоть');
  assert.ok(matchBeef);
  assert.strictEqual(matchBeef.product.id, 'prod-beef');
});

test('ProductCatalogMatcher uses explicit mapping from mappingStore', () => {
  const memoryStore: Record<string, { iikoProductName: string; iikoProductId?: string }> = {
    'мясо': { iikoProductName: 'Говядина б/к мякоть охл', iikoProductId: 'prod-beef' }
  };

  const mockStore: ProductMappingStore = {
    findProductMapping: (name) => memoryStore[name.toLowerCase().trim()] || null,
    saveProductMapping: (raw, prodName, prodId) => {
      memoryStore[raw.toLowerCase().trim()] = { iikoProductName: prodName, iikoProductId: prodId };
    }
  };

  const matcher = new ProductCatalogMatcher(mockCatalog, mockStore);

  // Before mapping, generic "мясо" might not match or have lower score
  const match = matcher.match('мясо');
  assert.ok(match);
  assert.strictEqual(match.product.id, 'prod-beef');
  assert.strictEqual(match.source, 'mapping');
  assert.strictEqual(match.score, 1.0);

  // Save new mapping and test
  matcher.saveMapping('зеленый лук', mockCatalog[1]); // prod-onion
  const matchSaved = matcher.match('зеленый лук');
  assert.ok(matchSaved);
  assert.strictEqual(matchSaved.product.id, 'prod-onion');
  assert.strictEqual(matchSaved.source, 'mapping');
});

test('ProductCatalogMatcher tolerates typos via fuzzy matching', () => {
  const matcher = new ProductCatalogMatcher(mockCatalog);

  // "Маянез" with typo -> "Майонез Провансаль 67%"
  const matchMayo = matcher.match('Маянез');
  assert.ok(matchMayo);
  assert.strictEqual(matchMayo.product.id, 'prod-mayo');
  assert.strictEqual(matchMayo.source, 'fuzzy');
});

test('ProductCatalogMatcher detects unit discrepancy on matched items', () => {
  const matcher = new ProductCatalogMatcher(mockCatalog);

  // Matched "Оливки" but invoice specified "кг", while catalog has "бан"
  const match = matcher.match('Оливки', 'кг');
  assert.ok(match);
  assert.strictEqual(match.product.id, 'prod-olives');
  assert.strictEqual(match.unitMismatch, true);
  assert.ok(match.unitWarning);
  assert.match(match.unitWarning, /расхождение единиц/i);
});

test('ProductCatalogMatcher rejects unrelated queries below threshold', () => {
  const matcher = new ProductCatalogMatcher(mockCatalog);

  // Completely unknown item
  const match = matcher.match('Стиральный порошок Автомат');
  assert.strictEqual(match, null);

  // Empty string
  assert.strictEqual(matcher.match(''), null);
  assert.strictEqual(matcher.match('   '), null);
});

test('ProductCatalogMatcher findSuggestions returns top-3 ranked candidate suggestions', () => {
  const matcher = new ProductCatalogMatcher(mockCatalog);
  const suggestions = matcher.findSuggestions('сыр', 3);
  assert.ok(suggestions.length >= 2, 'Must return multiple cheese candidates');
  assert.strictEqual(suggestions[0].product.name, 'Сыр'); // Exact match
  assert.strictEqual(suggestions[0].score, 1.0);
  assert.ok(suggestions.some(s => s.product.name.includes('Сулугуни')));
});

test('ProductCatalogMatcher analyzeItem correctly classifies matched, needs_selection, and not_found', () => {
  // Catalog without generic "Сыр" to test ambiguity
  const ambiguousCatalog: CatalogProduct[] = [
    { id: '1', name: 'Сыр Сулугуни весовой', unit: 'кг' },
    { id: '2', name: 'Сыр Гауда 45% брусок', unit: 'кг' },
    { id: '3', name: 'Говядина вырезка охл', unit: 'кг' }
  ];

  const matcher = new ProductCatalogMatcher(ambiguousCatalog);

  // 1. Ambiguous query "Сыр" -> needs_selection (🟡)
  const analysisCheese = matcher.analyzeItem('Сыр');
  assert.strictEqual(analysisCheese.status, 'needs_selection');
  assert.ok(analysisCheese.suggestions.length >= 2);
  assert.strictEqual(analysisCheese.match, null, 'Must not pick one cheese over another when ambiguous');

  // 2. High-confidence query -> matched (🟢)
  const analysisBeef = matcher.analyzeItem('Говядина вырезка');
  assert.strictEqual(analysisBeef.status, 'matched');
  assert.strictEqual(analysisBeef.match?.product.id, '3');

  // 3. Unknown item -> not_found (🔴)
  const analysisUnknown = matcher.analyzeItem('НеведомыйПорошокXYZ');
  assert.strictEqual(analysisUnknown.status, 'not_found');
  assert.strictEqual(analysisUnknown.suggestions.length, 0);

  // 4. Explicit product selection overrides -> matched (🟢)
  const analysisManual = matcher.analyzeItem('Сыр', undefined, 'Сыр Сулугуни весовой');
  assert.strictEqual(analysisManual.status, 'matched');
  assert.strictEqual(analysisManual.match?.product.name, 'Сыр Сулугуни весовой');

  const removedChoice = matcher.analyzeItem('Говядина вырезка', 'кг', 'Снятый с продажи товар');
  assert.notEqual(removedChoice.status, 'matched');
  assert.equal(removedChoice.match, null);
});

test('IikoClient getProducts caches products in memory and supports clearing cache', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const client = new IikoClient();
  t.mock.method(client, 'isConfigured', () => true);

  let requestCount = 0;
  (client as any).request = async () => {
    requestCount++;
    return [
      { id: '1', name: 'Товар 1', isDeleted: false },
      { id: '2', name: 'Товар 2', isDeleted: false }
    ];
  };

  const prods1 = await client.getProducts();
  assert.strictEqual(requestCount, 1);
  const prods2 = await client.getProducts();
  assert.strictEqual(requestCount, 1, 'Second call should use cached products without re-requesting');
  assert.strictEqual(prods1, prods2);

  client.clearProductsCache();
  const prods3 = await client.getProducts();
  assert.strictEqual(requestCount, 2, 'Should re-fetch after clearProductsCache');
  assert.strictEqual(prods3.length, 2);
});

test('IikoClient findEntityByName eliminates stop-word false positive matching', async () => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const client = new IikoClient();

  const suppliers = [
    { id: '1', name: 'ООО "Мясо и Рыба"' },
    { id: '2', name: 'ИП Иванов Сергей' }
  ];

  // "ИП Петров" must NOT match "ООО Мясо и Рыба" via conjunction "и"
  const falseMatch = client.findEntityByName(suppliers, 'ИП Петров');
  assert.strictEqual(falseMatch, undefined, 'Must not falsely match unrelated entity via conjunction or legal prefix');

  // Valid supplier match (via findEntityByName and alias findByName)
  const validMatch = client.findEntityByName(suppliers, 'Мясо и Рыба');
  assert.strictEqual(validMatch?.id, '1');

  const validMatchAlias = client.findByName(suppliers, 'Мясо и Рыба');
  assert.strictEqual(validMatchAlias?.id, '1');

  const validMatch2 = client.findByName(suppliers, 'Иванов Сергей');
  assert.strictEqual(validMatch2?.id, '2');

  const similar = [...suppliers, { id: '3', name: 'ИП Иванов Алексей' }];
  assert.equal(client.findEntityByName(similar, 'Иванов'), undefined);
  assert.equal(client.findEntityByName(similar, 'Иванов Алексей')?.id, '3');
});

test('IikoClient getProducts keeps GOODS, PREPARED and SERVICE and enriches unitName via product/ids', async t => {
  const { IikoClient } = await import('../src/iiko/client.js');
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];

  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    if (url.pathname === '/api/auth/login') {
      return Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s1' } });
    }
    if (url.pathname === '/api/documents/product/short_list') {
      return Response.json([
        { id: 'prep-cuc', name: '|ПФ| Огурец', type: 'PREPARED', isDeleted: false },
        { id: 'dish-potato', name: 'Картрофель бейби', type: 'DISH', isDeleted: false },
        { id: 'svc-1', name: 'Транспортный расход', type: 'SERVICE', isDeleted: false },
        { id: 'mod-1', name: 'Соус к блюду', type: 'MODIFIER', isDeleted: false },
        { id: 'goods-cuc', name: '|Т| Огурец ', type: 'GOODS', isDeleted: false },
        { id: 'goods-oil', name: '|Т| Масло фритюрное', type: 'GOODS', isDeleted: false },
        { id: 'goods-del', name: '|Т| Старый товар', type: 'GOODS', isDeleted: true }
      ]);
    }
    if (url.pathname === '/api/documents/product/ids') {
      return Response.json([
        { id: 'prep-cuc', unitName: 'кг' },
        { id: 'svc-1', unitName: '' },
        { id: 'goods-cuc', unitName: 'кг', containers: [
          { id: 'kg', name: 'кг', isMainUnit: true, count: 1 },
          { id: 'box', name: 'Ящик ', count: 2.5, deleted: false },
          { id: 'old', name: 'Старая тара', count: 2, deleted: true },
          { id: 'zero', name: 'Ошибочная тара', count: 0 }
        ] },
        { id: 'goods-oil', unitName: 'л' }
      ]);
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  });

  const products = await client.getProducts();
  assert.deepEqual(products.map(p => ({ id: p.id, type: p.type, unit: p.unit })), [
    { id: 'prep-cuc', type: 'PREPARED', unit: 'кг' },
    { id: 'svc-1', type: 'SERVICE', unit: undefined },
    { id: 'goods-cuc', type: 'GOODS', unit: 'кг' },
    { id: 'goods-oil', type: 'GOODS', unit: 'л' }
  ]);
  assert.equal(client.wasLastProductsEnrichmentIncomplete(), false);
  const idsCall = calls.find(c => c.path === '/api/documents/product/ids');
  const cuc = products.find(p => p.id === 'goods-cuc');
  assert.deepEqual(cuc?.containers, [{ id: 'box', name: 'Ящик', count: 2.5 }]);
  assert.deepEqual(idsCall?.body, ['prep-cuc', 'svc-1', 'goods-cuc', 'goods-oil']);
});

test('ProductCatalogMatcher prevents PREPARED shadowing GOODS on explicit selection and normalization', () => {
  const catalog: CatalogProduct[] = [
    { id: 'prep-cuc', name: '|ПФ| Огурец', type: 'PREPARED', unit: 'кг' },
    { id: 'goods-cuc', name: '|Т| Огурец ', type: 'GOODS', unit: 'кг' }
  ];
  const matcher = new ProductCatalogMatcher(catalog);

  const byExactName = matcher.analyzeItem('огурцы', 'кг', '|Т| Огурец', false);
  assert.equal(byExactName.status, 'matched');
  assert.equal(byExactName.match?.product.id, 'goods-cuc');

  const byExplicitId = matcher.analyzeItem('огурцы', 'кг', '|Т| Огурец ', false, 'goods-cuc');
  assert.equal(byExplicitId.status, 'matched');
  assert.equal(byExplicitId.match?.product.id, 'goods-cuc');

  const byNorm = matcher.match('Огурец', 'кг');
  assert.equal(byNorm?.product.id, 'goods-cuc');
});

test('ProductCatalogMatcher ranks specific products above generic prefix neighbors (сыр пармезан / маскарпоне)', () => {
  const catalog: CatalogProduct[] = [
    { id: 'brynza', name: '|Т| Сыр Брынза', type: 'GOODS', unit: 'кг' },
    { id: 'viola', name: '|Т| Сыр Виола', type: 'GOODS', unit: 'кг' },
    { id: 'burrata', name: '|Т| Сыр буратта', type: 'GOODS', unit: 'кг' },
    { id: 'parmesan', name: '|Т| Пармезан', type: 'GOODS', unit: 'кг' },
    { id: 'mascarpone', name: '|Т| Маскарпоне', type: 'GOODS', unit: 'кг' }
  ];
  const matcher = new ProductCatalogMatcher(catalog);

  const parm = matcher.analyzeItem('сыр пармезан', 'кг');
  assert.equal(parm.status, 'needs_selection');
  assert.equal(parm.suggestions[0]?.product.id, 'parmesan');

  const masc = matcher.analyzeItem('сыр маскарпоне', 'шт');
  assert.equal(masc.status, 'needs_selection');
  assert.equal(masc.suggestions[0]?.product.id, 'mascarpone');
});

test('ProductCatalogMatcher ignores legacy stand-in self-mappings (known-*) and matches real GOODS', () => {
  const catalog: CatalogProduct[] = [
    { id: 'goods-tomato', name: '|Т| Помидор', type: 'GOODS', unit: 'кг' }
  ];
  const legacyStore: ProductMappingStore = {
    findProductMapping: (name) =>
      normalizeIikoName(name) === 'помидоры'
        ? { iikoProductName: 'помидоры', iikoProductId: 'known-24' }
        : null,
    saveProductMapping: () => {}
  };
  const matcher = new ProductCatalogMatcher(catalog, legacyStore);

  const analysis = matcher.analyzeItem('помидоры', 'кг', 'помидоры', false, 'known-24');
  assert.equal(analysis.status, 'matched');
  assert.equal(analysis.match?.product.id, 'goods-tomato');
});

test('ProductCatalogMatcher keeps a remembered product after it was renamed in iiko', () => {
  const catalog: CatalogProduct[] = [
    { id: 'prep-hoz', name: '|ПФ| Хоз нужны', type: 'PREPARED', unit: 'шт' },
    { id: 'goods-hoz', name: '|Т| Хоз нужды', type: 'GOODS', unit: 'шт' }
  ];
  const store: ProductMappingStore = {
    findProductMapping: () => ({ iikoProductName: '|Т| Хоз нужны', iikoProductId: 'goods-hoz' }),
    saveProductMapping: () => {}
  };
  const matcher = new ProductCatalogMatcher(catalog, store);

  const remembered = matcher.analyzeItem('Губки металлические', 'шт', undefined, false);
  assert.equal(remembered.status, 'matched');
  assert.equal(remembered.match?.product.id, 'goods-hoz');

  const boundLine = matcher.analyzeItem('Губки металлические', 'шт', '|Т| Хоз нужны', false, 'goods-hoz');
  assert.equal(boundLine.status, 'matched');
  assert.equal(boundLine.match?.product.name, '|Т| Хоз нужды');
});

test('ProductCatalogMatcher still asks again when the remembered product is gone from iiko', () => {
  const matcher = new ProductCatalogMatcher([
    { id: 'goods-hoz', name: '|Т| Хоз нужны', type: 'GOODS', unit: 'шт', isDeleted: true },
    { id: 'goods-tom', name: '|Т| Помидор', type: 'GOODS', unit: 'кг' }
  ]);
  const gone = matcher.analyzeItem('Губки металлические', 'шт', '|Т| Хоз нужны', false, 'goods-hoz');
  assert.notEqual(gone.status, 'matched');
  assert.equal(gone.match, null);
});
