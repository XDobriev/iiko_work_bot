import { promisify } from 'node:util';
import { crc32, deflate } from 'node:zlib';
import type { PDFiumDocument, PDFiumLibrary } from '@hyzyla/pdfium';

/** Gemini takes up to 20 MB per request, and base64 makes a file a third bigger. */
export const MAX_PDF_BYTES = 14 * 1024 * 1024;
const MAX_PAGES = 10;
const PAGE_WIDTH = 1240; // A4 at 150 dpi
const MAX_PIXELS = 8_000_000;
const PAGE_GAP = 8;

/** The file itself is the problem. The message is shown to the user. */
export class PdfError extends Error {}

/** Some programs write a few bytes before the header, PDF readers accept that. */
export const isPdf = (file: Buffer): boolean => file.subarray(0, 1024).includes('%PDF-');

let library: Promise<PDFiumLibrary> | undefined;

/** Loaded with the first PDF: most invoices are photos. */
function pdfium(): Promise<PDFiumLibrary> {
  library ??= import('@hyzyla/pdfium').then(({ PDFiumLibrary }) => PDFiumLibrary.init())
    .catch(err => { library = undefined; throw err; });
  return library;
}

/** Draws all pages one under another as a single PNG, so an invoice from a PDF is viewed like a photo. */
export async function renderPdf(file: Buffer): Promise<Buffer> {
  const pdf = await pdfium();
  let document: PDFiumDocument;
  try {
    document = await pdf.loadDocument(file);
  } catch (err) {
    throw new PdfError(/password/i.test(String(err))
      ? 'PDF защищён паролем. Пришлите файл без пароля или фото накладной.'
      : 'Не удалось открыть PDF: файл повреждён. Пришлите его ещё раз или сфотографируйте накладную.');
  }
  try {
    const count = document.getPageCount();
    if (!count) throw new PdfError('В PDF нет страниц. Пришлите другой файл или фото накладной.');
    if (count > MAX_PAGES) {
      throw new PdfError(`В PDF ${count} страниц, а бот читает до ${MAX_PAGES}. Пришлите отдельный файл с одной накладной.`);
    }
    const pages: Array<{ width: number; height: number; data: Uint8Array }> = [];
    for (let i = 0; i < count; i++) {
      const page = document.getPage(i);
      const { originalWidth, originalHeight } = page.getOriginalSize();
      const scale = Math.min(PAGE_WIDTH / originalWidth, Math.sqrt(MAX_PIXELS / count / (originalWidth * originalHeight)));
      pages.push(await page.render({ scale, render: 'bitmap', renderFormFields: true }));
      page.close();
    }
    return await encodePng(pages);
  } finally {
    document.destroy();
  }
}

/** RGBA pages to one PNG. Pages without colour take one byte per pixel instead of three. */
async function encodePng(pages: Array<{ width: number; height: number; data: Uint8Array }>): Promise<Buffer> {
  const width = Math.max(...pages.map(page => page.width));
  const height = pages.reduce((sum, page) => sum + page.height, PAGE_GAP * (pages.length - 1));
  const channels = pages.some(({ data }) => {
    for (let i = 0; i < data.length; i += 4) {
      if (Math.abs(data[i] - data[i + 1]) > 8 || Math.abs(data[i] - data[i + 2]) > 8) return true;
    }
    return false;
  }) ? 3 : 1;
  const stride = width * channels + 1; // each row starts with its filter type, 0
  const raw = Buffer.alloc(stride * height, 0xff);
  for (let y = 0; y < height; y++) raw[y * stride] = 0;
  let top = 0;
  for (const page of pages) {
    const left = Math.floor((width - page.width) / 2);
    for (let y = 0; y < page.height; y++) {
      let to = (top + y) * stride + 1 + left * channels;
      let from = y * page.width * 4;
      for (let x = 0; x < page.width; x++, from += 4) {
        for (let c = 0; c < channels; c++) raw[to++] = page.data[from + c];
      }
    }
    top += page.height;
    if (page !== pages.at(-1)) {
      for (let y = top; y < top + PAGE_GAP; y++) raw.fill(0xcc, y * stride + 1, (y + 1) * stride);
      top += PAGE_GAP;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, channels === 3 ? 2 : 0, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', await promisify(deflate)(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}
