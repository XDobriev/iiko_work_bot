import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MSK_OFFSET_MS = 3 * HOUR_MS;
/** Telegram Bot API limit for documents sent by a bot. */
const TELEGRAM_DOCUMENT_LIMIT_BYTES = 50 * 1024 * 1024;

/** Delivers a backup file somewhere outside the server (Telegram in production). */
export interface BackupSender {
  sendDocument(chatId: number, filePath: string, caption: string): Promise<void>;
}

/**
 * Deletes a file if it exists. Not fs.rmSync: on Windows with Node 24 it silently
 * leaves files in place when the path contains non-ASCII characters.
 */
function removeFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function mskDate(now: Date): string {
  return new Date(now.getTime() + MSK_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Writes a consistent copy of the database with VACUUM INTO.
 * Safe while the bot is writing: SQLite takes a read transaction for the copy.
 */
export function createSnapshot(db: DatabaseSync, dir: string, now = new Date()): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `invoices-${mskDate(now)}.db`);
  removeFile(file);
  try {
    db.prepare('VACUUM INTO ?').run(file);
  } catch (err) {
    removeFile(file); // a half-written copy (e.g. disk full) must not stay behind
    throw err;
  }
  return file;
}

/** Milliseconds until the next `hourMsk`:00 in Moscow time, strictly in the future. */
export function msUntilNextRun(now: Date, hourMsk: number): number {
  const mskNow = now.getTime() + MSK_OFFSET_MS;
  const dayStart = Math.floor(mskNow / DAY_MS) * DAY_MS;
  let target = dayStart + hourMsk * HOUR_MS;
  if (target <= mskNow) target += DAY_MS;
  return target - mskNow;
}

export interface DailyBackupOptions {
  db: DatabaseSync;
  sender: BackupSender;
  chatId: number;
  hourMsk: number;
  tmpDir: string;
  log?: (message: string) => void;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Sends a database snapshot to the admin once a day, with one retry an hour after a failure. */
export class DailyBackup {
  private timer: unknown = null;
  private running = false;
  /** Bumped by start()/stop(): a run from an older generation must not schedule anything. */
  private generation = 0;
  private readonly log: (message: string) => void;
  private readonly now: () => Date;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly opts: DailyBackupOptions) {
    this.log = opts.log ?? (m => console.warn(m));
    this.now = opts.now ?? (() => new Date());
    this.setTimer = opts.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
    this.clearTimer = opts.clearTimer ?? (h => clearTimeout(h as NodeJS.Timeout));
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Makes a snapshot, sends it and deletes the local copy. Never throws. */
  async runOnce(now = this.now()): Promise<boolean> {
    if (this.running) {
      this.log('⚠️ Резервная копия уже создаётся, повторный запуск пропущен');
      return false;
    }
    this.running = true;
    let file: string | null = null;
    try {
      file = createSnapshot(this.opts.db, this.opts.tmpDir, now);
      const size = fs.statSync(file).size;
      if (size > TELEGRAM_DOCUMENT_LIMIT_BYTES) {
        throw new Error(`копия весит ${(size / 1024 / 1024).toFixed(1)} МБ, Telegram принимает до 50 МБ`);
      }
      await this.opts.sender.sendDocument(
        this.opts.chatId,
        file,
        `🗄 Резервная копия базы за ${mskDate(now)}`
      );
      return true;
    } catch (err) {
      this.log(`⚠️ Резервная копия не отправлена: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      this.running = false;
      if (file) {
        try {
          removeFile(file);
        } catch (err) {
          this.log(`⚠️ Не удалось удалить временную копию ${file}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  start(): void {
    this.stop();
    this.schedule(msUntilNextRun(this.now(), this.opts.hourMsk), false);
  }

  stop(): void {
    this.generation++;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(ms: number, isRetry: boolean): void {
    const generation = this.generation;
    this.timer = this.setTimer(() => {
      if (this.running) {
        // A manual /backup is already sending today's copy: just plan the next day.
        // If that manual run fails, the admin sees its error and can repeat /backup; no auto retry.
        this.schedule(msUntilNextRun(new Date(this.now().getTime() + MINUTE_MS), this.opts.hourMsk) + MINUTE_MS, false);
        return;
      }
      void this.runOnce().then(ok => {
        if (generation !== this.generation) return;
        if (!ok && !isRetry) {
          this.schedule(HOUR_MS, true);
        } else {
          // +1 minute: a timer that fires slightly early must not schedule today's run again
          this.schedule(msUntilNextRun(new Date(this.now().getTime() + MINUTE_MS), this.opts.hourMsk) + MINUTE_MS, false);
        }
      });
    }, ms);
  }
}
