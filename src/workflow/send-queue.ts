import type { InvoicesRepository } from '../db/invoices.repo.js';
import type { SendQueueEntry } from '../db/send-queue.store.js';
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
    this.repo.queuedSends.add({ invoiceId, version, attempts: 1, queuedAt: now, nextAttemptAt: now + nextDelay(1) });
    this.schedule();
  }

  has(invoiceId: number): boolean {
    return Boolean(this.repo.queuedSends.get(invoiceId));
  }

  /** A running attempt cannot be interrupted. */
  cancel(invoiceId: number): boolean {
    return !this.isSending(invoiceId) && this.repo.queuedSends.remove(invoiceId);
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
    for (const { invoiceId } of this.repo.queuedSends.list()) {
      const entry = this.repo.queuedSends.get(invoiceId);
      if (!entry || entry.nextAttemptAt > this.now() || this.isSending(invoiceId)) continue;
      await this.attempt(entry);
    }
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.listener) return;
    const [next] = this.repo.queuedSends.list();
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
      this.repo.queuedSends.remove(invoiceId);
      return;
    }
    if (domain.invoice.status === 'needs_review') {
      // The process stopped in the middle of an attempt: the draft may already exist.
      this.repo.queuedSends.remove(invoiceId);
      this.repo.recordEvent('send_uncertain', invoiceId);
      await this.notify({ kind: 'interrupted', invoiceId, reviewToken: domain.invoice.iiko_attempt_token || undefined });
      return;
    }
    if (this.now() > deadline) {
      await this.expire(invoiceId);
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
      this.repo.queuedSends.remove(invoiceId);
      await this.notify({ kind: 'result', invoiceId, result });
      return;
    }

    if (!this.repo.queuedSends.get(invoiceId)) return;
    const attempts = entry.attempts + 1;
    const nextAttemptAt = this.now() + nextDelay(attempts);
    if (nextAttemptAt > deadline) {
      await this.expire(invoiceId);
      return;
    }
    this.repo.queuedSends.add({ ...entry, attempts, nextAttemptAt });
    // The kitchen draft appeared during this attempt: the card must show its number.
    if (result.partial && !kitchenBefore) {
      await this.notify({ kind: 'result', invoiceId, result: { ...result, queued: true } });
    }
  }

  private async expire(invoiceId: number): Promise<void> {
    this.repo.queuedSends.remove(invoiceId);
    this.repo.recordEvent('send_expired', invoiceId);
    await this.notify({ kind: 'expired', invoiceId });
  }

  private async notify(event: SendQueueEvent): Promise<void> {
    try {
      await this.listener?.(event);
    } catch (err) {
      console.warn(`[SendQueue] Не удалось сообщить о накладной #${event.invoiceId}:`, err);
    }
  }
}
