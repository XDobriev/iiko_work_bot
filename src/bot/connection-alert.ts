const MINUTE_MS = 60_000;
const CHECK_MS = 2 * MINUTE_MS;
/** Shorter breaks are common and pass on their own. */
const ALERT_AFTER_MS = 10 * MINUTE_MS;

export interface IikoConnectionAlertOptions {
  /** Rejects when iiko cannot be reached. */
  check: () => Promise<void>;
  send: (text: string) => Promise<unknown>;
  log?: (message: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / MINUTE_MS);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} ч ${minutes % 60} мин` : `${minutes} мин`;
}

/** Tells the admin once that iiko is unreachable and once that it is back. */
export class IikoConnectionAlert {
  private timer: unknown = null;
  /** Bumped by start()/stop(): a check from an older generation must not schedule anything. */
  private generation = 0;
  private downSince: number | null = null;
  private restoredAt: number | null = null;
  private alerted = false;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly opts: IikoConnectionAlertOptions) {
    this.log = opts.log ?? (m => console.warn(m));
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.clearTimer = opts.clearTimer ?? (h => clearTimeout(h as NodeJS.Timeout));
  }

  /** Never throws. A message that was not delivered is tried again at the next check. */
  async runOnce(): Promise<void> {
    let failure: string | null = null;
    try {
      await this.opts.check();
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    const now = this.now();
    try {
      if (failure !== null) await this.onFailure(now, failure);
      else await this.onSuccess(now);
    } catch (err) {
      this.log(`⚠️ Сообщение о связи с iiko не отправлено: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  start(): void {
    this.stop();
    this.schedule();
  }

  stop(): void {
    this.generation++;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private async onFailure(now: number, reason: string): Promise<void> {
    this.restoredAt = null;
    if (this.downSince === null) {
      this.downSince = now;
      this.log(`[iiko] Нет связи: ${reason}`);
    }
    const missing = now - this.downSince;
    if (this.alerted || missing < ALERT_AFTER_MS) return;
    await this.opts.send(`⚠️ Нет связи с iiko уже ${duration(missing)}.\n\n` +
      'Накладные не отправляются, справочники не обновляются. Я продолжаю проверять и напишу, когда связь вернётся.');
    this.alerted = true;
  }

  private async onSuccess(now: number): Promise<void> {
    if (this.downSince === null) return;
    if (this.restoredAt === null) {
      this.restoredAt = now;
      this.log('[iiko] Связь восстановлена');
    }
    if (this.alerted) {
      await this.opts.send(`✅ Связь с iiko восстановлена. Её не было примерно ${duration(this.restoredAt - this.downSince)}.\n\n` +
        'Проверьте в /work, не остались ли неотправленные накладные.');
    }
    this.downSince = null;
    this.restoredAt = null;
    this.alerted = false;
  }

  private schedule(): void {
    const generation = this.generation;
    this.timer = this.setTimer(() => {
      void this.runOnce().then(() => {
        if (generation === this.generation) this.schedule();
      });
    }, CHECK_MS);
  }
}
