import type { DatabaseSync } from 'node:sqlite';

/** Сохранённые справочники iiko, чтобы не ждать iiko после перезапуска. */
export class IikoReferenceStore {
  constructor(private readonly db: DatabaseSync) {}

  get<T>(kind: string): { data: T; updatedAt: string } | null {
    const stmt = this.db.prepare(`
      SELECT payload_json, updated_at
      FROM iiko_reference_cache
      WHERE kind = ?
    `);
    const row = stmt.get(kind) as { payload_json: string; updated_at: string } | undefined;
    if (!row) return null;
    try {
      return {
        data: JSON.parse(row.payload_json) as T,
        updatedAt: row.updated_at
      };
    } catch {
      return null;
    }
  }

  save(kind: string, data: unknown, updatedAt = new Date().toISOString()): void {
    const stmt = this.db.prepare(`
      INSERT INTO iiko_reference_cache (kind, payload_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(kind) DO UPDATE SET
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `);
    stmt.run(kind, JSON.stringify(data), updatedAt);
  }

  clear(): void {
    this.db.prepare('DELETE FROM iiko_reference_cache').run();
  }
}
