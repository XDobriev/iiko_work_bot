import type { DatabaseSync } from 'node:sqlite';

/** Какую накладную сейчас правит пользователь (bot_edit_sessions). */
export class EditSessionStore {
  constructor(private readonly db: DatabaseSync) {}

  save(userId: number, session: {
    invoiceId: number;
    cardMessageId: number;
    chatId: number;
    editPromptMessageId?: number;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO bot_edit_sessions (user_id, invoice_id, card_message_id, chat_id, edit_prompt_message_id, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now', 'localtime'))
      ON CONFLICT(user_id) DO UPDATE SET
        invoice_id = excluded.invoice_id,
        card_message_id = excluded.card_message_id,
        chat_id = excluded.chat_id,
        edit_prompt_message_id = excluded.edit_prompt_message_id,
        updated_at = datetime('now', 'localtime')
    `);
    stmt.run(
      userId,
      session.invoiceId,
      session.cardMessageId,
      session.chatId,
      session.editPromptMessageId ?? null
    );
  }

  get(userId: number): {
    invoiceId: number;
    cardMessageId: number;
    chatId: number;
    editPromptMessageId?: number;
  } | null {
    const stmt = this.db.prepare(`
      SELECT invoice_id, card_message_id, chat_id, edit_prompt_message_id
      FROM bot_edit_sessions
      WHERE user_id = ?
    `);
    const row = stmt.get(userId) as {
      invoice_id: number;
      card_message_id: number;
      chat_id: number;
      edit_prompt_message_id?: number | null;
    } | undefined;

    if (!row) return null;
    return {
      invoiceId: row.invoice_id,
      cardMessageId: row.card_message_id,
      chatId: row.chat_id,
      editPromptMessageId: row.edit_prompt_message_id ?? undefined
    };
  }

  delete(userId: number): boolean {
    const stmt = this.db.prepare('DELETE FROM bot_edit_sessions WHERE user_id = ?');
    const res = stmt.run(userId);
    return res.changes > 0;
  }
}
