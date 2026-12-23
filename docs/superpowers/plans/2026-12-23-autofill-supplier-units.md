# Автоподстановка поставщика и единиц: план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** накладная приходит с заполненными поставщиком и единицами, догадки помечены.

**Architecture:** чистые функции подстановки живут в `src/workflow/autofill.ts`. `InvoiceWorkflow` вызывает их при приёме фото, при смене поставщика и при выборе товара. Пометка хранится в самих данных накладной.

**Tech Stack:** TypeScript, zod, node:test, SQLite; Mini App в одном HTML.

**Spec:** `docs/superpowers/specs/2026-12-23-autofill-supplier-units-design.md`

## Global Constraints

- Сумма строки не меняется.
- Догадка не считается подтверждением, пока пользователь не нажмёт «Верно» или не изменит её.
- Отправку пометка не блокирует.
- Браузерные тесты выполняются только в Linux CI.

## Review Focus

- Два похожих поставщика («Бойня 1», «Бойня 2»): ничего не подставлять.
- Нового поставщика с читаемым именем нельзя заменить поставщиком «по товарам».
- Тара «ящ-6 шт» не применяется к штукам и бутылкам.
- «2×1,8 кг», «5-7 кг» в названии: вес неоднозначен, не подставлять.
- Сохранение после дозаполнения не должно стереть товары нового поставщика.

### Task 1: Чистые функции

**Files:** Create `src/workflow/autofill.ts`, `tests/autofill.test.ts`; Modify `src/types/index.ts`.

**Produces:**
- `InvoiceData.supplier_guess?: { name: string; recognized: string; source: 'correction' | 'similar' | 'items' }`
- `package_conversion.guess?: 'history' | 'container' | 'name'`
- `resolveSupplier(recognized: string, uncertain: boolean, items: string[], suppliers: {name: string}[], history: ConfirmedSupplier[]): { name: string; source?: ... } | undefined`
- `guessPackage(name: string, unit: string | undefined, product: CatalogProduct): { unitsPerPackage: number; container?: CatalogContainer; guess: 'container' | 'name' } | undefined`

- [ ] Тесты на каждую строку Review Focus и порядок источников, затем реализация и коммит.

### Task 2: Подстановка при приёме фото и обучение

**Files:** Modify `src/workflow/invoice-workflow.ts`, `src/workflow/supplier-learning.ts`, `src/workflow/invoice-rules.ts`, `src/db/invoices.repo.ts`; Test `tests/autofill-workflow.test.ts`, `tests/invoice-workflow.test.ts`.

**Produces:** `InvoicesRepository.getConfirmedSuppliers(): ConfirmedSupplier[]`, где `ConfirmedSupplier = { recognized?: string; approved: string; items: string[] }`.

- [ ] Тесты: одно подтверждение заполняет с пометкой; единственная тара; вес из названия; конфликт фасовок остаётся пустым; догадка о поставщике не попадает в обучение. Затем реализация и коммит.

### Task 3: Дозаполнение после выбора поставщика или товара

**Files:** Modify `src/workflow/invoice-workflow.ts`, `src/workflow/mutation-engine.ts`, `src/workflow/invoice-rules.ts`, `src/webapp/server.ts`; Test `tests/autofill-workflow.test.ts`.

**Produces:** `InvoiceWorkflow.prefillEditor(invoiceId: number, payload: unknown)`; `POST /api/invoice/:id/prefill` с телом `{ version, data, index? }`, ответ `{ success, data }` без записи в базу; служебное поле `rules_supplier`, которое сохранение снимает.

- [ ] Тесты: правки пользователя сохраняются; сохранение после дозаполнения не теряет товары; команда «поставщик: …» в чате дозаполняет одной правкой. Затем реализация и коммит.

### Task 4: Пометки в чате и Mini App

**Files:** Modify `src/bot/formatter.ts`, `src/webapp/index.html`, `README.md`; Test `tests/invoice-card.test.ts`, `tests/webapp.playwright.test.ts`.

- [ ] Текст «Подставлено, проверьте» у поставщика и строки, кнопка «Верно» в Mini App. Затем коммит.

### Task 5: Проверка и выкладка

- [ ] `npm run build`, все тесты, ревью ветки, PR, зелёный Linux CI, сверка Amvera, деплой, `/health`.
