import type { DatabaseSync } from 'node:sqlite';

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

/** Очередь накладных, ожидающих, пока iiko станет доступен. */
export class SendQueueStore {
  constructor(private readonly db: DatabaseSync) {}

  add(entry: SendQueueEntry): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO iiko_send_queue (invoice_id, version, attempts, queued_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(entry.invoiceId, entry.version, entry.attempts, entry.queuedAt, entry.nextAttemptAt);
  }

  get(invoiceId: number): SendQueueEntry | undefined {
    const row = this.db.prepare(`SELECT ${SEND_QUEUE_COLUMNS} FROM iiko_send_queue WHERE invoice_id = ?`).get(invoiceId);
    return row ? { ...(row as unknown as SendQueueEntry) } : undefined;
  }

  remove(invoiceId: number): boolean {
    return this.db.prepare('DELETE FROM iiko_send_queue WHERE invoice_id = ?').run(invoiceId).changes > 0;
  }

  list(): SendQueueEntry[] {
    const rows = this.db.prepare(`SELECT ${SEND_QUEUE_COLUMNS} FROM iiko_send_queue ORDER BY next_attempt_at, invoice_id`).all();
    return rows.map(row => ({ ...(row as unknown as SendQueueEntry) }));
  }
}
