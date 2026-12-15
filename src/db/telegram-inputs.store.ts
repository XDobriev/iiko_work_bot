import type { DatabaseSync } from 'node:sqlite';

export interface TelegramInvoiceInput {
  chatId: number;
  messageId: number;
  userId?: number;
  type: 'photo' | 'voice';
  fileId: string;
  caption?: string;
}

export interface TelegramInvoiceQueueEntry extends Omit<TelegramInvoiceInput, 'userId' | 'caption'> {
  id: number;
  userId: number | null;
  caption: string | null;
  failed: 0 | 1;
}

const telegramInputColumns = 'id, chat_id AS chatId, message_id AS messageId, user_id AS userId, type, file_id AS fileId, caption, failed';

/** Файлы и голосовые, принятые из Telegram и ещё не превращённые в накладную. */
export class TelegramInputStore {
  constructor(private readonly db: DatabaseSync) {}

  add(input: TelegramInvoiceInput): TelegramInvoiceQueueEntry {
    this.db.prepare(`
      INSERT INTO telegram_invoice_queue (chat_id, message_id, user_id, type, file_id, caption)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (chat_id, message_id) DO NOTHING
    `).run(input.chatId, input.messageId, input.userId ?? null, input.type, input.fileId, input.caption ?? null);
    return this.get(input.chatId, input.messageId)!;
  }

  get(chatId: number, messageId: number): TelegramInvoiceQueueEntry | undefined {
    return this.db.prepare(`
      SELECT ${telegramInputColumns} FROM telegram_invoice_queue WHERE chat_id = ? AND message_id = ?
    `).get(chatId, messageId) as TelegramInvoiceQueueEntry | undefined;
  }

  pending(): TelegramInvoiceQueueEntry[] {
    return this.db.prepare(`SELECT ${telegramInputColumns} FROM telegram_invoice_queue WHERE failed = 0 ORDER BY id`)
      .all() as unknown as TelegramInvoiceQueueEntry[];
  }

  remove(id: number): void {
    this.db.prepare('DELETE FROM telegram_invoice_queue WHERE id = ?').run(id);
  }

  markFailed(id: number): void {
    this.db.prepare("UPDATE telegram_invoice_queue SET failed = 1, caption = NULL, file_id = '' WHERE id = ?").run(id);
  }
}
