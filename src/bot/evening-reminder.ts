import { InlineKeyboard } from 'grammy';
import { msUntilNextRun } from '../db/backup.js';
import type { ReminderInvoice } from '../db/invoices.repo.js';
import { invoiceDateInMoscow } from '../workflow/invoice-date.js';
import type { ChatReminder, InvoiceWorkflow } from '../workflow/invoice-workflow.js';
import { escapeHtml } from './formatter.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const RETRY_MS = 15 * MINUTE_MS;
/** The scheduled run and two retries. */
const ATTEMPTS = 3;
/** A restart this long after the scheduled hour still sends the reminder it missed. */
const CATCH_UP_MS = 3 * HOUR_MS;
const SECTION_LIMIT = 8;

export interface ReminderMessage {
  chatId: number;
  text: string;
  keyboard: InlineKeyboard;
}

function invoiceLine(invoice: ReminderInvoice, note = ''): string {
  const supplier = invoice.supplier?.replace(/\s+/g, ' ').trim() || 'Поставщик не указан';
  const details = [invoice.date, [...supplier].slice(0, 36).join(''),
    `${invoice.total.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`, note].filter(Boolean) as string[];
  return `<b>#${invoice.id}</b> · ${details.map(escapeHtml).join(' · ')}`;
}

/** Null when the chat has nothing to act on. */
export function formatReminder({ chatId, unsent, drafts, unchecked }: ChatReminder): ReminderMessage | null {
  if (!unsent.length && !drafts.length && !unchecked.length) return null;
  const parts = ['🔔 <b>Напоминание о накладных</b>'];
  const section = (title: string, invoices: ReminderInvoice[], note: (invoice: ReminderInvoice) => string, command: string) => {
    if (!invoices.length) return;
    const lines = invoices.slice(0, SECTION_LIMIT).map(invoice => invoiceLine(invoice, note(invoice)));
    if (invoices.length > SECTION_LIMIT) lines.push(`И ещё ${invoices.length - SECTION_LIMIT} — ${command}`);
    parts.push([`<b>${title} — ${invoices.length}</b>`, ...lines].join('\n'));
  };
  section('Не отправлены в iiko', unsent,
    invoice => invoice.status === 'needs_review' ? 'проверьте, создан ли черновик' : '', '/work');
  section('Черновики не проведены', drafts, invoice => `iiko №${invoice.document}`, '/sent');
  if (drafts.length) parts.push('Проведите черновики в iikoWeb.');
  if (unchecked.length) {
    const shown = unchecked.slice(0, SECTION_LIMIT).map(invoice => `#${invoice.id}`).join(', ');
    const rest = unchecked.length - SECTION_LIMIT;
    parts.push(`Не удалось проверить в iiko: ${shown}${rest > 0 ? ` и ещё ${rest}` : ''}.`);
  }

  const keyboard = new InlineKeyboard();
  [...unsent.slice(0, SECTION_LIMIT), ...drafts.slice(0, SECTION_LIMIT)].forEach((invoice, index) => {
    if (index && index % 2 === 0) keyboard.row();
    keyboard.text(`Открыть #${invoice.id}`, `work_invoice:${invoice.id}`);
  });
  return { chatId, text: parts.join('\n\n'), keyboard };
}

export interface EveningReminderOptions {
  workflow: Pick<InvoiceWorkflow, 'collectReminders' | 'markReminded' | 'hasAccess'>;
  send: (message: ReminderMessage) => Promise<unknown>;
  hourMsk: number;
  /** A private chat gets reminders only while its owner may use the bot. */
  allowedUserIds: number[];
  log?: (message: string) => void;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Once a day tells every chat which invoices are not in iiko yet and which drafts nobody has posted. */
export class EveningReminder {
  private timer: unknown = null;
  /** Bumped by start()/stop(): a run from an older generation must not schedule anything. */
  private generation = 0;
  private readonly log: (message: string) => void;
  private readonly now: () => Date;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly opts: EveningReminderOptions) {
    this.log = opts.log ?? (m => console.warn(m));
    this.now = opts.now ?? (() => new Date());
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.clearTimer = opts.clearTimer ?? (h => clearTimeout(h as NodeJS.Timeout));
  }

  /** False when a chat has to be tried again. The last attempt sends what is known. Never throws. */
  async runOnce(lastAttempt = false): Promise<boolean> {
    let complete = true;
    try {
      const now = this.now();
      const day = invoiceDateInMoscow(now);
      const hasAccess = (chatId: number) => chatId < 0 || this.opts.workflow.hasAccess(chatId, this.opts.allowedUserIds);
      for (const reminder of await this.opts.workflow.collectReminders(now, day, hasAccess)) {
        if (reminder.unchecked.length && !lastAttempt) {
          complete = false;
          continue;
        }
        try {
          const message = formatReminder(reminder);
          if (message) await this.opts.send(message);
          this.opts.workflow.markReminded(reminder.chatId, day);
        } catch (err) {
          complete = false;
          this.log(`⚠️ Напоминание не отправлено: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      complete = false;
      this.log(`⚠️ Не удалось собрать напоминания: ${err instanceof Error ? err.message : String(err)}`);
    }
    return complete;
  }

  start(): void {
    this.stop();
    const untilNext = msUntilNextRun(this.now(), this.opts.hourMsk);
    const missedRecently = DAY_MS - untilNext < CATCH_UP_MS;
    this.schedule(missedRecently ? MINUTE_MS : untilNext, 1);
  }

  stop(): void {
    this.generation++;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(ms: number, attempt: number): void {
    const generation = this.generation;
    this.timer = this.setTimer(() => {
      void this.runOnce(attempt === ATTEMPTS).then(complete => {
        if (generation !== this.generation) return;
        if (!complete && attempt < ATTEMPTS) this.schedule(RETRY_MS, attempt + 1);
        else this.schedule(msUntilNextRun(this.now(), this.opts.hourMsk), 1);
      });
    }, ms);
  }
}
