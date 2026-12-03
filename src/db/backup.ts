import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MSK_OFFSET_MS = 3 * HOUR_MS;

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
  db.prepare('VACUUM INTO ?').run(file);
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

  /** Makes a snapshot, sends it and deletes the local copy. Never throws. */
  async runOnce(now = this.now()): Promise<boolean> {
    let file: string | null = null;
    try {
      file = createSnapshot(this.opts.db, this.opts.tmpDir, now);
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
    this.schedule(msUntilNextRun(this.now(), this.opts.hourMsk), false);
  }

  stop(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(ms: number, isRetry: boolean): void {
    this.timer = this.setTimer(() => {
      void this.runOnce().then(ok => {
        if (!ok && !isRetry) {
          this.schedule(HOUR_MS, true);
        } else {
          this.schedule(msUntilNextRun(this.now(), this.opts.hourMsk), false);
        }
      });
    }, ms);
  }
}
