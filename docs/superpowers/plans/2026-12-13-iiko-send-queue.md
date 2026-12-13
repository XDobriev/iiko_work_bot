# Очередь отправки в iiko — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Накладная, не отправленная из-за связи, уходит в iiko сама, без дублей.

**Architecture:** `IikoClient` и `IikoInvoiceSync` помечают безопасно повторяемый сбой признаком `retryable`. Новый модуль `SendQueue` хранит задания в SQLite и повторяет отправку по расписанию. Триггер SQLite снимает задание при любой правке накладной.

**Tech Stack:** TypeScript (ESM), `node:sqlite`, grammY, `node:test` через `tsx`, Playwright.

**Спецификация:** `docs/superpowers/specs/2026-12-13-iiko-send-queue-design.md`

## Global Constraints

- Ветка `codex/invoice-ux`. В `main` не пушить, PR не сливать, `--force` не использовать.
- В коммитах и PR нет атрибуции ИИ.
- Бот создаёт только черновики. Боевые накладные для проверки не создаются.
- Автоповтор запрещён, если запрос `POST /api/documents/create` уже начинался.
- Расписание: 30 с, 1 мин, 2 мин, 5 мин, затем 10 мин. Срок очереди — 2 часа.
- Один тестовый файл запускается так: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/<файл>.test.ts`.

## Файлы

| Файл | Ответственность |
| :--- | :--- |
| `src/iiko/client.ts`, `transport.ts`, `invoice-sync.ts` | признак `retryable` |
| `src/db/database.ts`, `invoices.repo.ts` | таблица `iiko_send_queue`, триггер, доступ |
| `src/workflow/send-queue.ts` (новый) | расписание, срок, повторы |
| `src/workflow/invoice-workflow.ts` | постановка в очередь |
| `src/bot/invoice-card.ts`, `bot.ts`, `src/index.ts` | Telegram |
| `src/webapp/server.ts`, `index.html` | Mini App |

---

### Task 1: Признак `retryable`

**Files:**
- Modify: `src/iiko/client.ts`, `src/iiko/transport.ts`, `src/iiko/invoice-sync.ts`
- Test: `tests/send-retryable.test.ts` (создать)

**Interfaces:**
- Produces: `isRetryableIikoError(err: unknown): boolean` из `client.ts`; `IikoDraftResult.retryable?: boolean`; `SyncInvoiceResult.retryable?: boolean` и `queued?: boolean`; `failDraft` в `InMemoryIikoTransportOptions` может вернуть `{ message: string; retryable?: boolean; requiresReview?: boolean }`.

- [ ] **Step 1: Написать падающий тест** `tests/send-retryable.test.ts`

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { IikoClient } from '../src/iiko/client.js';
import { IikoInvoiceSync } from '../src/iiko/invoice-sync.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const tomatoes = (): InvoiceData => ({
  date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
  items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
});
const networkDown = () => { throw new TypeError('fetch failed'); };

async function draftWith(t: any, overrides: Record<string, () => Response>) {
  const paths: string[] = [];
  const replies = new Map<string, () => Response>([
    ['POST /api/auth/login', () => Response.json({}, { headers: { 'Set-Cookie': 'PHPSESSID=s' } })],
    ['GET /api/documents/suppliers/list', () => Response.json({ data: { farm: { id: 'farm', name: 'Овощи' } } })],
    ['GET /api/documents/storage/list', () => Response.json({ data: [{ id: 'k', name: 'Склад Кухня' }] })],
    ['GET /api/documents/conception/list', () => Response.json({ data: {} })],
    ['GET /api/stores/list', () => Response.json({ stores: [{ id: 'store' }] })],
    ['POST /api/documents/product/ids', () => Response.json([{ id: 'p1', product: 'p1' }])],
    ['POST /api/documents/create', () => Response.json({ data: { id: 'd1', documentNumber: '0001' } })],
    ['POST /api/documents/save/d1', () => Response.json({ error: false })]
  ]);
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    paths.push(key);
    const reply = overrides[key] ?? replies.get(key);
    assert.ok(reply, `unexpected ${key}`);
    return reply();
  });
  const client = new IikoClient({ url: 'http://iiko.test', login: 'bot', password: 'secret' });
  const res = await client.createDraft({ data: tomatoes(), lines: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, productId: 'p1' }] });
  return { res, paths };
}

test('a connection failure before the create request is retryable', async t => {
  const { res, paths } = await draftWith(t, { 'POST /api/documents/product/ids': networkDown });
  assert.equal(res.retryable, true);
  assert.ok(!paths.includes('POST /api/documents/create'));
});

test('a gateway answer to a read is retryable', async t => {
  const { res } = await draftWith(t, { 'POST /api/documents/product/ids': () => new Response('<html></html>', { status: 502 }) });
  assert.equal(res.retryable, true);
});

test('a lost create response is never retryable', async t => {
  const { res } = await draftWith(t, { 'POST /api/documents/create': networkDown });
  assert.equal(res.retryable, undefined);
  assert.equal(res.requiresReview, true);
});

test('a refusal by iiko is not retryable', async t => {
  const { res } = await draftWith(t, {
    'POST /api/documents/product/ids': () => Response.json({ error: true, errorMessage: 'нет' }, { status: 422 })
  });
  assert.equal(res.retryable, undefined);
});

test('a wrong password is not retryable, a login gateway error is', async t => {
  const wrong = await draftWith(t, { 'POST /api/auth/login': () => new Response('нет', { status: 401 }) });
  assert.equal(wrong.res.retryable, undefined);
  t.mock.restoreAll();
  const gateway = await draftWith(t, { 'POST /api/auth/login': () => new Response('x', { status: 502 }) });
  assert.equal(gateway.res.retryable, true);
});

test('an unreachable catalog makes the sync retryable and keeps the invoice pending', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const transport = new InMemoryIikoTransport();
  transport.getProducts = async () => { throw new TypeError('fetch failed'); };
  const { invoiceId } = repo.saveInvoice(tomatoes());
  const result = await new IikoInvoiceSync(transport, repo).sync(invoiceId);
  assert.equal(result.retryable, true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});

test('a retryable draft failure reaches the sync result', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const transport = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const { invoiceId } = repo.saveInvoice(tomatoes());
  const result = await new IikoInvoiceSync(transport, repo).sync(invoiceId);
  assert.equal(result.retryable, true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'pending');
});
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-retryable.test.ts`
Expected: FAIL, `retryable` равен `undefined` там, где ждут `true`.

- [ ] **Step 3: `src/iiko/client.ts`**

После класса `IikoResponseError`:

```ts
/** A read or login failure that a later attempt can fix. Never apply once a document create has started. */
export function isRetryableIikoError(err: unknown): boolean {
  if (err instanceof IikoResponseError) return !err.rejected;
  return isTransientNetworkError(err) || (err instanceof Error && err.name === 'TimeoutError');
}
```

В `authenticate` заменить блок `if (!res.ok) { throw new Error(...) }`:

```ts
      if (!res.ok) {
        const rejected = res.status >= 400 && res.status < 500 && res.status !== 408;
        throw new IikoResponseError(`Ошибка авторизации iiko (${res.status}): ${bodyText.slice(0, 300)}`, rejected);
      }
```

В `createDraft` заменить последний `return { success: false, message };` в `catch`:

```ts
      const retryable = !createStarted && isRetryableIikoError(err);
      return { success: false, message, ...(retryable ? { retryable } : {}) };
```

- [ ] **Step 4: `src/iiko/transport.ts`**

В `IikoDraftResult` добавить:

```ts
  /** Nothing was written to iiko and a later attempt may succeed. */
  retryable?: boolean;
```

В `InMemoryIikoTransportOptions` заменить `failDraft`:

```ts
  /** Return a message or a failure to make that draft fail (e.g. to simulate a household failure). */
  failDraft?: (draft: IikoDraft, index: number) =>
    string | { message: string; retryable?: boolean; requiresReview?: boolean } | undefined;
```

В `InMemoryIikoTransport.createDraft` заменить строку `if (failure) ...`:

```ts
    if (failure) return { success: false, ...(typeof failure === 'string' ? { message: failure } : failure) };
```

- [ ] **Step 5: `src/iiko/invoice-sync.ts`**

Импорт: `import { IikoClient, IikoStaticMeta, IikoSupplier, isRetryableIikoError } from './client.js';`

В `SyncInvoiceResult` после `partial?: boolean;`:

```ts
  /** Nothing was written for the unsent part and a later attempt may succeed. */
  retryable?: boolean;
  /** Set by the workflow: the invoice now waits in the send queue. */
  queued?: boolean;
```

В `IikoReferenceSnapshot` добавить `retryable?: boolean;`.

В `refreshReferencesLocked`: рядом с `let productsUnreachable = false;` добавить `let productsRetryable = false;`, в `catch` загрузки товаров после `productsUnreachable = true;` добавить `productsRetryable = isRetryableIikoError(err);`, а в итоговый `return` добавить `...(productsRetryable ? { retryable: true } : {})`.

В `syncNow`, `catch` чтения каталога:

```ts
      } catch (err: unknown) {
        return {
          success: false,
          ...(isRetryableIikoError(err) ? { retryable: true } : {}),
          message: `Номенклатура iiko недоступна (${IikoClient.userMessage(err)}). Накладная не отправлена, повторите позже.`
        };
      }
```

Там же заменить блок повторного чтения и следующую за ним строку `if ('blocked' in planned) return planned.blocked;`:

```ts
    let refreshRetryable = false;
    if ('blocked' in planned && planned.blocked.unmatched?.length && productsFromPersistentCache && cachedProductsAgeMs >= SYNC_STALE_RETRY_MS) {
      const refreshed = await this.refreshReferencesLocked({
        forceRefresh: true,
        refreshProducts: true,
        refreshSuppliers: false,
        allowDifferentialUnits: true
      });
      refreshRetryable = Boolean(refreshed.retryable);
      if (refreshed.products.length > 0) {
        planned = this.plan(domain.data, refreshed.products, Boolean(savedKitchen));
      }
    }
    if ('blocked' in planned) return refreshRetryable ? { ...planned.blocked, retryable: true } : planned.blocked;
```

В `firstDraftFailed` в возвращаемый объект добавить:

```ts
      ...(draft.retryable && !draft.requiresReview ? { retryable: true } : {}),
```

В ветке неудачи хозсклада (`if (!household.success)`) в возвращаемый объект добавить:

```ts
        ...(household.retryable && !household.requiresReview ? { retryable: true } : {}),
```

- [ ] **Step 6: Проверить**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-retryable.test.ts tests/iiko-sync.test.ts && npm run build`
Expected: все тесты PASS, сборка без ошибок.

- [ ] **Step 7: Commit**

```bash
git add src/iiko tests/send-retryable.test.ts
git commit -m "feat(iiko): отмечать сбои, после которых отправку безопасно повторить"
```

---

### Task 2: Хранение очереди

**Files:**
- Modify: `src/db/database.ts`, `src/db/invoices.repo.ts`
- Test: `tests/send-queue-storage.test.ts` (создать)

**Interfaces:**
- Produces: `interface SendQueueEntry { invoiceId: number; version: string; attempts: number; queuedAt: number; nextAttemptAt: number }`; методы `queueSend(entry)`, `getQueuedSend(id): SendQueueEntry | undefined`, `removeQueuedSend(id): boolean`, `listQueuedSends(): SendQueueEntry[]`; в `getInvoiceWorkList` у накладных поле `queued: boolean`.

- [ ] **Step 1: Написать падающий тест** `tests/send-queue-storage.test.ts`

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository, invoiceVersion } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const tomatoes = (): InvoiceData => ({
  date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
  items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
});

function queued() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const workflow = new InvoiceWorkflow({ repo, iiko: new InMemoryIikoTransport() });
  const { invoiceId } = repo.saveInvoice(tomatoes(), { userId: 123, chatId: 123 });
  const version = invoiceVersion(repo.getInvoice(invoiceId)!.invoice.raw_json);
  repo.queueSend({ invoiceId, version, attempts: 1, queuedAt: 10, nextAttemptAt: 20 });
  return { repo, workflow, invoiceId, version };
}

test('a queued send is stored, listed and marked in the work list', () => {
  const { repo, invoiceId, version } = queued();
  assert.deepEqual(repo.getQueuedSend(invoiceId), { invoiceId, version, attempts: 1, queuedAt: 10, nextAttemptAt: 20 });
  assert.equal(repo.listQueuedSends().length, 1);
  assert.equal(repo.getInvoiceWorkList(123, 8, 0).invoices[0].queued, true);
  assert.equal(repo.removeQueuedSend(invoiceId), true);
  assert.equal(repo.getInvoiceWorkList(123, 8, 0).invoices[0].queued, false);
});

test('a card message update keeps the queue, an edit drops it', () => {
  const { repo, workflow, invoiceId } = queued();
  workflow.updateInvoiceTelegramMessage(invoiceId, 123, 55);
  assert.ok(repo.getQueuedSend(invoiceId));
  assert.equal(workflow.toggleWarehouse(invoiceId).success, true);
  assert.equal(repo.getQueuedSend(invoiceId), undefined);
});

test('rejecting or syncing an invoice drops the queue entry', () => {
  for (const status of ['rejected', 'synced'] as const) {
    const { repo, invoiceId } = queued();
    repo.updateInvoiceStatus(invoiceId, status);
    assert.equal(repo.getQueuedSend(invoiceId), undefined, status);
  }
});
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-storage.test.ts`
Expected: FAIL, `repo.queueSend is not a function`.

- [ ] **Step 3: `src/db/database.ts`** — в тот же `db.exec`, где создаётся `telegram_invoice_queue`, добавить:

```sql
    CREATE TABLE IF NOT EXISTS iiko_send_queue (
      invoice_id INTEGER PRIMARY KEY REFERENCES invoices(id) ON DELETE CASCADE,
      version TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      queued_at INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL
    );

    -- Only the confirmed version may be sent: any edit, rejection or sync cancels the job.
    CREATE TRIGGER IF NOT EXISTS iiko_send_queue_cancel
    AFTER UPDATE OF raw_json, status ON invoices
    WHEN OLD.raw_json IS NOT NEW.raw_json OR NEW.status IN ('synced', 'rejected')
    BEGIN
      DELETE FROM iiko_send_queue WHERE invoice_id = NEW.id;
    END;
```

- [ ] **Step 4: `src/db/invoices.repo.ts`**

Рядом с `ConfirmedSupplierPhoto`:

```ts
/** A confirmed invoice waiting for iiko to become reachable. Times are epoch milliseconds. */
export interface SendQueueEntry {
  invoiceId: number;
  version: string;
  attempts: number;
  queuedAt: number;
  nextAttemptAt: number;
}

const SEND_QUEUE_COLUMNS = `invoice_id AS invoiceId, version, attempts,
  queued_at AS queuedAt, next_attempt_at AS nextAttemptAt`;
```

В классе перед `getInvoiceWorkList`:

```ts
  queueSend(entry: SendQueueEntry): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO iiko_send_queue (invoice_id, version, attempts, queued_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(entry.invoiceId, entry.version, entry.attempts, entry.queuedAt, entry.nextAttemptAt);
  }

  getQueuedSend(invoiceId: number): SendQueueEntry | undefined {
    const row = this.db.prepare(`SELECT ${SEND_QUEUE_COLUMNS} FROM iiko_send_queue WHERE invoice_id = ?`).get(invoiceId);
    return row ? { ...(row as unknown as SendQueueEntry) } : undefined;
  }

  removeQueuedSend(invoiceId: number): boolean {
    return this.db.prepare('DELETE FROM iiko_send_queue WHERE invoice_id = ?').run(invoiceId).changes > 0;
  }

  listQueuedSends(): SendQueueEntry[] {
    const rows = this.db.prepare(`SELECT ${SEND_QUEUE_COLUMNS} FROM iiko_send_queue ORDER BY next_attempt_at, invoice_id`).all();
    return rows.map(row => ({ ...(row as unknown as SendQueueEntry) }));
  }
```

В `getInvoiceWorkList` заменить первый запрос и `return`:

```ts
    const rows = this.db.prepare(`
      SELECT id, supplier, status,
        EXISTS (SELECT 1 FROM iiko_send_queue s WHERE s.invoice_id = invoices.id) AS queued
      FROM invoices
      WHERE telegram_chat_id = ? AND status IN ('pending', 'confirmed', 'needs_review')
      ORDER BY (status = 'needs_review') DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(chatId, limit, offset) as Array<Pick<InvoiceRecord, 'id' | 'supplier' | 'status'> & { queued: number }>;
    const invoices = rows.map(row => ({ ...row, queued: Boolean(row.queued) }));
```

`return { invoices, queuedCount: queued.count };` остаётся без изменений.

- [ ] **Step 5: Проверить**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-storage.test.ts tests/invoices-repo.test.ts && npm run build`
Expected: PASS, сборка без ошибок.

- [ ] **Step 6: Commit**

```bash
git add src/db tests/send-queue-storage.test.ts
git commit -m "feat(db): хранить очередь отправки накладных"
```

---

### Task 3: Модуль `SendQueue`

**Files:**
- Create: `src/workflow/send-queue.ts`
- Test: `tests/send-queue.test.ts` (создать)

**Interfaces:**
- Consumes: методы репозитория из Task 2, `SyncInvoiceResult.retryable` из Task 1.
- Produces: `class SendQueue { constructor(repo, send, isSending, now?); add(id, version): void; has(id): boolean; cancel(id): boolean; start(listener): void; stop(): void; runDue(): Promise<void> }`; тип `SendQueueEvent`.

- [ ] **Step 1: Написать падающий тест** `tests/send-queue.test.ts`

```ts
import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository, invoiceVersion } from '../src/db/invoices.repo.js';
import { SendQueue, SendQueueEvent } from '../src/workflow/send-queue.js';
import type { SyncInvoiceResult } from '../src/iiko/invoice-sync.js';

const offline: SyncInvoiceResult = { success: false, retryable: true, message: 'Нет связи с iiko' };

function harness(t: TestContext, results: SyncInvoiceResult[]) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг' }]
  }, { userId: 123, chatId: 123 });
  const state = { now: 1_000_000, busy: false, sent: 0 };
  const events: SendQueueEvent[] = [];
  const queue = new SendQueue(repo, async () => { state.sent++; return results.shift() ?? offline; },
    () => state.busy, () => state.now);
  queue.start(event => { events.push(event); });
  t.after(() => queue.stop());
  queue.add(invoiceId, invoiceVersion(repo.getInvoice(invoiceId)!.invoice.raw_json));
  return { repo, queue, invoiceId, state, events };
}

test('retries follow 30s, 1m, 2m, 5m and then every 10 minutes', async t => {
  const { repo, queue, invoiceId, state } = harness(t, []);
  for (const delay of [30_000, 60_000, 120_000, 300_000, 600_000, 600_000]) {
    const entry = repo.getQueuedSend(invoiceId)!;
    assert.equal(entry.nextAttemptAt - state.now, delay);
    state.now = entry.nextAttemptAt - 1;
    const before = state.sent;
    await queue.runDue();
    assert.equal(state.sent, before, 'too early');
    state.now = entry.nextAttemptAt;
    await queue.runDue();
    assert.equal(state.sent, before + 1);
  }
});

test('the job expires after two hours and says so once', async t => {
  const { repo, queue, invoiceId, state, events } = harness(t, []);
  const queuedAt = state.now;
  while (repo.getQueuedSend(invoiceId)) {
    state.now = repo.getQueuedSend(invoiceId)!.nextAttemptAt;
    await queue.runDue();
  }
  assert.ok(state.now - queuedAt <= 2 * 60 * 60 * 1000);
  assert.deepEqual(events.map(e => e.kind), ['expired']);
});

test('a job found after a long downtime expires without an attempt', async t => {
  const { queue, state, events } = harness(t, []);
  state.now += 3 * 60 * 60 * 1000;
  await queue.runDue();
  assert.equal(state.sent, 0);
  assert.deepEqual(events.map(e => e.kind), ['expired']);
});

test('success and a final refusal both remove the job and report the result', async t => {
  for (const result of [{ success: true, documentNumber: '0001' }, { success: false, message: 'Неизвестный поставщик' }]) {
    const { queue, invoiceId, state, events } = harness(t, [result]);
    state.now += 30_000;
    await queue.runDue();
    assert.equal(queue.has(invoiceId), false);
    assert.equal(events[0].kind, 'result');
  }
});

test('an attempt interrupted by a restart asks for a check instead of resending', async t => {
  const { repo, queue, invoiceId, state, events } = harness(t, []);
  repo.reserveForIiko(invoiceId, repo.getInvoice(invoiceId)!.invoice.raw_json);
  state.now += 30_000;
  await queue.runDue();
  assert.equal(state.sent, 0);
  assert.equal(queue.has(invoiceId), false);
  assert.equal(events[0].kind, 'interrupted');
});

test('a running attempt is neither repeated nor cancellable', async t => {
  const { queue, invoiceId, state } = harness(t, []);
  state.busy = true;
  state.now += 30_000;
  await queue.runDue();
  assert.equal(state.sent, 0);
  assert.equal(queue.cancel(invoiceId), false);
  state.busy = false;
  assert.equal(queue.cancel(invoiceId), true);
});

test('an unexpected send error keeps the job for the next attempt', async t => {
  const { repo, invoiceId, state } = harness(t, []);
  const queue = new SendQueue(repo, async () => { throw new Error('disk'); }, () => false, () => state.now);
  state.now += 30_000;
  await queue.runDue();
  assert.equal(repo.getQueuedSend(invoiceId)?.attempts, 2);
});
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue.test.ts`
Expected: FAIL, модуль `send-queue.js` не найден.

- [ ] **Step 3: Создать** `src/workflow/send-queue.ts`

```ts
import type { InvoicesRepository, SendQueueEntry } from '../db/invoices.repo.js';
import type { SyncInvoiceResult } from '../iiko/invoice-sync.js';

const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000];
const REPEAT_DELAY_MS = 600_000;
export const SEND_QUEUE_TTL_MS = 2 * 60 * 60 * 1000;

function nextDelay(attempts: number): number {
  return RETRY_DELAYS_MS[attempts - 1] ?? REPEAT_DELAY_MS;
}

export type SendQueueEvent =
  | { kind: 'result'; invoiceId: number; result: SyncInvoiceResult }
  | { kind: 'expired'; invoiceId: number }
  | { kind: 'interrupted'; invoiceId: number; reviewToken?: string };

type Listener = (event: SendQueueEvent) => void | Promise<void>;

/** Repeats sends that failed before iiko could receive anything. State lives in SQLite. */
export class SendQueue {
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private listener?: Listener;

  constructor(
    private repo: InvoicesRepository,
    private send: (invoiceId: number, version: string) => Promise<SyncInvoiceResult>,
    private isSending: (invoiceId: number) => boolean,
    private now: () => number = Date.now
  ) {}

  add(invoiceId: number, version: string): void {
    const now = this.now();
    this.repo.queueSend({ invoiceId, version, attempts: 1, queuedAt: now, nextAttemptAt: now + nextDelay(1) });
    this.schedule();
  }

  has(invoiceId: number): boolean {
    return Boolean(this.repo.getQueuedSend(invoiceId));
  }

  /** A running attempt cannot be interrupted. */
  cancel(invoiceId: number): boolean {
    return !this.isSending(invoiceId) && this.repo.removeQueuedSend(invoiceId);
  }

  start(listener: Listener): void {
    this.listener = listener;
    this.schedule();
  }

  stop(): void {
    this.listener = undefined;
    clearTimeout(this.timer);
  }

  async runDue(): Promise<void> {
    for (const { invoiceId } of this.repo.listQueuedSends()) {
      const entry = this.repo.getQueuedSend(invoiceId);
      if (!entry || entry.nextAttemptAt > this.now() || this.isSending(invoiceId)) continue;
      await this.attempt(entry);
    }
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.listener) return;
    const [next] = this.repo.listQueuedSends();
    if (!next) return;
    // The floor keeps a due job that is being sent right now from spinning the timer.
    this.timer = setTimeout(() => void this.tick(), Math.max(1000, next.nextAttemptAt - this.now()));
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runDue();
    } catch (err) {
      console.warn('[SendQueue] Не удалось обработать очередь:', err);
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  private async attempt(entry: SendQueueEntry): Promise<void> {
    const { invoiceId } = entry;
    const deadline = entry.queuedAt + SEND_QUEUE_TTL_MS;
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) {
      this.repo.removeQueuedSend(invoiceId);
      return;
    }
    if (domain.invoice.status === 'needs_review') {
      // The process stopped in the middle of an attempt: the draft may already exist.
      this.repo.removeQueuedSend(invoiceId);
      await this.notify({ kind: 'interrupted', invoiceId, reviewToken: domain.invoice.iiko_attempt_token || undefined });
      return;
    }
    if (this.now() > deadline) {
      this.repo.removeQueuedSend(invoiceId);
      await this.notify({ kind: 'expired', invoiceId });
      return;
    }

    const kitchenBefore = domain.invoice.iiko_kitchen_document;
    let result: SyncInvoiceResult;
    try {
      result = await this.send(invoiceId, entry.version);
    } catch (err) {
      console.warn(`[SendQueue] Попытка отправки #${invoiceId} прервана:`, err);
      result = { success: false, retryable: true };
    }
    if (result.inProgress) return;

    if (!result.retryable) {
      this.repo.removeQueuedSend(invoiceId);
      await this.notify({ kind: 'result', invoiceId, result });
      return;
    }

    if (!this.repo.getQueuedSend(invoiceId)) return;
    const attempts = entry.attempts + 1;
    const nextAttemptAt = this.now() + nextDelay(attempts);
    if (nextAttemptAt > deadline) {
      this.repo.removeQueuedSend(invoiceId);
      await this.notify({ kind: 'expired', invoiceId });
      return;
    }
    this.repo.queueSend({ ...entry, attempts, nextAttemptAt });
    // The kitchen draft appeared during this attempt: the card must show its number.
    if (result.partial && !kitchenBefore) {
      await this.notify({ kind: 'result', invoiceId, result: { ...result, queued: true } });
    }
  }

  private async notify(event: SendQueueEvent): Promise<void> {
    try {
      await this.listener?.(event);
    } catch (err) {
      console.warn(`[SendQueue] Не удалось сообщить о накладной #${event.invoiceId}:`, err);
    }
  }
}
```

- [ ] **Step 4: Проверить**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue.test.ts && npm run build`
Expected: PASS, сборка без ошибок.

- [ ] **Step 5: Commit**

```bash
git add src/workflow/send-queue.ts tests/send-queue.test.ts
git commit -m "feat: повторять отправку накладных по расписанию"
```

---

### Task 4: Постановка в очередь из `InvoiceWorkflow`

**Files:**
- Modify: `src/workflow/invoice-workflow.ts`
- Test: `tests/send-queue-workflow.test.ts` (создать)

**Interfaces:**
- Consumes: `SendQueue` из Task 3.
- Produces: `InvoiceWorkflow.sendQueue: SendQueue`; `InvoiceWorkflowDeps.now?: () => number`; `confirmAndSync` возвращает `queued: true`; `EditorInvoice.queued?: true`.

- [ ] **Step 1: Написать падающий тест** `tests/send-queue-workflow.test.ts`

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { InvoiceData } from '../src/types/index.js';

const kitchen: InvoiceData = {
  date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
  items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг', warehouse: 'kitchen' }]
};
const mixed: InvoiceData = {
  ...kitchen, total_written: 300,
  items: [...kitchen.items, { name: 'Перчатки латексные', qty: 1, price: 200, sum: 200, unit: 'уп', warehouse: 'household' }]
};

function setup(data: InvoiceData = kitchen, failing = (_warehouse?: string) => true) {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const state = { now: 1_000_000, online: false };
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }, { id: 'p2', name: 'Перчатки латексные', unit: 'уп' }],
    failDraft: draft => !state.online && failing(draft.data.warehouse)
      ? { message: 'Нет связи с iiko', retryable: true } : undefined
  });
  const make = () => new InvoiceWorkflow({ repo, iiko, now: () => state.now });
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  return { repo, iiko, state, make, workflow: make(), invoiceId };
}

test('an unreachable iiko queues the invoice and it is sent when the link returns', async () => {
  const { repo, iiko, state, workflow, invoiceId } = setup();
  const result = await workflow.confirmAndSync(invoiceId);
  assert.equal(result.queued, true);
  assert.equal(workflow.editorInvoice(invoiceId)?.queued, true);

  state.online = true;
  state.now += 30_000;
  await workflow.sendQueue.runDue();
  assert.equal(iiko.drafts.length, 1);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
  assert.equal(workflow.sendQueue.has(invoiceId), false);
});

test('an edit or a rejection takes the invoice out of the queue', async () => {
  for (const change of ['edit', 'reject'] as const) {
    const { iiko, state, workflow, invoiceId } = setup();
    await workflow.confirmAndSync(invoiceId);
    if (change === 'edit') workflow.toggleWarehouse(invoiceId); else workflow.rejectInvoice(invoiceId);
    state.online = true;
    state.now += 30_000;
    await workflow.sendQueue.runDue();
    assert.equal(iiko.drafts.length, 0, change);
  }
});

test('a manual press while queued sends at once', async () => {
  const { iiko, state, workflow, invoiceId } = setup();
  await workflow.confirmAndSync(invoiceId);
  state.online = true;
  assert.equal((await workflow.confirmAndSync(invoiceId)).success, true);
  assert.equal(iiko.drafts.length, 1);
  assert.equal(workflow.sendQueue.has(invoiceId), false);
});

test('a press from an outdated card does not drop the queued version', async () => {
  const { workflow, invoiceId } = setup();
  await workflow.confirmAndSync(invoiceId);
  assert.equal((await workflow.confirmAndSync(invoiceId, '0000000000000000')).stale, true);
  assert.equal(workflow.sendQueue.has(invoiceId), true);
});

test('a mixed invoice repeats only the household part, also after a restart', async () => {
  const { repo, iiko, state, workflow, make, invoiceId } = setup(mixed, warehouse => warehouse === 'household');
  const first = await workflow.confirmAndSync(invoiceId);
  assert.equal(first.queued, true);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'confirmed');

  state.online = true;
  state.now += 30_000;
  await make().sendQueue.runDue();
  assert.deepEqual(iiko.drafts.map(d => d.data.warehouse), ['kitchen', 'household']);
  assert.equal(repo.getInvoice(invoiceId)?.invoice.status, 'synced');
});
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-workflow.test.ts`
Expected: FAIL, `queued` равен `undefined`.

- [ ] **Step 3: `src/workflow/invoice-workflow.ts`**

Импорт: `import { SendQueue } from './send-queue.js';`

В `InvoiceWorkflowDeps`: `now?: () => number;`

В `EditorInvoice`: `queued?: true;`

В классе объявить `readonly sendQueue: SendQueue;`, а в конструкторе после создания `this.iikoSync`:

```ts
    this.sendQueue = new SendQueue(
      this.repo,
      (id, version) => this.iikoSync.sync(id, version),
      id => this.iikoSync.isInFlight(id),
      deps.now
    );
```

Заменить `confirmAndSync`:

```ts
  async confirmAndSync(invoiceId: number, version?: string): Promise<SyncInvoiceResult> {
    const result = await this.iikoSync.sync(invoiceId, version);
    if (result.inProgress) return result;
    if (!result.retryable) {
      // A press on an outdated card says nothing about the queued version.
      if (!result.stale) this.repo.removeQueuedSend(invoiceId);
      return result;
    }
    const domain = this.repo.getInvoice(invoiceId);
    if (!domain) return result;
    this.sendQueue.add(invoiceId, invoiceVersion(domain.invoice.raw_json));
    return { ...result, queued: true };
  }
```

В объект, который возвращает `editorInvoice`, добавить:

```ts
      ...(this.sendQueue.has(id) ? { queued: true as const } : {}),
```

- [ ] **Step 4: Проверить**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-workflow.test.ts tests/invoice-workflow.test.ts tests/double-submit-lock.test.ts && npm run build`
Expected: PASS, сборка без ошибок.

- [ ] **Step 5: Commit**

```bash
git add src/workflow/invoice-workflow.ts tests/send-queue-workflow.test.ts
git commit -m "feat: ставить накладную в очередь, когда iiko недоступен"
```

---

### Task 5: Telegram

**Files:**
- Modify: `src/bot/invoice-card.ts`, `src/bot/bot.ts`, `src/index.ts`
- Test: `tests/send-queue-telegram.test.ts` (создать)

**Interfaces:**
- Consumes: `workflow.sendQueue`, `SendQueueEvent`, `SyncInvoiceResult.queued`.
- Produces: `queuedCardText(fullCardText, kitchen?)`, `createQueuedKeyboard(id, hasPhoto, chatId?)`, `showSendQueueEvent(bot, workflow, event)`; callback `cancel_send:<id>`.

- [ ] **Step 1: Написать падающий тест** `tests/send-queue-telegram.test.ts`

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createBot } from '../src/bot/bot.js';
import { renderSyncOutcome, showSendQueueEvent } from '../src/bot/invoice-card.js';

async function setup() {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({
    date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen', total_written: 100,
    items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг' }]
  }, { userId: 123, chatId: 123 });
  workflow.updateInvoiceTelegramMessage(invoiceId, 123, 50);
  const bot = createBot(workflow);
  bot.botInfo = {
    id: 100, is_bot: true, first_name: 'TestBot', username: 'test_bot', can_join_groups: true,
    can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false
  };
  const calls: Array<{ method: string; payload: any }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: method === 'sendMessage' ? { message_id: 60 } : true } as any;
  });
  const result = await workflow.confirmAndSync(invoiceId);
  return { workflow, invoiceId, bot, calls, result };
}

const buttons = (payload: any): string[] => payload.reply_markup.inline_keyboard.flat().map((b: any) => b.text);

test('a queued result shows the queue state with a cancel button', async () => {
  const { result } = await setup();
  const view = renderSyncOutcome('Карточка', result);
  assert.match(view.cardText || '', /В очереди на отправку/);
  assert.equal(view.queued, true);
});

test('cancel_send removes the job and restores the normal card', async () => {
  const { workflow, invoiceId, bot, calls } = await setup();
  await bot.handleUpdate({
    update_id: 1,
    callback_query: {
      id: 'cb', chat_instance: 'x', data: `cancel_send:${invoiceId}`,
      from: { id: 123, is_bot: false, first_name: 'T' },
      message: { message_id: 50, date: 1700000000, chat: { id: 123, type: 'private', first_name: 'T' } }
    }
  });
  assert.equal(workflow.sendQueue.has(invoiceId), false);
  const edit = calls.find(c => c.method === 'editMessageText')!;
  assert.ok(buttons(edit.payload).some(text => text.includes('Создать в iiko')));
});

test('a finished job updates the card and sends a new message with the number', async () => {
  const { workflow, invoiceId, bot, calls } = await setup();
  workflow.sendQueue.cancel(invoiceId);
  await showSendQueueEvent(bot, workflow, { kind: 'result', invoiceId, result: { success: true, documentNumber: '0007' } });
  assert.match(calls.find(c => c.method === 'sendMessage')!.payload.text, /0007/);
});

test('an expired job brings back the send button and tells the chat', async () => {
  const { workflow, invoiceId, bot, calls } = await setup();
  workflow.sendQueue.cancel(invoiceId);
  await showSendQueueEvent(bot, workflow, { kind: 'expired', invoiceId });
  assert.match(calls.find(c => c.method === 'sendMessage')!.payload.text, /не отправлена/);
  assert.ok(buttons(calls.find(c => c.method === 'editMessageText')!.payload).some(t => t.includes('Создать в iiko')));
});
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-telegram.test.ts`
Expected: FAIL, `showSendQueueEvent` не экспортирован.

- [ ] **Step 3: `src/bot/invoice-card.ts`**

Импорт: `import type { SendQueueEvent } from '../workflow/send-queue.js';`

После `withStatus`:

```ts
export function queuedCardText(fullCardText: string, kitchen?: string): string {
  const done = kitchen ? `\n• 🍽 Склад Кухня: <code>${escapeHtml(kitchen)}</code> уже создан, в очереди хозсклад.` : '';
  return withStatus(fullCardText,
    `\n\n🕓 <b>В очереди на отправку</b>\nСвязи с iiko нет. Бот повторит сам в течение 2 часов и напишет результат.${done}`);
}
```

После `createIikoResumeKeyboard`:

```ts
export function createQueuedKeyboard(invoiceId: number, hasPhoto = false, chatId?: number): InlineKeyboard {
  const keyboard = new InlineKeyboard().text('Отменить отправку', `cancel_send:${invoiceId}`);
  const actions = new InlineKeyboard();
  addEditorButton(actions, invoiceId, 'Сверить и исправить', webAppLink(invoiceId, privateWebAppUrl(chatId)), chatId);
  if (hasPhoto) actions.text('🖼 Фото', `view_photo:${invoiceId}`);
  if (actions.inline_keyboard[0].length) keyboard.row(...actions.inline_keyboard[0]);
  return keyboard;
}
```

В начале `iikoResultKeyboard` после деструктуризации:

```ts
  if (result.queued) return createQueuedKeyboard(id, card.hasPhoto, chatId);
```

В `SyncOutcomeView` добавить `queued?: boolean;`. В `renderSyncOutcome` перед `if (result.inProgress)`:

```ts
  if (result.queued) {
    return { react: '👌', keepButtons: false, queued: true, cardText: queuedCardText(fullCardText, result.documentNumbers?.kitchen) };
  }
```

В `updateTelegramInvoiceCard` заменить вычисление `partial` и `keyboard` и вызов `editMessageText`:

```ts
  const version = invoiceVersion(raw);
  const queued = workflow.sendQueue.has(invoiceId);
  const partial = kitchen ? renderSyncOutcome(card.cardText,
    { success: false, partial: true, documentNumbers: { kitchen } }) : undefined;
  const text = queued ? queuedCardText(card.cardText, kitchen || undefined) : partial?.cardText || card.cardText;
  const keyboard = queued
    ? createQueuedKeyboard(invoiceId, card.hasPhoto, chatId)
    : kitchen
      ? createIikoResumeKeyboard(invoiceId, version, card.hasPhoto, chatId)
      : createInvoiceKeyboard(invoiceId, card.hasPhoto, privateWebAppUrl(chatId), workflow.canUndo(invoiceId), version, chatId);
  try {
    await bot.api.editMessageText(chatId, messageId, text, { parse_mode: 'HTML', reply_markup: keyboard });
```

После `updateTelegramInvoiceCard`:

```ts
/** Tells the chat what the send queue did: the card is updated and a new message raises a notification. */
export async function showSendQueueEvent(
  bot: Pick<Bot, 'api'>, workflow: InvoiceWorkflow, event: SendQueueEvent
): Promise<void> {
  const { invoiceId } = event;
  const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
  if (!invoice?.telegram_chat_id) return;
  const name = `Накладная #${invoiceId}`;
  let text: string;

  if (event.kind === 'expired') {
    await updateTelegramInvoiceCard(bot, workflow, invoiceId);
    text = `⚠️ <b>${name} не отправлена.</b>\nСвязь с iiko не восстановилась за 2 часа. Нажмите кнопку отправки на карточке, чтобы поставить её в очередь снова.`;
  } else {
    const result: SyncInvoiceResult = event.kind === 'result' ? event.result
      : { success: false, requiresReview: true, reviewToken: event.reviewToken };
    const card = workflow.getInvoiceCard(invoiceId)!;
    if (renderSyncOutcome(card.cardText, result).cardText) await showMiniAppIikoResult(bot, workflow, invoiceId, result);
    else await updateTelegramInvoiceCard(bot, workflow, invoiceId);

    if (result.success) {
      text = `✅ <b>${name} создана в iiko.</b>\nНомер: <code>${escapeHtml(result.documentNumber || '')}</code>`;
    } else if (result.queued) {
      text = `🕓 <b>${name}:</b> черновик кухни №<code>${escapeHtml(result.documentNumbers?.kitchen || '—')}</code> создан, хозсклад остаётся в очереди.`;
    } else if (result.requiresReview) {
      text = `⚠️ <b>${name}: проверьте документы в iikoWeb</b> и выберите результат на карточке.`;
    } else {
      text = `⚠️ <b>${name} не отправлена.</b>\n${escapeHtml(result.message || 'Ошибка отправки в iiko')}`;
    }
  }

  await bot.api.sendMessage(invoice.telegram_chat_id, text, {
    parse_mode: 'HTML',
    ...(invoice.card_message_id
      ? { reply_parameters: { message_id: invoice.card_message_id, allow_sending_without_reply: true } } : {})
  });
}
```

- [ ] **Step 4: `src/bot/bot.ts`**

В импорт из `./invoice-card.js` добавить `createQueuedKeyboard` и `queuedCardText`.

В `sendSavedInvoiceCard`: после `const document = ...` добавить `const queued = workflow.sendQueue.has(invoiceId);`, заменить вызов `reply(...)`:

```ts
  const message = await reply(queued ? queuedCardText(card.cardText, kitchen) : review?.cardText || card.cardText, {
    parse_mode: 'HTML',
    reply_markup: queued
      ? createQueuedKeyboard(invoiceId, card.hasPhoto, chatId)
      : needsReview
        ? (invoice.iiko_attempt_token ? createIikoReviewKeyboard(invoiceId, invoice.iiko_attempt_token, card.hasPhoto) : undefined)
        : kitchen
          ? createIikoResumeKeyboard(invoiceId, invoiceVersion(invoice.raw_json), card.hasPhoto, chatId)
          : createInvoiceKeyboard(invoiceId, card.hasPhoto, privateWebAppUrl(chatId), workflow.canUndo(invoiceId),
            invoiceVersion(invoice.raw_json), chatId)
  });
```

В `showInvoiceWork`:

```ts
    const action = invoice.status === 'needs_review' ? 'Проверить в iiko' :
      workflow.isSyncInProgress(invoice.id) ? 'Отправляется' : invoice.queued ? 'В очереди' : 'Проверить';
```

В `handleConfirm`: в условие `finishInvoiceSession` добавить `|| result.queued`, а внутри самого внутреннего `catch` перед `if (view.reviewButton)`:

```ts
        if (view.queued) {
          await ctx.reply(`🕓 Накладная #${invoiceId} в очереди на отправку.`, { reply_markup: replyMarkup });
          return;
        }
```

После `handleReject`:

```ts
async function handleCancelSend(ctx: Context, bot: Bot, workflow: InvoiceWorkflow, invoiceId: number): Promise<void> {
  if (!workflow.sendQueue.cancel(invoiceId)) {
    await ctx.answerCallbackQuery({ text: workflow.isSyncInProgress(invoiceId)
      ? 'Накладная уже отправляется в iiko.' : 'Накладной уже нет в очереди.' });
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Отправка отменена' });
  await updateTelegramInvoiceCard(bot, workflow, invoiceId);
}
```

В `switch (action)`:

```ts
        case 'cancel_send':
          return await handleCancelSend(ctx, bot, workflow, invoiceId);
```

- [ ] **Step 5: `src/index.ts`**

В импорт из `./bot/invoice-card.js` добавить `showSendQueueEvent`. В `onStart` после `resumePendingInvoices`:

```ts
      workflow.sendQueue.start(event => showSendQueueEvent(bot, workflow, event));
```

В `stop` после `dailyBackup?.stop();`: `workflow.sendQueue.stop();`

- [ ] **Step 6: Проверить**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-telegram.test.ts tests/telegram-scenarios.test.ts tests/editor-and-chat.test.ts && npm run build`
Expected: PASS, сборка без ошибок.

- [ ] **Step 7: Commit**

```bash
git add src/bot src/index.ts tests/send-queue-telegram.test.ts
git commit -m "feat(bot): показывать очередь отправки и сообщать результат"
```

---

### Task 6: Mini App

**Files:**
- Modify: `src/webapp/server.ts`, `src/webapp/index.html`
- Test: `tests/send-queue-webapp.test.ts` (создать), `tests/webapp.playwright.test.ts`

**Interfaces:**
- Consumes: `result.queued`, `view.queued`, `workflow.sendQueue.has`.
- Produces: `POST /api/invoice/:id/confirm` отвечает 202 для очереди; ответ сохранения содержит `unqueued: true`.

- [ ] **Step 1: Написать падающий тест** `tests/send-queue-webapp.test.ts`

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { getDatabase } from '../src/db/database.js';
import { InvoicesRepository, invoiceVersion } from '../src/db/invoices.repo.js';
import { InvoiceWorkflow } from '../src/workflow/invoice-workflow.js';
import { InMemoryIikoTransport } from '../src/iiko/transport.js';
import { createWebAppRequestHandler } from '../src/webapp/server.js';
import { webAppFetch } from './helpers/webapp-request.js';

function initData(botToken: string): string {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 123 }) });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret)
    .update(`auth_date=${params.get('auth_date')}\nuser=${params.get('user')}`).digest('hex'));
  return params.toString();
}

test('confirm answers 202 for a queued invoice and saving an edit reports that it left the queue', async () => {
  const repo = new InvoicesRepository(getDatabase(':memory:'));
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const data = { date: '16.11.2026', supplier: 'Овощи', warehouse: 'kitchen' as const, total_written: 100,
    items: [{ name: 'Томаты', qty: 1, price: 100, sum: 100, unit: 'кг' }] };
  const { invoiceId } = repo.saveInvoice(data, { userId: 123, chatId: 123 });
  const request = webAppFetch(createWebAppRequestHandler(workflow, { botToken: 'q', requireAuth: true, allowedUserIds: [123] }));
  const headers = { Authorization: `tma ${initData('q')}`, 'Content-Type': 'application/json' };
  const version = invoiceVersion(repo.getInvoice(invoiceId)!.invoice.raw_json);

  const confirm = await request(`/api/invoice/${invoiceId}/confirm`,
    { method: 'POST', headers, body: JSON.stringify({ version, reviewedItems: [0] }) });
  assert.equal(confirm.status, 202);
  assert.equal((await confirm.json() as any).queued, true);

  const view = await (await request(`/api/invoice/${invoiceId}?includeReferences=0`, { headers })).json() as any;
  assert.equal(view.queued, true);

  const saved = await (await request(`/api/invoice/${invoiceId}`, { method: 'POST', headers,
    body: JSON.stringify({ version, data: { ...data, supplier: 'Ферма' }, mappings: [] }) })).json() as any;
  assert.equal(saved.unqueued, true);
  assert.equal(workflow.sendQueue.has(invoiceId), false);
});
```

- [ ] **Step 2: Добавить падающий браузерный тест** в конец `tests/webapp.playwright.test.ts`

```ts
test('Playwright: a queued invoice says so and offers to send now', async t => {
  const db = getDatabase(':memory:');
  t.after(() => db.close());
  const repo = new InvoicesRepository(db);
  const iiko = new InMemoryIikoTransport({
    products: [{ id: 'p1', name: 'Томаты', unit: 'кг' }],
    failDraft: () => ({ message: 'Нет связи с iiko', retryable: true })
  });
  const workflow = new InvoiceWorkflow({ repo, iiko });
  const { invoiceId } = repo.saveInvoice({ date: '09.06.2026', supplier: 'Ферма', warehouse: 'kitchen',
    total_written: 100, items: [{ name: 'Томаты', qty: 1, unit: 'кг', price: 100, sum: 100 }] },
    { userId: 123, chatId: 123 });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const botToken = 'playwright-queue';
  const page = await openLocalPage(browser, workflow, { botToken, requireAuth: true, allowedUserIds: [123] });
  await signInAsTelegramUser(page, botToken);
  await page.goto(`${webAppOrigin}/?invoiceId=${invoiceId}`);
  await page.locator('#item-card-0').waitFor();
  await page.locator('#review-all').click();
  await page.locator('#send-iiko').click();
  await page.getByText('В очереди на отправку', { exact: true }).waitFor();
  assert.equal(await page.locator('#send-iiko').textContent(), 'Отправить сейчас');
});
```

- [ ] **Step 3: Убедиться, что тесты падают**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-webapp.test.ts tests/webapp.playwright.test.ts`
Expected: FAIL, статус 409 вместо 202 и нет текста «В очереди на отправку».

- [ ] **Step 4: `src/webapp/server.ts`**

В подтверждении заменить `sendJson(res, result.success || result.alreadySynced ? 200 : 409, result);`:

```ts
      sendJson(res, result.success || result.alreadySynced ? 200 : result.queued ? 202 : 409, result);
```

В сохранении перед `const saved = ...`: `const wasQueued = workflow.sendQueue.has(invoiceId);`, а успешный ответ:

```ts
        sendJson(res, 200, {
          success: true, message: saved.message, data: saved.data, cardText: saved.cardText, version: saved.version,
          ...(wasQueued && !workflow.sendQueue.has(invoiceId) ? { unqueued: true } : {})
        });
```

- [ ] **Step 5: `src/webapp/index.html`**

Рядом с `let householdOnly = false;`:

```js
    let isQueued = false;
    let statusArgs = [];
```

В `loadInvoiceData` после `householdOnly = json.householdOnly === true;`: `isQueued = json.queued === true;`

В начале `renderInvoiceStatus`: `statusArgs = [status, iikoDocument, iikoKitchenDocument];`, а в конце функции:

```js
      if (isQueued) {
        document.getElementById('status-badge').innerText = 'В очереди на отправку';
        documentStatus.textContent = 'Бот повторит отправку сам и напишет результат. Сохранение правок снимет накладную с очереди.';
        documentStatus.hidden = false;
        document.getElementById('send-iiko').textContent = 'Отправить сейчас';
      }
```

В `sendReviewedInvoice` заменить расчёт `reload` и начало ветвления:

```js
        reload = Boolean(result.success || result.alreadySynced || result.requiresReview || result.partial || result.stale || result.queued);
        const duration = result.durationMs == null ? '' : ` · ${(result.durationMs / 1000).toFixed(1).replace('.', ',')} с`;
        if (result.queued) {
          showToast('Связи с iiko нет. Накладная в очереди, бот отправит её сам.', '🕓');
        } else if (result.success || result.alreadySynced) {
```

В `saveInvoiceNow` после `clearDirty();`:

```js
          if (saved.unqueued) {
            isQueued = false;
            renderInvoiceStatus(...statusArgs);
          }
```

и заменить `showToast('Сохранено в базу!', '✅');`:

```js
          showToast(saved.unqueued ? 'Сохранено. Накладная снята с очереди, отправьте её заново.' : 'Сохранено в базу!', '✅');
```

- [ ] **Step 6: Проверить**

Run: `npx tsx --require ./tests/helpers/test-environment.cjs --test tests/send-queue-webapp.test.ts tests/webapp.test.ts tests/webapp.playwright.test.ts && npm run build`
Expected: PASS, сборка без ошибок.

- [ ] **Step 7: Commit**

```bash
git add src/webapp tests/send-queue-webapp.test.ts tests/webapp.playwright.test.ts
git commit -m "feat(webapp): показывать накладную в очереди отправки"
```

---

### Task 7: README, полная проверка, деплой

**Files:**
- Modify: `README.md`

- [ ] **Step 1: README** — в раздел «Если iiko не отвечает» добавить абзац:

```markdown
Если связь пропала до того, как бот начал создавать документ, накладная встаёт в очередь отправки. Бот повторяет попытки через 30 секунд, 1, 2 и 5 минут, затем каждые 10 минут, всего 2 часа, и пишет результат в чат. Любая правка или отклонение снимает накладную с очереди. Если ответ потерян при создании или сохранении, повтора нет: накладная ждёт проверки.
```

- [ ] **Step 2: Полная проверка**

Run: `npm run build && npm test`
Expected: сборка без ошибок, `fail 0`.

- [ ] **Step 3: Commit и push рабочей ветки**

```bash
git add README.md docs/superpowers
git commit -m "docs: описать очередь отправки в iiko"
git push origin codex/invoice-ux
```

- [ ] **Step 4: Сверить версию Amvera**

Run: `git fetch amvera && git diff --stat 2da2680 amvera/master`
Expected: пусто. Если есть отличия, остановиться и разобрать их до деплоя.

- [ ] **Step 5: Деплой коммитом с двумя родителями, без `--force`**

```bash
release=$(git commit-tree "HEAD^{tree}" -p amvera/master -p HEAD -m "ops: release iiko send queue")
git push amvera "$release:master"
```

- [ ] **Step 6: Проверить деплой**

Run: `curl -sS https://iiko-bot-khamzatd.mia0.amvera.tech/health` и `curl -sS https://iiko-bot-khamzatd.mia0.amvera.tech/webapp | grep -c "В очереди на отправку"`
Expected: `"status":"ok"` и число больше нуля. Накладные для проверки не создавать.
