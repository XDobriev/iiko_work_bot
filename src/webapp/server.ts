import http from 'node:http';
import { iikoRelay } from '../iiko/relay.js';
import { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { isCurrentVersion } from '../workflow/invoice-version.js';
import { InvoiceWorkflow } from '../workflow/invoice-workflow.js';
import { partitionItemsByWarehouse } from '../workflow/warehouse-classifier.js';
import { isPdf, renderPdf } from '../workflow/pdf-preview.js';
import { detectImageMimeType } from '../gemini/recognizer.js';

export interface TelegramAuthValidationResult {
  isValid: boolean;
  user?: any;
  authDate?: number;
  error?: string;
  /** Signed long ago: the window has to be opened again. */
  expired?: boolean;
}

/**
 * Validates Telegram WebApp initData HMAC-SHA256 signature against botToken.
 * Reference: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function validateTelegramInitData(
  initData: string,
  botToken: string,
  maxAgeSeconds = 86400
): TelegramAuthValidationResult {
  if (!initData || typeof initData !== 'string') {
    return { isValid: false, error: 'initData is empty' };
  }
  if (!botToken) {
    return { isValid: false, error: 'botToken is required for validation' };
  }

  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) {
      return { isValid: false, error: 'hash parameter missing' };
    }

    // Check auth_date is required per Telegram WebApp specification
    const authDateStr = params.get('auth_date');
    if (!authDateStr) {
      return { isValid: false, error: 'auth_date parameter missing' };
    }
    const authDate = parseInt(authDateStr, 10);
    if (isNaN(authDate)) {
      return { isValid: false, error: 'invalid auth_date parameter' };
    }
    const now = Math.floor(Date.now() / 1000);
    if (maxAgeSeconds > 0 && (now - authDate > maxAgeSeconds || authDate > now + 300)) {
      return { isValid: false, error: 'initData has expired', expired: now > authDate };
    }

    // Sort all keys except hash alphabetically
    const entries: Array<[string, string]> = [];
    params.forEach((value, key) => {
      if (key !== 'hash') {
        entries.push([key, value]);
      }
    });

    entries.sort((a, b) => a[0].localeCompare(b[0]));
    const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

    // Secret key = HMAC_SHA256("WebAppData", botToken)
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    const calculatedBuffer = Buffer.from(calculatedHash, 'hex');
    const hashBuffer = Buffer.from(hash, 'hex');

    if (calculatedBuffer.length !== hashBuffer.length || !crypto.timingSafeEqual(calculatedBuffer, hashBuffer)) {
      return { isValid: false, error: 'Invalid HMAC signature' };
    }

    let user: any;
    const userStr = params.get('user');
    if (userStr) {
      try {
        user = JSON.parse(userStr);
      } catch {}
    }

    return {
      isValid: true,
      user,
      authDate: authDateStr ? parseInt(authDateStr, 10) : undefined
    };
  } catch (err: any) {
    return { isValid: false, error: err.message || 'Validation error' };
  }
}

export function extractTelegramInitData(req: http.IncomingMessage, parsedUrl: URL): string | null {
  // 1. Authorization header: "tma <initData>" or "Bearer <initData>" or "<initData>"
  const authHeader = req.headers['authorization'];
  if (authHeader) {
    const trimmed = authHeader.trim();
    if (trimmed.toLowerCase().startsWith('tma ')) {
      return trimmed.slice(4).trim();
    }
    if (trimmed.toLowerCase().startsWith('bearer ')) {
      return trimmed.slice(7).trim();
    }
    if (trimmed.includes('hash=')) {
      return trimmed;
    }
  }

  // 2. Custom header
  const customHeader = req.headers['x-telegram-init-data'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }

  // 3. Query param
  const queryInitData = parsedUrl.searchParams.get('initData');
  if (queryInitData) {
    return queryInitData.trim();
  }

  return null;
}

export interface WebAppServerInstance {
  server: http.Server;
  port: number;
  stop: () => Promise<void>;
}

function resolveHtmlPath(): string | null {
  // Check next to current file
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const p1 = path.join(currentDir, 'index.html');
    if (fs.existsSync(p1)) return p1;
  } catch {}

  // Check in src/webapp
  const p2 = path.resolve(process.cwd(), 'src', 'webapp', 'index.html');
  if (fs.existsSync(p2)) return p2;

  // Check in dist/webapp
  const p3 = path.resolve(process.cwd(), 'dist', 'webapp', 'index.html');
  if (fs.existsSync(p3)) return p3;

  return null;
}

/** Правила сумм общие для сервера и Mini App: браузер загружает тот же файл. */
function resolveAmountsPath(): string | null {
  const candidates = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'amounts.js'),
    path.resolve(process.cwd(), 'src', 'shared', 'amounts.js'),
    path.resolve(process.cwd(), 'dist', 'shared', 'amounts.js')
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) ?? null;
}

export interface WebAppServerOptions {
  onInvoiceUpdated?: (invoiceId: number, cardText: string, hasPhoto: boolean) => Promise<void> | void;
  onInvoiceRejected?: (invoiceId: number) => Promise<void> | void;
  onInvoiceRestored?: (invoiceId: number) => Promise<void> | void;
  onIikoResult?: (invoiceId: number, result: Awaited<ReturnType<InvoiceWorkflow['confirmAndSync']>>) => Promise<void> | void;
  downloadInvoicePhoto?: (fileId: string) => Promise<Buffer>;
  onIikoUpdated?: (invoiceId: number, result: Awaited<ReturnType<InvoiceWorkflow['updateSentInvoice']>>) => Promise<void> | void;
  /** The draft of an unconfirmed send was searched for, linked or declared missing. */
  onDraftCheck?: (invoiceId: number) => Promise<void> | void;
  botToken?: string;
  requireAuth?: boolean;
  allowedUserIds?: number[];
}

export function createWebAppRequestHandler(
  workflow: InvoiceWorkflow,
  options?: WebAppServerOptions
) {
  const htmlPath = resolveHtmlPath();
  const amountsPath = resolveAmountsPath();

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    // Enable CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Telegram-Init-Data, If-None-Match');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const invoiceConfirmation = req.method === 'POST' && pathname.match(/^\/api\/invoice\/(\d+)\/confirm$/);
    const sentDocuments = (req.method === 'GET' || req.method === 'POST') && pathname.match(/^\/api\/invoice\/(\d+)\/iiko$/);
    const rejectMatch = req.method === 'POST' && pathname.match(/^\/api\/invoice\/(\d+)\/reject$/);
    const restoreMatch = req.method === 'POST' && pathname.match(/^\/api\/invoice\/(\d+)\/restore$/);
    const reprocessMatch = req.method === 'POST' && pathname.match(/^\/api\/invoice\/(\d+)\/reprocess$/);
    const prefillMatch = req.method === 'POST' && pathname.match(/^\/api\/invoice\/(\d+)\/prefill$/);
    const mergeMatch = req.method === 'POST' && pathname.match(/^\/api\/invoice\/(\d+)\/merge$/);
    const draftCheckMatch = req.method === 'POST' && pathname.match(/^\/api\/invoice\/(\d+)\/draft-check$/);
    const deleteMappingRoute = req.method === 'DELETE' && pathname === '/api/mappings';
    const batchSentCheckRoute = req.method === 'POST' && pathname === '/api/invoices/check-sent';
    const requiresStrictAuth = Boolean(
      invoiceConfirmation || sentDocuments || rejectMatch || restoreMatch || reprocessMatch || mergeMatch || draftCheckMatch || deleteMappingRoute || batchSentCheckRoute
    );
    const allowedIds = options?.allowedUserIds ?? config.telegram.allowedUserIds;

    // 1. Health check
    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }));
      return;
    }

    // 2. Serve Mini App HTML
    if (pathname === '/' || pathname === '/webapp' || pathname === '/index.html') {
      if (htmlPath && fs.existsSync(htmlPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        await pipeline(fs.createReadStream(htmlPath), res);
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Шаблон Telegram Mini App не найден на диске.');
      }
      return;
    }

    if (pathname === '/amounts.js') {
      if (!amountsPath) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Правила сумм не найдены на диске.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      await pipeline(fs.createReadStream(amountsPath), res);
      return;
    }

    // 2.1. Authentication middleware for /api/* endpoints
    if (pathname.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      const botToken = options?.botToken || config.telegram.token;
      const requireAuth = options?.requireAuth ?? false;
      const initData = extractTelegramInitData(req, parsedUrl);

      if (requireAuth || initData || requiresStrictAuth) {
        if (!initData) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, message: 'Необходима авторизация Telegram WebApp (отсутствует initData)' }));
          return;
        }

        const authResult = validateTelegramInitData(initData, botToken);
        if (!authResult.isValid) {
          if (authResult.expired) {
            sendJson(res, 401, { success: false, expired: true,
              message: 'Окно открыто больше суток. Закройте его и откройте заново из чата с ботом.' });
            return;
          }
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, message: `Ошибка авторизации Telegram WebApp: ${authResult.error || 'неверная подпись'}` }));
          return;
        }

        const operatorId = authResult.user?.id;
        if (!operatorId || !workflow.hasAccess(operatorId, allowedIds)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, message: 'Доступ ограничен: пользователь не входит в список разрешенных' }));
          return;
        }
      }
    }

    if (invoiceConfirmation) {
      const invoiceId = Number(invoiceConfirmation[1]);
      const domain = workflow.getInvoiceCard(invoiceId)?.domain;
      if (!domain) {
        sendJson(res, 404, { success: false, message: 'Накладная не найдена' });
        return;
      }

      let payload: { version?: unknown; reviewedItems?: unknown; duplicateAccepted?: unknown } | null;
      try {
        payload = JSON.parse(await readRequestBody(req));
      } catch (err) {
        if (!(err instanceof RequestBodyTooLarge) && !(err instanceof SyntaxError)) throw err;
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400,
          { success: false, message: 'Не удалось прочитать подтверждение накладной' });
        return;
      }
      if (typeof payload?.version !== 'string' || !/^[a-f0-9]{16}$/.test(payload.version)) {
        sendJson(res, 400, { success: false, message: 'Откройте актуальную версию накладной' });
        return;
      }
      if (!isCurrentVersion(domain.invoice.raw_json, payload.version)) {
        sendJson(res, 409, { success: false, stale: true, message: 'Накладная изменилась. Сверьте её заново.' });
        return;
      }
      const reviewed = payload.reviewedItems;
      if (!Array.isArray(reviewed) || !reviewed.length || !reviewed.every((item, index) => item === index)) {
        sendJson(res, 400, { success: false, message: 'Сверьте все позиции накладной перед отправкой' });
        return;
      }
      const kitchenSent = Boolean(domain.invoice.iiko_kitchen_document);
      // Replays can carry the original full review after the first draft was written.
      if (kitchenSent && reviewed.length === domain.data.items.length) {
        if (domain.invoice.status === 'synced') {
          sendJson(res, 200, { success: false, alreadySynced: true, documentNumber: domain.invoice.iiko_document_id });
          return;
        }
        if (domain.invoice.status === 'needs_review') {
          sendJson(res, 409, { success: false, requiresReview: true, message: 'Проверьте черновик хозсклада в iikoWeb.' });
          return;
        }
      }
      const expectedCount = kitchenSent
        ? partitionItemsByWarehouse(domain.data.items, domain.data.warehouse).household.length
        : domain.data.items.length;
      if (reviewed.length !== expectedCount) {
        sendJson(res, 400, { success: false, message: 'Сверьте все позиции накладной перед отправкой' });
        return;
      }
      const duplicateOf = payload.duplicateAccepted === true ? undefined : workflow.findSentDuplicate(invoiceId);
      if (duplicateOf) {
        sendJson(res, 409, { success: false, duplicateOf, message: `Похоже на дубль накладной #${duplicateOf}. Подтвердите, что это другая поставка.` });
        return;
      }
      const result = await workflow.confirmAndSync(invoiceId, payload.version);
      try {
        await options?.onIikoResult?.(invoiceId, result);
      } catch (err) {
        console.warn('[WebApp] Не удалось показать результат отправки в Telegram:', err);
      }
      sendJson(res, result.success || result.alreadySynced ? 200 : result.queued ? 202 : 409, result);
      return;
    }

    // Sent invoices: read the documents from iiko (GET) or rewrite the drafts (POST)
    if (sentDocuments) {
      const invoiceId = Number(sentDocuments[1]);
      const domain = workflow.getInvoiceCard(invoiceId)?.domain;
      if (!domain) {
        sendJson(res, 404, { success: false, message: 'Накладная не найдена' });
        return;
      }
      if (req.method === 'GET') {
        const check = await workflow.checkSentInvoice(invoiceId);
        sendJson(res, check.success ? 200 : 409, check);
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(await readRequestBody(req));
      } catch (err) {
        if (!(err instanceof RequestBodyTooLarge) && !(err instanceof SyntaxError)) throw err;
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400,
          { success: false, message: 'Не удалось прочитать данные накладной' });
        return;
      }
      const result = await workflow.updateSentInvoice(invoiceId, payload);
      if (result.success) {
        try {
          await options?.onIikoUpdated?.(invoiceId, result);
        } catch (err) {
          console.warn('[WebApp] Не удалось сообщить об изменении в Telegram:', err);
        }
      }
      sendJson(res, result.success ? 200 : 409, result);
      return;
    }

    // 3. GET /api/invoice/latest and GET /api/invoice/:id — editor view
    const invoiceMatch = pathname.match(/^\/api\/invoice\/(\d+)$/);
    if (req.method === 'GET' && (pathname === '/api/invoice/latest' || invoiceMatch)) {
      const id = invoiceMatch ? Number(invoiceMatch[1]) : 'latest';
      const view = parsedUrl.searchParams.get('includeReferences') === '0'
        ? workflow.editorInvoice(id)
        : await workflow.editorView(id);
      if (!view) {
        const message = invoiceMatch ? 'Накладная не найдена' : 'В базе пока нет накладных';
        sendJson(res, 404, { success: false, message });
        return;
      }
      sendJson(res, 200, { success: true, ...view });
      return;
    }

    const photoMatch = pathname.match(/^\/api\/invoice\/(\d+)\/photo$/);
    if (req.method === 'GET' && photoMatch) {
      const id = Number(photoMatch[1]);
      const photoPath = workflow.getPhotoPath(id);
      let photo: Buffer | undefined = photoPath ? await fs.promises.readFile(photoPath).catch(() => undefined) : undefined;
      if (!photo?.length && options?.downloadInvoicePhoto) {
        const fileId = workflow.getPhotoFileId(id);
        if (fileId) photo = await options.downloadInvoicePhoto(fileId);
      }
      if (!photo?.length) {
        sendJson(res, 404, { success: false, message: 'Фото накладной не найдено' });
        return;
      }
      if (isPdf(photo)) photo = await renderPdf(photo);
      res.writeHead(200, { 'Content-Type': detectImageMimeType(photo), 'X-Content-Type-Options': 'nosniff' });
      res.end(photo);
      return;
    }

    // 4. GET /api/invoices/recent
    if (pathname === '/api/invoices/recent' && req.method === 'GET') {
      const requestedLimit = parseInt(parsedUrl.searchParams.get('limit') || '', 10);
      const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(500, requestedLimit) : 100;
      const body = JSON.stringify({
        success: true,
        invoices: workflow.getRecentInvoicesWithData(limit),
        recognitionQueueCount: workflow.telegramInputs.pending().length
      });
      // An open page asks every few seconds, mostly for the same list.
      const etag = `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    // 5. GET /api/match-item (dynamic matching for query)
    if (pathname === '/api/match-item' && req.method === 'GET') {
      const analysis = await workflow.matchItem(
        parsedUrl.searchParams.get('name') || '',
        parsedUrl.searchParams.get('unit') || undefined,
        parsedUrl.searchParams.get('explicit') || undefined,
        parsedUrl.searchParams.get('explicitId') || undefined
      );
      sendJson(res, 200, { success: true, analysis });
      return;
    }

    // 6. POST /api/invoice/:id — save from editor (data + mappings in one transaction)
    if (invoiceMatch && req.method === 'POST') {
      const invoiceId = parseInt(invoiceMatch[1], 10);
      try {
        const body = JSON.parse(await readRequestBody(req));
        const wasQueued = workflow.sendQueue.has(invoiceId);
        const saved = workflow.saveFromEditor(invoiceId, body);
        if (!saved.success) {
          sendJson(res, saved.notFound ? 404 : saved.stale ? 409 : 400, { success: false, stale: saved.stale, message: saved.message, errors: saved.errors });
          return;
        }

        if (options?.onInvoiceUpdated) {
          try {
            await options.onInvoiceUpdated(invoiceId, saved.cardText || '', !!saved.hasPhoto);
          } catch (updateErr) {
            console.warn('[WebApp] Ошибка при обновлении карточки в Telegram:', updateErr);
          }
        }

        sendJson(res, 200, {
          success: true, message: saved.message, data: saved.data, cardText: saved.cardText, version: saved.version, comparison: saved.comparison,
          ...(wasQueued && !workflow.sendQueue.has(invoiceId) ? { unqueued: true } : {})
        });
      } catch (err) {
        if (err instanceof RequestBodyTooLarge) {
          sendJson(res, 413, { success: false, message: err.message });
          return;
        }
        if (!(err instanceof SyntaxError)) throw err;
        sendJson(res, 400, { success: false, message: 'Не удалось прочитать данные накладной' });
      }
      return;
    }

    // 6.1. POST /api/invoice/:id/prefill — complete the unsaved form after a supplier or product choice
    if (prefillMatch) {
      let payload: unknown;
      try {
        payload = JSON.parse(await readRequestBody(req));
      } catch (err) {
        if (!(err instanceof RequestBodyTooLarge) && !(err instanceof SyntaxError)) throw err;
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400, { success: false, message: 'Не удалось прочитать данные накладной' });
        return;
      }
      const filled = await workflow.prefillEditor(Number(prefillMatch[1]), payload);
      sendJson(res, filled.success ? 200 : filled.notFound ? 404 : 409, filled);
      return;
    }

    // 7. GET /api/products (autocomplete / catalog)
    if (pathname === '/api/products' && req.method === 'GET') {
      const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
      const references = await workflow.editorReferences(100, { forceRefresh });
      if (!references.suppliers.length || !references.catalogProducts.length) {
        console.info(`[Mini App] Справочники iiko — поставщиков: ${references.suppliers.length}, товаров: ${references.catalogProducts.length}`);
      }
      sendJson(res, 200, { success: true, ...references });
      return;
    }

    // 8. POST /api/mapping
    if (pathname === '/api/mapping' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readRequestBody(req));
        if (!body.rawName || !body.iikoProductName) {
          sendJson(res, 400, { success: false, message: 'Обязательны rawName и iikoProductName' });
          return;
        }
        workflow.saveProductMapping(body.rawName, body.iikoProductName, body.iikoProductId);
        sendJson(res, 200, { success: true });
      } catch (err: any) {
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400, { success: false, message: err.message || 'Ошибка сохранения сопоставления' });
      }
      return;
    }

    // 9. GET /api/mappings & DELETE /api/mappings (product mappings + supplier packing rules)
    if (pathname === '/api/mappings' && req.method === 'GET') {
      sendJson(res, 200, { success: true, ...workflow.getAllMappingsAndRules() });
      return;
    }
    if (pathname === '/api/mappings' && req.method === 'DELETE') {
      try {
        const body = JSON.parse(await readRequestBody(req));
        if (body.kind === 'supplier_rule') {
          if (!body.supplier || !body.item) {
            sendJson(res, 400, { success: false, message: 'Укажите поставщика и позицию правила' });
            return;
          }
          const deleted = workflow.deleteSupplierRule(
            { supplier: String(body.supplier), item: String(body.item), sourceUnit: String(body.sourceUnit || '') },
            Boolean(body.packageOnly)
          );
          sendJson(res, deleted ? 200 : 404, { success: deleted, message: deleted ? 'Правило удалено' : 'Правило не найдено' });
          return;
        }
        if (!body.rawName) {
          sendJson(res, 400, { success: false, message: 'Укажите rawName для удаления сопоставления' });
          return;
        }
        const deleted = workflow.deleteProductMapping(String(body.rawName));
        sendJson(res, deleted ? 200 : 404, { success: deleted, message: deleted ? 'Сопоставление удалено' : 'Сопоставление не найдено' });
      } catch (err: any) {
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400, { success: false, message: err.message || 'Ошибка удаления сопоставления' });
      }
      return;
    }

    // 10. POST /api/invoice/:id/reject — reject invoice from Mini App
    if (rejectMatch) {
      const invoiceId = Number(rejectMatch[1]);
      const result = workflow.rejectInvoice(invoiceId);
      if (!result.success) {
        sendJson(res, 409, { success: false, message: result.error || 'Не удалось отклонить накладную' });
        return;
      }
      try {
        await options?.onInvoiceRejected?.(invoiceId);
      } catch (err) {
        console.warn('[WebApp] Не удалось обновить отклонённую карточку в Telegram:', err);
      }
      sendJson(res, 200, { success: true, message: 'Накладная отклонена' });
      return;
    }

    // 10.1. POST /api/invoice/:id/restore — return a rejected invoice to work
    if (restoreMatch) {
      const invoiceId = Number(restoreMatch[1]);
      const result = workflow.restoreInvoice(invoiceId);
      if (!result.success) {
        sendJson(res, 409, { success: false, message: result.error || 'Не удалось вернуть накладную' });
        return;
      }
      try {
        await options?.onInvoiceRestored?.(invoiceId);
      } catch (err) {
        console.warn('[WebApp] Не удалось обновить возвращённую карточку в Telegram:', err);
      }
      sendJson(res, 200, { success: true, message: 'Накладная снова в работе' });
      return;
    }

    // 11. POST /api/invoice/:id/reprocess — re-run OCR (optionally with rotated image from canvas)
    if (reprocessMatch) {
      const invoiceId = Number(reprocessMatch[1]);
      let photoBuffer: Buffer | undefined;
      let expectedVersion: string | undefined;
      try {
        const raw = await readRequestBody(req);
        if (raw.trim()) {
          const body = JSON.parse(raw);
          if (typeof body?.version === 'string' && body.version.trim()) {
            expectedVersion = body.version.trim();
          }
          if (typeof body?.imageBase64 === 'string' && body.imageBase64.trim()) {
            const clean = body.imageBase64.replace(/^data:image\/[a-z+]+;base64,/i, '');
            photoBuffer = Buffer.from(clean, 'base64');
            if (!photoBuffer.length) photoBuffer = undefined;
          }
        }
      } catch (err) {
        if (err instanceof RequestBodyTooLarge) {
          sendJson(res, 413, { success: false, message: err.message });
          return;
        }
        sendJson(res, 400, { success: false, message: 'Не удалось прочитать изображение для распознавания' });
        return;
      }
      try {
        const result = await workflow.reprocessPhotoInvoice(invoiceId, {
          photoBuffer,
          expectedVersion,
          downloadPhoto: options?.downloadInvoicePhoto
        });
        if (!result.success) {
          sendJson(res, 409, { success: false, stale: result.stale, message: result.message });
          return;
        }
        if (options?.onInvoiceUpdated) {
          try {
            await options.onInvoiceUpdated(invoiceId, result.cardText || '', Boolean(result.hasPhoto));
          } catch (err) {
            console.warn('[WebApp] Не удалось обновить карточку после перераспознавания:', err);
          }
        }
        sendJson(res, 200, { success: true, message: result.message, data: result.data, version: result.version });
      } catch (err: any) {
        sendJson(res, 502, { success: false, message: err?.message || 'Не удалось распознать накладную заново' });
      }
      return;
    }

    // 12. POST /api/invoice/:id/merge — combine another pending invoice into this one
    if (mergeMatch) {
      const targetId = Number(mergeMatch[1]);
      let sourceId: number;
      let expectedVersion: string | undefined;
      try {
        const body = JSON.parse(await readRequestBody(req));
        sourceId = Number(body?.sourceInvoiceId);
        if (typeof body?.version === 'string' && body.version.trim()) {
          expectedVersion = body.version.trim();
        }
      } catch (err) {
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400, { success: false, message: 'Не удалось прочитать параметры объединения' });
        return;
      }
      if (!Number.isInteger(sourceId) || sourceId <= 0) {
        sendJson(res, 400, { success: false, message: 'Выберите накладную для объединения' });
        return;
      }
      const result = workflow.mergeInvoices(targetId, sourceId, expectedVersion);
      if (!result.success) {
        sendJson(res, 409, { success: false, stale: result.stale, message: result.message });
        return;
      }
      try {
        await options?.onInvoiceUpdated?.(targetId, result.cardText || '', Boolean(result.hasPhoto));
      } catch (err) {
        console.warn('[WebApp] Не удалось обновить целевую карточку в Telegram после объединения:', err);
      }
      try {
        await options?.onInvoiceRejected?.(sourceId);
      } catch (err) {
        console.warn('[WebApp] Не удалось обновить объединённую карточку в Telegram:', err);
      }
      sendJson(res, 200, { success: true, message: result.message, data: result.data, version: result.version });
      return;
    }

    // 12.1. POST /api/invoice/:id/draft-check — finish a send that iiko never confirmed
    if (draftCheckMatch) {
      const invoiceId = Number(draftCheckMatch[1]);
      let body: { action?: unknown; token?: unknown; number?: unknown } | null;
      try {
        body = JSON.parse(await readRequestBody(req));
      } catch (err) {
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400, { success: false, message: 'Не удалось прочитать запрос' });
        return;
      }
      const { action, token, number } = body ?? {};
      if (typeof token !== 'string' || !['find', 'link', 'absent'].includes(String(action)) || (action === 'link' && typeof number !== 'string')) {
        sendJson(res, 400, { success: false, message: 'Не удалось прочитать запрос' });
        return;
      }
      const invoice = workflow.getInvoiceCard(invoiceId)?.domain.invoice;
      let done = invoice?.status === 'needs_review' && invoice.iiko_attempt_token === token;
      if (!done) {
        sendJson(res, 409, { success: false, stale: true, message: 'Эта проверка устарела, загружено актуальное состояние.' });
        return;
      }
      if (action === 'find') done = Boolean(await workflow.draftSearch.run(invoiceId));
      else if (action === 'link') done = await workflow.linkFoundDraft(invoiceId, token, String(number));
      else done = workflow.allowIikoRetry(invoiceId, token);
      try {
        await options?.onDraftCheck?.(invoiceId);
      } catch (err) {
        console.warn('[WebApp] Не удалось показать проверку черновика в Telegram:', err);
      }
      const outcome = workflow.draftSearch.last(invoiceId, token)?.outcome;
      sendJson(res, done ? 200 : 409, { success: done, ...(outcome ? { outcome } : {}),
        ...(done ? {} : { message: action === 'link' ? 'Черновик в iiko изменился или пропал. Проверьте его ещё раз.' : 'Проверка не завершилась. Попробуйте ещё раз.' }) });
      return;
    }

    // 13. POST /api/invoices/check-sent — batch status check against iiko for sent invoices
    if (batchSentCheckRoute) {
      let ids: number[];
      try {
        const body = JSON.parse(await readRequestBody(req));
        ids = Array.isArray(body?.invoiceIds) ? body.invoiceIds.map(Number) : [];
      } catch (err) {
        sendJson(res, err instanceof RequestBodyTooLarge ? 413 : 400, { success: false, message: 'Не удалось прочитать список накладных' });
        return;
      }
      if (!ids.length) {
        sendJson(res, 200, { success: true, results: {} });
        return;
      }
      const results = await workflow.checkSentInvoicesBatch(ids);
      sendJson(res, 200, { success: true, results });
      return;
    }

    // 404 Fallback
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    try {
      await handleRequest(req, res);
    } catch (err) {
      console.warn('[WebApp] Ошибка обработки запроса:', err);
      if (res.headersSent || res.destroyed) {
        res.destroy();
      } else {
        sendJson(res, 500, { success: false, message: 'Не удалось обработать запрос. Попробуйте ещё раз.' });
      }
    }
  };
}

export function startWebAppServer(
  workflow: InvoiceWorkflow,
  port = 3000,
  options?: WebAppServerOptions
): WebAppServerInstance {
  const server = http.createServer(createWebAppRequestHandler(workflow, options));
  iikoRelay?.attach(server);
  const host = process.env.HOST || '0.0.0.0';
  if (port === 0) {
    server.listen(0, () => {
      // Listening on OS ephemeral port
    });
  } else {
    server.listen(port, host, () => {
      // Listening on 0.0.0.0
    });
  }

  return {
    server,
    get port(): number {
      const addr = server.address() as AddressInfo | null;
      return addr?.port ?? port;
    },
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      })
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

class RequestBodyTooLarge extends Error {}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const limit = 5 * 1024 * 1024;
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      if (size > limit) return;
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new RequestBodyTooLarge('Размер запроса превышает 5 МБ'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (size <= limit) resolve(Buffer.concat(chunks, size).toString('utf8')); });
    req.on('error', reject);
  });
}
