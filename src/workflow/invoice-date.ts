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

const DAY_MS = 86_400_000;
/** The same limits as in the Mini App editor. */
const FUTURE_DAYS = 7;
const OLD_DAYS = 183;

const daysAhead = (iso: string, now: Date) =>
  (Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${invoiceDateInMoscow(now)}T00:00:00Z`)) / DAY_MS;

/**
 * Adds the year to «30.12» and the century to «30.12.26». Without a year the latest date that has come
 * or comes within a week is meant: in January «30.12» is last year's. Anything else is returned as is.
 */
export function completeInvoiceDate(raw: string, now = new Date()): string {
  const parts = raw.trim().match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{2})?)?$/);
  if (!parts) return raw;
  const day = `${parts[1].padStart(2, '0')}.${parts[2].padStart(2, '0')}`;
  if (parts[3]) return normalizeInvoiceDate(`${day}.20${parts[3]}`) ? `${day}.20${parts[3]}` : raw;
  const nextYear = Number(invoiceDateInMoscow(now).slice(0, 4)) + 1;
  // 29 February may be up to eight years back.
  for (let year = nextYear; year >= nextYear - 9; year--) {
    const iso = normalizeInvoiceDate(`${day}.${year}`);
    if (iso && daysAhead(iso, now) <= FUTURE_DAYS) return `${day}.${year}`;
  }
  return raw;
}

/** Why the date needs a look before sending; undefined for an ordinary one. */
export function invoiceDateIssue(raw: string | undefined, now = new Date()): string | undefined {
  const date = raw?.trim();
  if (!date) return 'Не указана дата';
  const iso = normalizeInvoiceDate(date);
  if (!iso) return `Дата «${date}» не читается, нужен вид ДД.ММ.ГГГГ`;
  const days = daysAhead(iso, now);
  if (days > FUTURE_DAYS) return `Дата ${date} ещё не наступила, сверьте её с накладной`;
  if (days < -OLD_DAYS) return `Накладной от ${date} больше полугода, проверьте год`;
  return undefined;
}
