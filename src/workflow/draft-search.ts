import type { DraftSearch } from '../iiko/lost-draft.js';

/** Soon after the failure, then again: iiko may answer or show the document later. */
const DELAYS_MS = [5_000, 60_000, 300_000];

export interface DraftSearchEvent {
  invoiceId: number;
  search: DraftSearch;
  /** The answer came late, so the chat needs a new message and not only an updated card. */
  notify: boolean;
}

type Listener = (event: DraftSearchEvent) => Promise<void>;

/** Searches iiko for drafts of unconfirmed sends in the background and remembers the last answer. */
export class DraftSearchRunner {
  private timers = new Map<number, unknown>();
  private results = new Map<number, DraftSearch>();
  private listener?: Listener;
  setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms).unref();

  constructor(
    private find: (invoiceId: number) => Promise<DraftSearch | undefined>,
    private unfinished: () => number[]
  ) {}

  /** One search right now. Undefined when the invoice does not wait for a check. */
  async run(invoiceId: number): Promise<DraftSearch | undefined> {
    const search = await this.find(invoiceId);
    if (search) this.results.set(invoiceId, search);
    else this.results.delete(invoiceId);
    return search;
  }

  /** The last answer for this very attempt. */
  last(invoiceId: number, token?: string | null): DraftSearch | undefined {
    const search = this.results.get(invoiceId);
    return search && search.token === token ? search : undefined;
  }

  start(listener: Listener): void {
    this.listener = listener;
    for (const invoiceId of this.unfinished()) this.schedule(invoiceId);
  }

  stop(): void {
    this.listener = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer as NodeJS.Timeout);
    this.timers.clear();
  }

  schedule(invoiceId: number, attempt = 0): void {
    if (!this.listener || this.timers.has(invoiceId)) return;
    this.timers.set(invoiceId, this.setTimer(() => void this.attempt(invoiceId, attempt), DELAYS_MS[attempt]));
  }

  private async attempt(invoiceId: number, attempt: number): Promise<void> {
    this.timers.delete(invoiceId);
    try {
      const search = await this.run(invoiceId);
      if (!search) return;
      const conclusive = !['none', 'unavailable'].includes(search.outcome.status);
      await this.listener?.({ invoiceId, search, notify: conclusive && attempt > 0 });
      if (!conclusive && attempt + 1 < DELAYS_MS.length) this.schedule(invoiceId, attempt + 1);
    } catch (err) {
      console.warn(`[DraftSearch] Не удалось показать результат поиска для #${invoiceId}:`, err);
    }
  }
}
