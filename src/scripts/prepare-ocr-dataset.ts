import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { config } from '../config.js';
import { InvoicesRepository, normalizeName } from '../db/invoices.repo.js';
import { MAX_OCR_DATASET_PHOTO_BYTES, ocrObservationSchema, type OcrLabel, type OcrObservation } from '../gemini/ocr-evaluation.js';
import { GeminiInvoiceRecognizer } from '../gemini/recognizer.js';
import type { InvoiceData } from '../types/index.js';
import { normalizeInvoiceDate } from '../workflow/invoice-date.js';
import { currentPackageConversion } from '../workflow/invoice-rules.js';

interface Example {
  photoPath: string;
  imageId: string;
  invoiceGroup: string;
  mimeType: string;
  extension: string;
  label: OcrLabel;
  baseline?: OcrObservation;
}

interface PrepareOptions {
  dbPath: string;
  photosDir?: string;
  restaurantId?: string;
  outDir?: string;
  gcsPrefix?: string;
}

function checksum(contents: string | Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

function labelFor(data: InvoiceData): OcrLabel | undefined {
  const date = normalizeInvoiceDate(data.date);
  if (data.total_written != null && (!Number.isFinite(data.total_written) || data.total_written < 0)) return undefined;
  if (!date || !data.supplier.trim() || !data.items.length || data.items.some(item =>
    !item.name.trim() || item.qty <= 0 || item.price < 0 || item.sum < 0 ||
    ![item.qty, item.price, item.sum].every(Number.isFinite))) return undefined;

  return {
    date: date.split('-').reverse().join('.'),
    supplier: data.supplier,
    warehouse: data.warehouse,
    total_written: data.total_written,
    items: data.items.map(item => {
      const { name, qty, unit, price, sum, warehouse } = item;
      const pack = currentPackageConversion(item, data.supplier);
      return pack
        ? { name, qty: pack.sourceQty, unit: pack.sourceUnit, price: sum / pack.sourceQty, sum, warehouse }
        : { name, qty, unit, price, sum, warehouse };
    })
  };
}

function invoiceGroup(label: OcrLabel): string {
  const lines = label.items.map(item => JSON.stringify([normalizeName(item.name), item.qty, item.unit, item.price, item.sum])).sort();
  return checksum(JSON.stringify([label.date, normalizeName(label.supplier), lines]));
}

function readBaseline(raw: string | null): OcrObservation | undefined {
  if (!raw) return undefined;
  try {
    const parsed = ocrObservationSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

function imageFormat(bytes: Buffer): { mimeType: string; extension: string } | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return { mimeType: 'image/png', extension: 'png' };
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  return undefined;
}

function archivePhoto(photoPath: string): Buffer | undefined {
  try {
    const stat = fs.lstatSync(photoPath);
    if (!stat.isFile() || !stat.size || stat.size > MAX_OCR_DATASET_PHOTO_BYTES) return undefined;
    const bytes = fs.readFileSync(photoPath);
    return bytes.length <= MAX_OCR_DATASET_PHOTO_BYTES ? bytes : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export function prepareOcrDataset(options: PrepareOptions) {
  if (options.gcsPrefix && (!options.outDir || !/^gs:\/\/[a-z\d][a-z\d._-]*(?:\/[^\s?#]*)?$/.test(options.gcsPrefix))) {
    throw new Error('Для --gcs-prefix укажите gs://bucket/prefix и папку --out.');
  }
  const photosDir = options.photosDir ?? path.join(path.dirname(options.dbPath), 'photos');
  const restaurantId = options.restaurantId ?? 'beyni';
  const db = new DatabaseSync(options.dbPath, { readOnly: true });
  const stats = { approvedInvoices: 0, missingOrInvalidPhotos: 0, invalidLabels: 0, duplicatePhotos: 0, conflictingPhotos: 0 };
  const approved: Array<{ id: number; label: OcrLabel; baseline?: OcrObservation }> = [];
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN');
    const columns = new Set(db.prepare('PRAGMA table_info(invoices)').all().map(column => column.name));
    const photoColumns = ['recognition_source', 'photo_file_id', 'local_photo_path'].filter(column => columns.has(column));
    if (photoColumns.length && columns.has('restaurant_id') && columns.has('iiko_document_id')) {
      const repo = new InvoicesRepository(db);
      // One photo cannot be the source of an invoice assembled from several sheets.
      const singleSheet = columns.has('merged_into')
        ? 'AND id NOT IN (SELECT merged_into FROM invoices WHERE merged_into IS NOT NULL)' : '';
      const recognition = columns.has('recognition_source') ? 'recognition_source' : 'NULL AS recognition_source';
      const invoices = db.prepare(`
        SELECT id, ${recognition} FROM invoices
        WHERE restaurant_id = ? AND status = 'synced' AND iiko_document_id IS NOT NULL
          AND (${photoColumns.map(column => `NULLIF(trim(${column}), '') IS NOT NULL`).join(' OR ')})
          AND trim(iiko_document_id) <> '' AND iiko_document_id NOT LIKE '%MOCK-%'
          AND iiko_document_id NOT LIKE '%(Хоз склад:%' ${singleSheet}
        ORDER BY id DESC
      `).all(restaurantId) as Array<{ id: number; recognition_source: string | null }>;
      stats.approvedInvoices = invoices.length;
      for (const { id, recognition_source } of invoices) {
        const domain = repo.getInvoice(id);
        const label = domain && labelFor(domain.data);
        if (!label) {
          stats.invalidLabels++;
          continue;
        }
        approved.push({ id, label, baseline: readBaseline(recognition_source) });
      }
    }
  } finally {
    db.close();
  }

  const examplesByImage = new Map<string, Example | null>();
  for (const { id, label, baseline } of approved) {
    const photoPath = path.join(photosDir, `${id}.jpg`);
    const bytes = archivePhoto(photoPath);
    const format = bytes && imageFormat(bytes);
    if (!bytes || !format) {
      stats.missingOrInvalidPhotos++;
      continue;
    }
    const imageId = checksum(bytes);
    const previous = examplesByImage.get(imageId);
    if (previous === null) continue;
    if (previous) {
      if (JSON.stringify(previous.label) === JSON.stringify(label)) {
        previous.baseline ??= baseline;
        stats.duplicatePhotos++;
      } else {
        stats.conflictingPhotos++;
        examplesByImage.set(imageId, null);
      }
    } else {
      examplesByImage.set(imageId, { photoPath, imageId, invoiceGroup: invoiceGroup(label), ...format, label, baseline });
    }
  }

  const examples = [...examplesByImage.values()].filter((example): example is Example => example !== null);
  const groups = [...new Set(examples.map(example => example.invoiceGroup))].sort();
  const validationGroups = new Set(groups.length > 1 ? groups.slice(0, Math.max(1, Math.round(groups.length * 0.2))) : []);
  const train = examples.filter(example => !validationGroups.has(example.invoiceGroup));
  const validation = examples.filter(example => validationGroups.has(example.invoiceGroup));
  const summary = { ...stats, invoiceGroups: groups.length, train: train.length, validation: validation.length };
  if (options.outDir && examples.length) writeDataset(options.outDir, train, validation, summary, options.gcsPrefix);
  return summary;
}

function writeDataset(
  outDir: string, train: Example[], validation: Example[], summary: object, gcsPrefix?: string
): void {
  const prefix = gcsPrefix?.replace(/\/+$/, '');
  const prompt = prefix ? GeminiInvoiceRecognizer.buildRecognitionPrompt() : undefined;
  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  fs.mkdirSync(outDir, { mode: 0o700 });
  fs.mkdirSync(path.join(outDir, 'images'), { mode: 0o700 });
  for (const [split, examples] of [['train', train], ['validation', validation]] as const) {
    const localRows = [];
    const vertexRows = [];
    for (const example of examples) {
      const bytes = archivePhoto(example.photoPath);
      if (!bytes || checksum(bytes) !== example.imageId) throw new Error('Фото изменилось во время экспорта. Запустите экспорт в новую папку.');
      const image = `images/${example.imageId}.${example.extension}`;
      fs.writeFileSync(path.join(outDir, image), bytes, { mode: 0o600 });
      localRows.push({ image, invoiceGroup: example.invoiceGroup, expected: example.label, baseline: example.baseline });
      if (prefix && prompt) {
        vertexRows.push({ contents: [
          { role: 'user', parts: [{ text: prompt }, { fileData: { mimeType: example.mimeType, fileUri: `${prefix}/${image}` } }] },
          { role: 'model', parts: [{ text: JSON.stringify(example.label) }] }
        ] });
      }
    }
    const jsonl = (rows: object[]) => rows.map(row => `${JSON.stringify(row)}\n`).join('');
    fs.writeFileSync(path.join(outDir, `${split}.jsonl`), jsonl(localRows), { mode: 0o600 });
    if (prefix) fs.writeFileSync(path.join(outDir, `vertex-${split}.jsonl`), jsonl(vertexRows), { mode: 0o600 });
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      db: { type: 'string' }, photos: { type: 'string' }, restaurant: { type: 'string' },
      out: { type: 'string' }, 'gcs-prefix': { type: 'string' }
    } });
    const summary = prepareOcrDataset({
      dbPath: values.db ?? config.db.path, photosDir: values.photos, restaurantId: values.restaurant,
      outDir: values.out, gcsPrefix: values['gcs-prefix']
    });
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
