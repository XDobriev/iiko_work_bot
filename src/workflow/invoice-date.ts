const moscowDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit'
});

export function invoiceDateInMoscow(now = new Date()): string {
  return moscowDate.format(now);
}

export function normalizeInvoiceDate(raw?: string): string | null {
  const entered = raw?.trim() || '';
  const russian = entered.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  const iso = russian
    ? `${russian[3]}-${russian[2].padStart(2, '0')}-${russian[1].padStart(2, '0')}`
    : entered;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
}

export function invoiceDateVariants(iso: string): string[] {
  const [year, month, day] = iso.split('-');
  return [
    iso, `${day}.${month}.${year}`, `${Number(day)}.${month}.${year}`,
    `${day}.${Number(month)}.${year}`, `${Number(day)}.${Number(month)}.${year}`
  ];
}
