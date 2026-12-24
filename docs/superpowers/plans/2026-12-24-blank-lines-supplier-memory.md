# Пустые строки и память о таре: план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** пустые строки бумаги не попадают в накладную и видны в карточке, а фасовка поставщика подставляется сама со сверкой цены.

**Architecture:** ответ модели по фото проходит через новый чистый модуль `photo-rows` до проверки схемой: он отделяет пустые строки, считает цену и сумму, ищет пропуски в нумерации. Память о таре хранится там же, где сейчас (подтверждённые накладные), но группируется по товару iiko, а решение принимает чистая функция `choosePackage`.

**Tech Stack:** TypeScript, zod, node:test, node:sqlite. Новых зависимостей нет.

**Spec:** `docs/superpowers/specs/2026-12-24-blank-lines-supplier-memory-design.md`

## Global Constraints

- Цены и суммы, прочитанные с фото, не меняются. Прошлые цены нейросети не передаются.
- `buildRecognitionPrompt` не меняется: на нём обучена модель Vertex. Новые правила добавляются только в `recognize`.
- Порог близости цены 20%, без пометки от двух дат поставки.
- Chromium на Windows не запускать. Коммиты без атрибуции ИИ. База меняется только добавлением.
- Первый PR: задачи 1–4, ветка `feat/blank-invoice-lines`. Второй: задачи 5–7, ветка `feat/supplier-package-memory` поверх первой.

## Review Focus

1. Пустые все строки бланка: накладная без позиций, список пустых строк в карточке (задача 1, 4).
2. Модель не вернула `row` и `rows_total`: ложного предупреждения о пропуске нет (задача 1).
3. Одно чтение считает строку пустой, другое даёт ей числа соседа: строка помечена (задача 2).
4. Правка через ИИ или Mini App не присылает `blank_items`: список сохраняется (задача 3).
5. Неверная фасовка отправлена дважды, затем исправлена человеком: старая больше не предлагается (задача 5).

---

### Task 1: пустые строки и нумерация

**Files:** Create `src/gemini/photo-rows.ts`, `tests/photo-rows.test.ts`. Modify `src/types/index.ts`.

**Interfaces — Produces:**
- `InvoiceData.blank_items?: string[]` (в схеме, пустой список превращается в `undefined`).
- `splitPhotoRows(raw: unknown): { data: unknown; missingRows: number }`.

- [ ] Тесты, все через `splitPhotoRows`:
  - `{name:'Лук', qty:null, price:null, sum:null}` → нет в `items`, `blank_items: ['Лук']`; то же для `qty:null, price:60, sum:null` и для нулей без отметок.
  - `qty:0` с отметкой `qty` → строка остаётся.
  - `qty:null, price:50, sum:500` → `qty 10`, отметка `qty`; `qty:null, price:null, sum:500` → `qty 0`, отметка `qty`.
  - `qty:2, price:95, sum:null` → `sum 190`; `qty:4, price:null, sum:100` → `price 25`; `qty:5` без цены и суммы → отметки `price`, `sum`.
  - номера 1,2,4 → `missingRows 1`; `rows_total: 5` при 3 строках → `missingRows 2`; без номеров и без `rows_total` → `0`.
  - все строки пустые → `items: []`, полный `blank_items`.
- [ ] Убедиться, что падают; реализовать; тесты проходят; коммит `feat(ocr): пустые строки бумаги отделяются от позиций`.

### Task 2: чтение фото и сверка двух чтений

**Files:** Modify `src/gemini/recognizer.ts`, `src/gemini/ocr-review.ts`. Test `tests/recognizer.test.ts`, `tests/ocr-review.test.ts` (новый).

**Interfaces — Consumes:** `splitPhotoRows`. **Produces:** `GEMINI_PHOTO_RESPONSE_SCHEMA` с `row`, `rows_total` и nullable `qty|price|sum`; `mergeOcrReview` с прежней сигнатурой.

- [ ] Тесты `recognize` (fetch замокан, как в соседних):
  - пустая строка не вызывает второе чтение и попадает в `blank_items`;
  - пропуск номера вызывает второе чтение; полное второе чтение выбирается, отметки `items` нет;
  - пропуск в обоих чтениях → отметка `items`.
- [ ] Тесты `mergeOcrReview(..., true)`:
  - разное название в одной строке из трёх → отметка `name` только у неё, `items` нет;
  - разное число строк → `items`, а у одноимённых строк с разной ценой отметка `price`;
  - строка пуста в другом чтении → у неё отметки `qty, price, sum`.
- [ ] Реализовать. В промпт `recognize` (фото и PDF, не Vertex): пустое поле → `null` без отметки, числа соседней строки не переносить; `row` — номер строки товара сверху вниз, включая пустые; `rows_total` — число всех строк с товарами; цену и сумму не вычислять. Правило 10 про «верни 0 и отметь» оставить только для неразборчивых значений.
- [ ] Прогнать файл; коммит `fix(ocr): чтения сверяются по строкам, пропуск строки замечается`.

### Task 3: список живёт вместе с накладной

**Files:** Modify `src/workflow/mutation-engine.ts`, `src/workflow/invoice-workflow.ts`. Test `tests/blank-items.test.ts` (новый).

- [ ] Тесты: `blank_items` сохраняется после правки через ИИ и `saveFromEditor` без этого поля, после удаления строки и отмены; `mergeInvoices` складывает списки; тело черновика iiko списка не содержит; память поставщика применяется при отметке `items`.
- [ ] Реализовать: `persist` всегда берёт `blank_items` из текущей накладной; `mergeInvoices` объединяет без повторов; `knowsSupplier` и `collectSupplierObservations` больше не отключаются отметкой `items`.
- [ ] Коммит `fix(workflow): пустые строки сохраняются при правках, память работает построчно`.

### Task 4: карточка и Mini App

**Files:** Modify `src/workflow/invoice-rules.ts`, `src/bot/formatter.ts`, `src/webapp/index.html`, `README.md`, `GLOSSARY.md`. Test `tests/formatter.test.ts`, `tests/webapp.playwright.test.ts`.

**Interfaces — Produces:** `openBlankItems(data: InvoiceData): string[]` — без названий, которые уже есть в позициях.

- [ ] Тест карточки: «Без количества, не добавлены: Лук, Укроп», экранирование, после добавления «Лук» остаётся «Укроп»; отметка `items` даёт «Возможно, пропущена строка, сверьте список с фото».
- [ ] Тест Playwright (идёт в CI): те же тексты в `#ocr-invoice-note`.
- [ ] Реализовать, `npm run build`, полный набор, коммит `feat: карточка и Mini App показывают строки без количества`, PR.

### Task 5: выбор фасовки

**Files:** Modify `src/workflow/supplier-learning.ts`, `src/iiko/matcher.ts`. Test `tests/package-memory.test.ts` (новый).

**Interfaces — Produces:**
```ts
type PackageVariant = { unitsPerPackage: number; targetUnit: Packaging['targetUnit']; containerId?: string; dates: number; unitPrice: number };
type PackageChoice = { kind: 'use'; variant: PackageVariant; sure: boolean; priceDiffers: boolean } | { kind: 'choose'; variants: PackageVariant[] };
function packageVariants(observations: Map<string, Observation[]>, productId: string, through?: number): PackageVariant[];
function choosePackage(variants: PackageVariant[], line: { qty: number; sum: number; amount?: number }): PackageChoice | undefined;
```
- [ ] `getUnitCategory` → `piece` для: ведро, вед, мешок, канистра, лоток, пакет, фляга, сетка, банка, туба, флакон.
- [ ] Тесты `choosePackage` по каждой строке таблицы части 2 (2 ведра по 380 ₽ → 2,5 кг без пометки; 1500 ₽ → пометка; одна дата → пометка; 2,5 и 10 кг → выбор по цене; обе подходят → `choose`; границы 20% и 20,1%; `amount: 5` → не `use` с 2,5).
- [ ] Тесты `packageVariants`: «Сметана» шт и «Сметана 20%» ведро → одна фасовка, 2 даты; отправленная догадка считается, тихая подстановка обновляет только цену; ручная правка отменяет прежние догадки с другим весом; `through` отсекает забытое.
- [ ] Коммит `feat(learning): фасовка помнится по товару iiko и сверяется с ценой`.

### Task 6: подстановка в накладную

**Files:** Modify `src/workflow/invoice-workflow.ts`, `src/workflow/invoice-rules.ts`, `src/types/index.ts`, `src/db/invoices.repo.ts`. Test `tests/autofill-workflow.test.ts`, `tests/invoice-workflow.test.ts`.

**Interfaces — Produces:** `package_conversion.guess` получает значение `'price'`; `InvoiceItem.package_options?: { supplier; productId; sourceUnit; targetUnit; units: number[] }`; `currentPackageOptions(item, supplier)`.

- [ ] Порядок: `IIKO_PACKAGE_RULES` → явное правило → `choosePackage` → `guessPackage`. При `choose` догадки нет.
- [ ] Тесты: две поставки → третья без пометки с другим названием и единицей; дорогая → `guess: 'price'`; `choose` → `package_options`; отправка догадки дважды снимает пометку; «забыть» действует на все названия товара.
- [ ] «Забыть» пишет вторую запись `supplier_learning_resets` с `item = 'product:<id>'`, `source_unit = ''`.
- [ ] Коммит `feat(workflow): тара поставщика подставляется сама`.

### Task 7: пометки, документы, выпуск

**Files:** Modify `src/bot/formatter.ts`, `src/webapp/index.html`, `README.md`, `GLOSSARY.md`.

- [ ] Тест карточки: `price` → «цена за кг не похожа на прошлую»; `package_options` → «у поставщика были разные фасовки: 2,5 кг или 10 кг. Ответьте «фасовка 3: 2,5 кг»». Те же тексты в Mini App.
- [ ] `npm run build`, полный набор, PR, проверка кода.
