import crypto from 'node:crypto';

/**
 * Версия накладной для оптимистичных записей: короткий хеш сохранённого `raw_json`.
 * Все сравнения версий идут через `isCurrentVersion`, правило «накладная изменилась»
 * не копируется по вызывающим модулям.
 */
export function invoiceVersion(rawJson?: string | null): string {
  return crypto.createHash('sha1').update(rawJson ?? '').digest('hex').slice(0, 16);
}

/** Версия, с которой пользователь открыл накладную, всё ещё совпадает с сохранённой. */
export function isCurrentVersion(rawJson: string | null | undefined, version: string): boolean {
  return invoiceVersion(rawJson) === version;
}
