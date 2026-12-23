import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

let dbInstance: DatabaseSync | null = null;

export function getDatabase(customPath?: string): DatabaseSync {
  if (dbInstance && !customPath) {
    return dbInstance;
  }

  const dbPath = customPath || config.db.path;
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Ensure photos directory exists
  const photosDir = path.resolve(dir, 'photos');
  if (!fs.existsSync(photosDir)) {
    fs.mkdirSync(photosDir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  // Initialize and migrate schema
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id TEXT DEFAULT 'beyni',
      date TEXT,
      supplier TEXT,
      warehouse TEXT DEFAULT 'kitchen',
      total_calculated REAL NOT NULL DEFAULT 0,
      total_written REAL,
      status TEXT NOT NULL DEFAULT 'pending', -- pending, confirmed, rejected, synced, needs_review
      iiko_attempt_token TEXT,
      iiko_kitchen_document TEXT,
      iiko_document_id TEXT,
      telegram_user_id INTEGER,
      telegram_chat_id INTEGER,
      telegram_message_id INTEGER,
      card_message_id INTEGER,
      photo_file_id TEXT,
      local_photo_path TEXT,
      raw_json TEXT,
      recognition_source TEXT,
      model_used TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
  `);

  // Ensure columns exist if table was created in older version
  const invoiceColumns = (db.prepare(`PRAGMA table_info(invoices)`).all() as Array<{ name: string }>).map(c => c.name);
  const requiredColumns: Record<string, string> = {
    iiko_attempt_token: 'TEXT',
    iiko_kitchen_document: 'TEXT',
    restaurant_id: "TEXT DEFAULT 'beyni'",
    warehouse: "TEXT DEFAULT 'kitchen'",
    total_calculated: "REAL NOT NULL DEFAULT 0",
    total_written: "REAL",
    status: "TEXT NOT NULL DEFAULT 'pending'",
    iiko_document_id: "TEXT",
    telegram_user_id: "INTEGER",
    telegram_chat_id: "INTEGER",
    telegram_message_id: "INTEGER",
    card_message_id: "INTEGER",
    photo_file_id: "TEXT",
    local_photo_path: "TEXT",
    raw_json: "TEXT",
    recognition_source: 'TEXT',
    merged_into: 'INTEGER',
    model_used: "TEXT"
  };

  for (const [col, colDef] of Object.entries(requiredColumns)) {
    if (!invoiceColumns.includes(col)) {
      db.exec(`ALTER TABLE invoices ADD COLUMN ${col} ${colDef};`);
    }
  }

  // Earlier versions stored interrupted split sends as completed documents with a text note.
  // Recover the kitchen number but require a new household check before allowing a retry.
  db.exec(`
    UPDATE invoices SET
      status = 'needs_review',
      iiko_attempt_token = lower(hex(randomblob(8))),
      iiko_kitchen_document = substr(iiko_document_id, length('🍽 Кухня: ') + 1,
        instr(iiko_document_id, ' (Хоз склад:') - length('🍽 Кухня: ') - 1),
      iiko_document_id = CASE WHEN instr(iiko_document_id, ', проверьте №') > 0
        THEN substr(iiko_document_id, instr(iiko_document_id, ', проверьте №') + length(', проверьте №')) END
    WHERE status = 'synced' AND iiko_kitchen_document IS NULL AND (
      iiko_document_id LIKE '🍽 Кухня: % (Хоз склад: ошибка)' OR
      iiko_document_id LIKE '🍽 Кухня: % (Хоз склад: результат не подтверждён)%'
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      qty REAL NOT NULL DEFAULT 0,
      price REAL NOT NULL DEFAULT 0,
      sum REAL NOT NULL DEFAULT 0,
      unit TEXT,
      warehouse TEXT,
      iiko_product_name TEXT,
      iiko_product_id TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
  `);

  // Ensure columns exist in invoice_items if table was created in older version
  const itemColumns = (db.prepare(`PRAGMA table_info(invoice_items)`).all() as Array<{ name: string }>).map(c => c.name);
  if (!itemColumns.includes('warehouse')) {
    db.exec(`ALTER TABLE invoice_items ADD COLUMN warehouse TEXT;`);
  }
  if (!itemColumns.includes('iiko_product_name')) {
    db.exec(`ALTER TABLE invoice_items ADD COLUMN iiko_product_name TEXT;`);
  }
  if (!itemColumns.includes('iiko_product_id')) {
    db.exec(`ALTER TABLE invoice_items ADD COLUMN iiko_product_id TEXT;`);
  }

  db.exec(`
    -- Snapshots for invoice rollback / undo functionality
    CREATE TABLE IF NOT EXISTS invoice_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      snapshot_data TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_invoice ON invoice_snapshots(invoice_id);

    -- Mapping between handwritten short names and official iiko products
    CREATE TABLE IF NOT EXISTS product_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      raw_name TEXT NOT NULL UNIQUE,
      normalized_name TEXT NOT NULL,
      iiko_product_name TEXT NOT NULL,
      iiko_product_id TEXT,
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS supplier_item_rules (
      supplier TEXT NOT NULL,
      item TEXT NOT NULL,
      source_unit TEXT NOT NULL,
      product_id TEXT NOT NULL,
      units_per_package REAL,
      target_unit TEXT,
      PRIMARY KEY (supplier, item, source_unit)
    );

    CREATE TABLE IF NOT EXISTS supplier_learning_resets (
      supplier TEXT NOT NULL,
      item TEXT NOT NULL,
      source_unit TEXT NOT NULL,
      product_through INTEGER NOT NULL DEFAULT 0,
      package_through INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (supplier, item, source_unit)
    );

    -- Active editing sessions to survive server/process restarts
    CREATE TABLE IF NOT EXISTS bot_edit_sessions (
      user_id INTEGER PRIMARY KEY,
      invoice_id INTEGER NOT NULL,
      card_message_id INTEGER NOT NULL,
      chat_id INTEGER NOT NULL,
      edit_prompt_message_id INTEGER,
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_items_invoice_id ON invoice_items(invoice_id);
    CREATE INDEX IF NOT EXISTS idx_items_norm_name ON invoice_items(normalized_name);
    CREATE INDEX IF NOT EXISTS idx_invoices_supplier ON invoices(supplier);
    CREATE INDEX IF NOT EXISTS idx_invoices_date ON invoices(date);
    CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
    CREATE INDEX IF NOT EXISTS idx_invoices_merged ON invoices(merged_into) WHERE merged_into IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_invoices_restaurant ON invoices(restaurant_id);
    CREATE INDEX IF NOT EXISTS idx_invoices_telegram_input ON invoices(telegram_chat_id, telegram_message_id);

    CREATE TABLE IF NOT EXISTS telegram_invoice_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      user_id INTEGER,
      type TEXT NOT NULL CHECK (type IN ('photo', 'voice')),
      file_id TEXT NOT NULL,
      caption TEXT,
      failed INTEGER NOT NULL DEFAULT 0 CHECK (failed IN (0, 1)),
      UNIQUE (chat_id, message_id)
    );

    -- iikoWeb ids of the drafts created for an invoice, needed to read and rewrite them later
    CREATE TABLE IF NOT EXISTS iiko_documents (
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      warehouse TEXT NOT NULL,
      document_id TEXT NOT NULL,
      number TEXT NOT NULL,
      settled INTEGER NOT NULL DEFAULT 0, -- posted or deleted in iiko, reminders skip it
      PRIMARY KEY (invoice_id, warehouse)
    );

    -- People the administrator let in from Telegram, in addition to ALLOWED_USER_IDS
    CREATE TABLE IF NOT EXISTS staff_access (
      user_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('requested', 'allowed', 'denied')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    -- Chats that already had their evening reminder for the day (YYYY-MM-DD, Moscow)
    CREATE TABLE IF NOT EXISTS evening_reminders (
      chat_id INTEGER PRIMARY KEY,
      day TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS iiko_send_queue (
      invoice_id INTEGER PRIMARY KEY REFERENCES invoices(id) ON DELETE CASCADE,
      version TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      queued_at INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL
    );

    -- Only the confirmed version may be sent: any edit, rejection or sync cancels the job.
    CREATE TRIGGER IF NOT EXISTS iiko_send_queue_cancel
    AFTER UPDATE OF raw_json, status ON invoices
    WHEN OLD.raw_json IS NOT NEW.raw_json OR NEW.status IN ('synced', 'rejected')
    BEGIN
      DELETE FROM iiko_send_queue WHERE invoice_id = NEW.id;
    END;

    -- Failures for /stats. No foreign key: the history outlives a deleted invoice.
    CREATE TABLE IF NOT EXISTS bot_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      invoice_id INTEGER,
      detail TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_bot_events_created ON bot_events(created_at);
    INSERT INTO bot_events (kind) SELECT 'log_started' WHERE NOT EXISTS (SELECT 1 FROM bot_events WHERE kind = 'log_started');

    -- Persistent snapshot of official iiko reference lists (products, suppliers, storages/meta)
    CREATE TABLE IF NOT EXISTS iiko_reference_cache (
      kind TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const documentColumns = db.prepare('PRAGMA table_info(iiko_documents)').all() as Array<{ name: string }>;
  if (!documentColumns.some(c => c.name === 'settled')) {
    db.exec('ALTER TABLE iiko_documents ADD COLUMN settled INTEGER NOT NULL DEFAULT 0;');
  }

  if (!customPath) {
    dbInstance = db;
  }

  return db;
}
