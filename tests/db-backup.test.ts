import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSnapshot, msUntilNextRun, DailyBackup, BackupSender } from '../src/db/backup.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'iiko-backup-'));
}

function seededDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE product_mappings (raw_name TEXT PRIMARY KEY, iiko_product_name TEXT)');
  db.prepare('INSERT INTO product_mappings VALUES (?, ?)').run('лук', 'Лук репчатый');
  db.prepare('INSERT INTO product_mappings VALUES (?, ?)').run('говядина', 'Говядина мякоть');
  return db;
}

test('createSnapshot writes a consistent copy that opens with the same rows', () => {
  const dir = tempDir();
  const file = createSnapshot(seededDb(), dir, new Date('2026-12-03T00:00:00Z'));

  assert.strictEqual(path.basename(file), 'invoices-2026-12-03.db');
  const copy = new DatabaseSync(file);
  const rows = copy.prepare('SELECT raw_name FROM product_mappings ORDER BY raw_name').all();
  copy.close();
  assert.deepStrictEqual(rows.map(r => r.raw_name), ['говядина', 'лук']);
});

test('createSnapshot replaces a leftover file with the same name', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'invoices-2026-12-03.db'), 'garbage');
  const file = createSnapshot(seededDb(), dir, new Date('2026-12-03T00:00:00Z'));
  const copy = new DatabaseSync(file);
  assert.strictEqual((copy.prepare('SELECT COUNT(*) AS n FROM product_mappings').get() as { n: number }).n, 2);
  copy.close();
});

test('msUntilNextRun targets the next given hour in Moscow time', () => {
  // 2026-12-03 02:00 MSK = 2026-12-02 23:00 UTC; next 03:00 MSK is 1 hour later
  assert.strictEqual(msUntilNextRun(new Date('2026-12-02T23:00:00Z'), 3), 60 * 60 * 1000);
  // 04:00 MSK -> next 03:00 MSK is 23 hours later
  assert.strictEqual(msUntilNextRun(new Date('2026-12-03T01:00:00Z'), 3), 23 * 60 * 60 * 1000);
  // exactly 03:00 MSK -> schedule for tomorrow, not now
  assert.strictEqual(msUntilNextRun(new Date('2026-12-03T00:00:00Z'), 3), 24 * 60 * 60 * 1000);
});

test('DailyBackup.runOnce sends the snapshot to the admin and removes the temp file', async () => {
  const dir = tempDir();
  const sent: { chatId: number; filePath: string; existed: boolean; caption: string }[] = [];
  const sender: BackupSender = {
    async sendDocument(chatId, filePath, caption) {
      sent.push({ chatId, filePath, existed: fs.existsSync(filePath), caption });
    }
  };

  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, dailyDir: path.join(dir, 'daily'), log: () => {} });
  const ok = await backup.runOnce(new Date('2026-12-03T00:00:00Z'));

  assert.strictEqual(ok, true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].chatId, 42);
  assert.strictEqual(sent[0].existed, true);
  assert.match(sent[0].caption, /2026-12-03/);
  assert.strictEqual(fs.existsSync(sent[0].filePath), false);
});

test('DailyBackup.runOnce reports failure without throwing and cleans up', async () => {
  const dir = tempDir();
  const errors: string[] = [];
  const sender: BackupSender = {
    async sendDocument() {
      throw new Error('Telegram 500');
    }
  };

  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, dailyDir: path.join(dir, 'daily'), log: m => errors.push(m) });
  const ok = await backup.runOnce(new Date('2026-12-03T00:00:00Z'));

  assert.strictEqual(ok, false);
  assert.ok(errors.some(e => e.includes('Telegram 500')));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('DailyBackup cleans up and can run again in a directory with a non-ASCII name', async () => {
  const dir = path.join(tempDir(), 'резервные копии');
  const sender: BackupSender = { async sendDocument() {} };
  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, dailyDir: path.join(dir, 'daily'), log: () => {} });
  const now = new Date('2026-12-03T00:00:00Z');

  assert.strictEqual(await backup.runOnce(now), true);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(await backup.runOnce(now), true, 'second run on the same day succeeds');
});

test('DailyBackup skips a run that starts while another one is in progress', async () => {
  const dir = tempDir();
  let release: () => void = () => {};
  let sends = 0;
  const sender: BackupSender = {
    async sendDocument() {
      sends++;
      await new Promise<void>(r => { release = r; });
    }
  };
  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, dailyDir: path.join(dir, 'daily'), log: () => {} });
  const first = backup.runOnce();
  assert.strictEqual(await backup.runOnce(), false);
  release();
  assert.strictEqual(await first, true);
  assert.strictEqual(sends, 1);
});

test('DailyBackup schedules tomorrow even when the timer fires a moment early', async () => {
  const timers: { ms: number; fn: () => void }[] = [];
  // 02:59:59.999 MSK: one millisecond before the planned 03:00 run
  const backup = new DailyBackup({
    db: seededDb(), sender: { async sendDocument() {} }, chatId: 42, hourMsk: 3, tmpDir: tempDir(), dailyDir: tempDir(), log: () => {},
    now: () => new Date('2026-12-02T23:59:59.999Z'),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  });
  backup.start();
  timers[0].fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(timers[1].ms > 23 * 60 * 60 * 1000, `next run is tomorrow, got ${timers[1].ms} ms`);
  backup.stop();
});

/** A daily run with hand-driven timers. dailyDir may be blocked by a file to make copies fail. */
function daily(now: () => Date = () => new Date('2026-12-03T00:00:00Z')) {
  const dir = tempDir();
  const dailyDir = path.join(dir, 'daily');
  const timers: { ms: number; fn: () => void }[] = [];
  const documents: string[] = [];
  const failures: string[] = [];
  const backup = new DailyBackup({
    db: seededDb(), chatId: 42, hourMsk: 3, tmpDir: dir, dailyDir, log: () => {}, now,
    sender: { async sendDocument(_chatId, filePath) { documents.push(filePath); } },
    onFailure: async reason => { failures.push(reason); },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  });
  return { backup, dailyDir, timers, documents, failures };
}

test('the daily copy stays on the server and nothing is sent', () => {
  const { backup, dailyDir, timers, documents, failures } = daily();
  backup.start();
  timers[0].fn();
  assert.deepStrictEqual(fs.readdirSync(dailyDir), ['invoices-2026-12-03.db']);
  const copy = new DatabaseSync(path.join(dailyDir, 'invoices-2026-12-03.db'));
  assert.strictEqual((copy.prepare('SELECT COUNT(*) AS n FROM product_mappings').get() as { n: number }).n, 2);
  copy.close();
  assert.deepStrictEqual([documents, failures], [[], []]);
  assert.strictEqual(timers[1].ms, 24 * 60 * 60 * 1000);
});

test('only the last seven daily copies are kept, other files are left alone', () => {
  const { backup, dailyDir } = daily();
  fs.mkdirSync(dailyDir);
  fs.writeFileSync(path.join(dailyDir, 'notes.txt'), 'mine');
  for (let day = 1; day <= 9; day++) assert.strictEqual(backup.runDaily(new Date(`2026-12-0${day}T00:00:00Z`)), true);
  assert.deepStrictEqual(fs.readdirSync(dailyDir).sort(),
    [...[3, 4, 5, 6, 7, 8, 9].map(day => `invoices-2026-12-0${day}.db`), 'notes.txt']);
});

test('a failed daily copy is retried in an hour, and only a second failure is reported', () => {
  const { backup, dailyDir, timers, failures } = daily();
  fs.writeFileSync(dailyDir, 'a file where the folder should be');
  backup.start();
  timers[0].fn();
  assert.deepStrictEqual(failures, []);
  assert.strictEqual(timers[1].ms, 60 * 60 * 1000, 'retry in one hour');
  timers[1].fn();
  assert.strictEqual(failures.length, 1);
  assert.ok(failures[0]);
  assert.strictEqual(timers[2].ms, 24 * 60 * 60 * 1000, 'back to the daily schedule');

  fs.unlinkSync(dailyDir);
  timers[2].fn();
  assert.strictEqual(failures.length, 1);
  assert.strictEqual(fs.readdirSync(dailyDir).length, 1);
});

test('/backup does not touch the daily copy of the same day', async () => {
  const { backup, dailyDir, documents } = daily();
  assert.strictEqual(backup.runDaily(), true);
  assert.strictEqual(await backup.runOnce(), true);
  assert.strictEqual(documents.length, 1);
  assert.deepStrictEqual(fs.readdirSync(dailyDir), ['invoices-2026-12-03.db']);
});

test('stop() then start() leaves exactly one active schedule', () => {
  const active = new Map<number, () => void>();
  let id = 0;
  const backup = new DailyBackup({
    db: seededDb(), sender: { async sendDocument() {} }, chatId: 42, hourMsk: 3, tmpDir: tempDir(), dailyDir: tempDir(), log: () => {},
    now: () => new Date('2026-12-03T00:00:00Z'),
    setTimer: fn => { active.set(++id, fn); return id; },
    clearTimer: handle => { active.delete(handle as number); }
  });
  const fire = () => { const [[handle, fn]] = active; active.delete(handle); fn(); };
  backup.start();
  fire();
  backup.stop();
  assert.strictEqual(active.size, 0);
  backup.start();
  fire();
  assert.strictEqual(active.size, 1);
});

test('a daily copy that meets a running /backup is made a minute later', async () => {
  const dir = tempDir();
  const dailyDir = path.join(dir, 'daily');
  const timers: { ms: number; fn: () => void }[] = [];
  let release: () => void = () => {};
  const backup = new DailyBackup({
    db: seededDb(), chatId: 42, hourMsk: 3, tmpDir: dir, dailyDir, log: () => {},
    sender: { async sendDocument() { await new Promise<void>(r => { release = r; }); } },
    now: () => new Date('2026-12-03T00:00:00Z'),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  });
  backup.start();
  const manual = backup.runOnce();
  timers[0].fn();
  assert.strictEqual(timers[1].ms, 60 * 1000);
  release();
  await manual;
  timers[1].fn();
  assert.deepStrictEqual(fs.readdirSync(dailyDir), ['invoices-2026-12-03.db']);
  assert.strictEqual(timers[2].ms, 24 * 60 * 60 * 1000);
});
