import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ocrDatasetRowSchema, ocrPredictionRowSchema, scoreOcrDataset, type OcrObservation } from '../gemini/ocr-evaluation.js';

export function readJsonLines<T>(file: string, parse: (value: unknown) => T, finishedRowsOnly = false): T[] {
  const contents = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const text = finishedRowsOnly ? contents.slice(0, contents.lastIndexOf('\n') + 1) : contents;
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      return [parse(JSON.parse(line))];
    } catch (err) {
      throw new Error(`Некорректная запись JSONL в ${file}, строка ${index + 1}.`, { cause: err });
    }
  });
}

export function evaluateOcrFiles(validationFile: string, predictionFile?: string) {
  const rows = readJsonLines(validationFile, value => ocrDatasetRowSchema.parse(value));
  const images = new Set(rows.map(row => row.image));
  if (images.size !== rows.length) throw new Error('В проверочной выборке повторяется путь фото.');

  let candidate;
  if (predictionFile) {
    const predictions = new Map<string, OcrObservation>();
    for (const { image, prediction } of readJsonLines(predictionFile, value => ocrPredictionRowSchema.parse(value))) {
      if (!images.has(image)) throw new Error(`Фото ${image} отсутствует в проверочной выборке.`);
      if (predictions.has(image)) throw new Error(`Для фото ${image} записано несколько результатов.`);
      predictions.set(image, prediction);
    }
    candidate = scoreOcrDataset(rows, predictions);
  }

  return { baseline: scoreOcrDataset(rows), ...(candidate ? { candidate } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { validation: { type: 'string' }, predictions: { type: 'string' } } });
    if (!values.validation) throw new Error('Укажите --validation с путём к validation.jsonl.');
    console.log(JSON.stringify(evaluateOcrFiles(values.validation, values.predictions), null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
