import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { config } from '../config.js';
import { MAX_OCR_DATASET_PHOTO_BYTES, ocrDatasetRowSchema, ocrPredictionRowSchema } from '../gemini/ocr-evaluation.js';
import { GEMINI_PHOTO_RESPONSE_SCHEMA, GeminiInvoiceRecognizer, type InvoiceRecognizer } from '../gemini/recognizer.js';
import { readJsonLines } from './evaluate-ocr.js';

interface ModelPlan {
  photoModels: string[];
  complexModels: string[];
  vertexEndpoint?: string;
}

interface PredictOptions {
  validationFile: string;
  outFile: string;
  resumeFile?: string;
  models: ModelPlan;
  recognizer: Pick<InvoiceRecognizer, 'recognize'>;
}

const runRowSchema = ocrPredictionRowSchema.extend({ run: z.string(), modelUsed: z.string().optional() });
const imagePath = /^images\/([a-f0-9]{64})\.(jpg|png|webp)$/;

function checksum(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function readDatasetPhoto(imagesDir: string, image: string): Buffer {
  const named = imagePath.exec(image);
  if (!named) throw new Error(`Некорректный путь фото в выборке: ${image}.`);
  const file = path.join(imagesDir, `${named[1]}.${named[2]}`);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !stat.size || stat.size > MAX_OCR_DATASET_PHOTO_BYTES) {
    throw new Error(`Фото ${image} должно быть обычным непустым файлом размером до 20 МБ.`);
  }
  const bytes = fs.readFileSync(file);
  if (bytes.length > MAX_OCR_DATASET_PHOTO_BYTES || checksum(bytes) !== named[1]) {
    throw new Error(`Фото ${image} изменилось после подготовки выборки.`);
  }
  return bytes;
}

export async function predictOcrFiles({ validationFile, outFile, resumeFile, models, recognizer }: PredictOptions) {
  const rows = readJsonLines(validationFile, value => ocrDatasetRowSchema.parse(value));
  const images = new Set(rows.map(row => row.image));
  if (images.size !== rows.length) throw new Error('В проверочной выборке повторяется путь фото.');
  if (!images.size) return { photos: 0, reused: 0, recognized: 0 };

  const imagesDir = path.resolve(path.dirname(validationFile), 'images');
  if (!fs.lstatSync(imagesDir).isDirectory()) throw new Error('Папка images должна находиться внутри выгрузки.');
  if ([...images].some(image => !imagePath.test(image))) throw new Error('Подготовьте проверочные фото командой prepare:ocr.');
  const run = checksum(JSON.stringify({
    images: [...images].sort(), models,
    prompt: GeminiInvoiceRecognizer.buildRecognitionPrompt(), schema: GEMINI_PHOTO_RESPONSE_SCHEMA
  }));

  const completed = new Map<string, z.infer<typeof runRowSchema>>();
  if (resumeFile) {
    for (const row of readJsonLines(resumeFile, value => runRowSchema.parse(value), true)) {
      if (row.run !== run || !images.has(row.image) || completed.has(row.image)) {
        throw new Error('Предыдущие результаты относятся к другой выборке или настройке модели.');
      }
      completed.set(row.image, row);
    }
  }

  const output = fs.openSync(outFile, 'wx', 0o600);
  let recognized = 0;
  try {
    // Keep every completed result usable even if a later request fails or the run is interrupted.
    for (const row of completed.values()) fs.writeFileSync(output, `${JSON.stringify(row)}\n`);
    fs.fsyncSync(output);
    for (const image of images) {
      if (completed.has(image)) continue;
      const photo = readDatasetPhoto(imagesDir, image);
      const invoice = await recognizer.recognize(photo);
      const row = runRowSchema.parse({ image, run, modelUsed: invoice.model_used, prediction: invoice });
      fs.writeFileSync(output, `${JSON.stringify(row)}\n`);
      fs.fsyncSync(output);
      recognized++;
    }
  } finally {
    fs.closeSync(output);
  }
  return { photos: images.size, reused: completed.size, recognized };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      validation: { type: 'string' }, out: { type: 'string' }, resume: { type: 'string' }, model: { type: 'string' },
      vertex: { type: 'boolean' }
    } });
    if (!values.validation || !values.out) throw new Error('Укажите --validation и новый файл --out.');
    const vertex = values.vertex ? config.gemini.vertexOcr : undefined;
    if (values.vertex && values.model !== undefined) throw new Error('Выберите один режим, --vertex или --model.');
    if (values.vertex && (!vertex?.endpoint || !vertex.serviceAccountJson)) {
      throw new Error('Для --vertex задайте GEMINI_VERTEX_PHOTO_ENDPOINT и GEMINI_VERTEX_SERVICE_ACCOUNT_JSON.');
    }
    if (!vertex && !config.gemini.apiKey) throw new Error('Для распознавания нужен GEMINI_API_KEY.');
    const selected = values.model?.trim().replace(/^models\//, '');
    if (values.model !== undefined && (!selected || !/^[a-zA-Z0-9_.-]+$/.test(selected))) {
      throw new Error('В --model укажите идентификатор одной модели Gemini.');
    }
    const models: ModelPlan = vertex
      ? { photoModels: [], complexModels: [], vertexEndpoint: vertex.endpoint }
      : selected ? { photoModels: [selected], complexModels: [selected] }
        : { photoModels: config.gemini.photoModels, complexModels: config.gemini.complexModels };
    const recognizer = new GeminiInvoiceRecognizer(config.gemini.apiKey, vertex ? undefined : models);
    const result = await predictOcrFiles({
      validationFile: values.validation, outFile: values.out, resumeFile: values.resume,
      models, recognizer: { recognize: photo => recognizer.recognize(photo, { vertexOnly: Boolean(vertex) }) }
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
