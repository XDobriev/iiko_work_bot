import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MSK_OFFSET_MS = 3 * HOUR_MS;
/** Telegram Bot API limit for documents sent by a bot. */
const TELEGRAM_DOCUMENT_LIMIT_BYTES = 50 * 1024 * 1024;
/** Daily copies kept on the server; older ones are deleted. */
const KEEP_DAILY_COPIES = 7;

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

/** Nobody looks at the daily copy, so a damaged one must be noticed right away. */
function checkSnapshot(file: string): void {
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    const result = Object.values(copy.prepare('PRAGMA quick_check(1)').get() ?? {})[0];
    if (result !== 'ok') throw new Error(`копия повреждена: ${result}`);
  } finally {
    copy.close();
  }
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
  /** Daily copies stay here. Not tmpDir: /backup deletes its file after sending. */
  dailyDir: string;
  /** Called when the daily copy failed twice in a row. */
  onFailure?: (reason: string) => Promise<void>;
  log?: (message: string) => void;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Keeps a daily database copy on the server and stays silent unless it fails twice. /backup sends a copy on demand. */
export class DailyBackup {
  private timer: unknown = null;
  private running = false;
  private lastError = '';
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

  /** Makes the daily copy, checks it and deletes old ones. Sends nothing. Never throws. */
  runDaily(now = this.now()): boolean {
    let file: string | null = null;
    try {
      file = createSnapshot(this.opts.db, this.opts.dailyDir, now);
      checkSnapshot(file);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log(`⚠️ Резервная копия не создана: ${this.lastError}`);
      try {
        if (file) removeFile(file); // a damaged copy must not push out a good one
      } catch { /* the failure is already reported */ }
      return false;
    }
    try {
      const copies = fs.readdirSync(this.opts.dailyDir).filter(name => /^invoices-\d{4}-\d{2}-\d{2}\.db$/.test(name)).sort();
      for (const name of copies.slice(0, -KEEP_DAILY_COPIES)) removeFile(path.join(this.opts.dailyDir, name));
    } catch (err) {
      this.log(`⚠️ Не удалось удалить старые копии: ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  }

  start(): void {
    this.stop();
    this.schedule(msUntilNextRun(this.now(), this.opts.hourMsk), false);
  }

  stop(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(ms: number, isRetry: boolean): void {
    this.timer = this.setTimer(() => {
      if (this.running) {
        // /backup is sending its own copy right now; the daily one is still needed on the server.
        this.schedule(MINUTE_MS, isRetry);
        return;
      }
      const ok = this.runDaily();
      if (!ok && !isRetry) {
        this.schedule(HOUR_MS, true);
        return;
      }
      if (!ok) {
        void this.opts.onFailure?.(this.lastError).catch(err =>
          this.log(`⚠️ Не удалось сообщить о сбое резервной копии: ${err instanceof Error ? err.message : String(err)}`));
      }
      // +1 minute: a timer that fires slightly early must not schedule today's run again
      this.schedule(msUntilNextRun(new Date(this.now().getTime() + MINUTE_MS), this.opts.hourMsk) + MINUTE_MS, false);
    }, ms);
  }
}
