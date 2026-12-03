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

  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, log: () => {} });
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

  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, log: m => errors.push(m) });
  const ok = await backup.runOnce(new Date('2026-12-03T00:00:00Z'));

  assert.strictEqual(ok, false);
  assert.ok(errors.some(e => e.includes('Telegram 500')));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('DailyBackup retries once an hour after a failed scheduled run', async () => {
  const dir = tempDir();
  let calls = 0;
  const sender: BackupSender = {
    async sendDocument() {
      calls++;
      if (calls === 1) throw new Error('network down');
    }
  };
  const timers: { ms: number; fn: () => void }[] = [];
  const backup = new DailyBackup({
    db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, log: () => {},
    now: () => new Date('2026-12-03T00:00:00Z'),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  });

  backup.start();
  assert.strictEqual(timers.length, 1);
  assert.strictEqual(timers[0].ms, 24 * 60 * 60 * 1000);

  timers[0].fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.strictEqual(calls, 1);
  assert.strictEqual(timers[1].ms, 60 * 60 * 1000, 'retry in one hour');

  timers[1].fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.strictEqual(calls, 2);
  assert.strictEqual(timers[2].ms, 24 * 60 * 60 * 1000, 'back to daily schedule');
  backup.stop();
});

test('DailyBackup cleans up and can run again in a directory with a non-ASCII name', async () => {
  const dir = path.join(tempDir(), 'резервные копии');
  const sender: BackupSender = { async sendDocument() {} };
  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, log: () => {} });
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
  const backup = new DailyBackup({ db: seededDb(), sender, chatId: 42, hourMsk: 3, tmpDir: dir, log: () => {} });
  const first = backup.runOnce();
  assert.strictEqual(await backup.runOnce(), false);
  release();
  assert.strictEqual(await first, true);
  assert.strictEqual(sends, 1);
});

test('DailyBackup does not reschedule after stop() during a run', async () => {
  const timers: { ms: number; fn: () => void }[] = [];
  const backup = new DailyBackup({
    db: seededDb(), sender: { async sendDocument() {} }, chatId: 42, hourMsk: 3, tmpDir: tempDir(), log: () => {},
    now: () => new Date('2026-12-03T00:00:00Z'),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  });
  backup.start();
  timers[0].fn();
  backup.stop();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.strictEqual(timers.length, 1);
});

test('DailyBackup schedules tomorrow even when the timer fires a moment early', async () => {
  const timers: { ms: number; fn: () => void }[] = [];
  // 02:59:59.999 MSK: one millisecond before the planned 03:00 run
  const backup = new DailyBackup({
    db: seededDb(), sender: { async sendDocument() {} }, chatId: 42, hourMsk: 3, tmpDir: tempDir(), log: () => {},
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

test('stop() then start() during a run leaves exactly one schedule', async () => {
  const timers: { ms: number; fn: () => void }[] = [];
  let release: () => void = () => {};
  const backup = new DailyBackup({
    db: seededDb(), chatId: 42, hourMsk: 3, tmpDir: tempDir(), log: () => {},
    sender: { async sendDocument() { await new Promise<void>(r => { release = r; }); } },
    now: () => new Date('2026-12-03T00:00:00Z'),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  });
  backup.start();
  timers[0].fn();             // run in progress
  backup.stop();
  backup.start();             // timers[1]
  release();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.strictEqual(timers.length, 2, 'the old run must not add its own timer');
  backup.stop();
});

test('a scheduled run skipped because /backup is running is not retried an hour later', async () => {
  const timers: { ms: number; fn: () => void }[] = [];
  let release: () => void = () => {};
  const backup = new DailyBackup({
    db: seededDb(), chatId: 42, hourMsk: 3, tmpDir: tempDir(), log: () => {},
    sender: { async sendDocument() { await new Promise<void>(r => { release = r; }); } },
    now: () => new Date('2026-12-03T00:00:00Z'),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  });
  backup.start();
  const manual = backup.runOnce();  // /backup in progress
  timers[0].fn();                   // daily timer fires meanwhile
  await new Promise(r => setImmediate(r));
  release();
  await manual;
  await new Promise(r => setImmediate(r));
  assert.strictEqual(timers[1].ms, 24 * 60 * 60 * 1000, 'next run is tomorrow, not a retry in an hour');
  backup.stop();
});
