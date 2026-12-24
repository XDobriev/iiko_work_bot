import { GrammyError } from 'grammy';
import { InvoiceWorkflow, ProcessInvoiceResult } from '../workflow/invoice-workflow.js';
import { detectAudioMimeType, type RecognizerProgress } from '../gemini/recognizer.js';
import { escapeHtml } from './formatter.js';

export type InvoiceQueueTaskType = 'photo' | 'voice';
type InvoiceMedia = Buffer | (() => Promise<Buffer>);

/** What happens after a temporary failure: an automatic attempt later, or a button when they have run out. */
export type InvoiceRetryPlan = { inMinutes: number } | { callbackData: string };

export interface InvoiceQueueTask {
  id: string;
  type: InvoiceQueueTaskType;
  chatId: number;
  userId?: number;
  messageId: number;
  photoBuffer?: InvoiceMedia;
  photoFileId?: string;
  caption?: string;
  audioBuffer?: InvoiceMedia;
  audioMimeType?: string;
  statusMessageId?: number;
  statusMessagePromise?: Promise<number | undefined>;
  retry?: InvoiceRetryPlan;
  batchIndex: number;
  enqueuedAt: number;
  resolve: (result: ProcessInvoiceResult) => void;
  reject: (error: any) => void;
}

export class InvoiceProcessingError extends Error {
  constructor(cause: unknown, readonly notified: boolean, readonly retryable: boolean, readonly statusMessageId?: number) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export interface InvoiceQueueTelegramApi {
  sendMessage(chatId: number, text: string, other?: any): Promise<{ message_id: number }>;
  editMessageText(chatId: number, messageId: number, text: string, other?: any): Promise<any>;
  deleteMessage(chatId: number, messageId: number): Promise<any>;
}

export interface InvoiceQueueOptions {
  workflow: InvoiceWorkflow;
  api: InvoiceQueueTelegramApi;
  interTaskDelayMs?: number; // default: 2500ms (RPM protection)
  progressIntervalMs?: number; // default: 4000ms (Telegram UI tick)
  onInvoiceReady?: (task: InvoiceQueueTask, result: ProcessInvoiceResult) => Promise<void>;
}

/**
 * Sequential FIFO Processing Queue for invoices.
 * Ensures Google API requests are executed strictly sequentially (concurrency: 1)
 * with a 2-3s RPM guard pause between tasks, instant user queue confirmation,
 * live progress updates in Telegram, and clean message lifecycle.
 */
export class InvoiceQueue {
  private queue: InvoiceQueueTask[] = [];
  private isProcessing = false;
  private batchCounter = 0;
  private workflow: InvoiceWorkflow;
  private api: InvoiceQueueTelegramApi;
  private interTaskDelayMs: number;
  private progressIntervalMs: number;
  private onInvoiceReady?: (task: InvoiceQueueTask, result: ProcessInvoiceResult) => Promise<void>;

  constructor(options: InvoiceQueueOptions) {
    this.workflow = options.workflow;
    this.api = options.api;
    this.interTaskDelayMs = options.interTaskDelayMs ?? 2500;
    this.progressIntervalMs = options.progressIntervalMs ?? 4000;
    this.onInvoiceReady = options.onInvoiceReady;
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  getBatchCounter(): number {
    return this.batchCounter;
  }

  isBusy(): boolean {
    return this.isProcessing;
  }

  /**
   * Enqueues photo invoice for sequential thoughtful recognition.
   */
  async enqueuePhoto(input: {
    chatId: number;
    userId?: number;
    messageId: number;
    photoBuffer: InvoiceMedia;
    photoFileId?: string;
    caption?: string;
    statusMessageId?: number;
    retry?: InvoiceRetryPlan;
  }): Promise<ProcessInvoiceResult> {
    return this.enqueue({ ...input, type: 'photo' });
  }

  /**
   * Enqueues voice invoice for sequential recognition.
   */
  async enqueueVoice(input: {
    chatId: number;
    userId?: number;
    messageId: number;
    audioBuffer: InvoiceMedia;
    audioMimeType?: string;
    statusMessageId?: number;
    retry?: InvoiceRetryPlan;
  }): Promise<ProcessInvoiceResult> {
    return this.enqueue({ ...input, type: 'voice' });
  }

  private enqueue(input: Omit<InvoiceQueueTask, 'id' | 'batchIndex' | 'enqueuedAt' | 'resolve' | 'reject'>): Promise<ProcessInvoiceResult> {
    const isFirstInIdleQueue = !this.isProcessing && this.queue.length === 0;
    this.batchCounter++;
    const batchIndex = this.batchCounter;

    let resolveTask!: (res: ProcessInvoiceResult) => void;
    let rejectTask!: (err: any) => void;
    const promise = new Promise<ProcessInvoiceResult>((res, rej) => {
      resolveTask = res;
      rejectTask = rej;
    });

    const task: InvoiceQueueTask = {
      ...input,
      id: `${input.type}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      batchIndex,
      enqueuedAt: Date.now(),
      resolve: resolveTask,
      reject: rejectTask
    };

    if (!isFirstInIdleQueue && !task.statusMessageId) {
      const pos = batchIndex;
      const total = this.batchCounter;
      task.statusMessagePromise = this.api.sendMessage(
        task.chatId,
        `📥 Накладная добавлена в очередь (#${pos} из ${total}). Обработка идет по порядку...`,
        { parse_mode: 'HTML' }
      ).then(msg => {
        task.statusMessageId = msg.message_id;
        return msg.message_id;
      }).catch(err => {
        console.warn('[InvoiceQueue] Не удалось отправить сообщение об очереди:', err);
        return undefined;
      });
    }

    this.queue.push(task);
    this.ensureWorkerRunning();

    return promise;
  }

  private ensureWorkerRunning(): void {
    if (this.isProcessing) return;
    this.isProcessing = true;
    this.runWorkerLoop().catch(err => {
      console.error('[InvoiceQueue] Критическая ошибка worker loop:', err);
    });
  }

  private async runWorkerLoop(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift()!;
        try {
          await this.processSingleTask(task);
        } catch (taskErr) {
          task.reject(taskErr);
          console.error(`[InvoiceQueue] Ошибка при обработке накладной #${task.batchIndex}:`, taskErr);
        }

        if (this.queue.length > 0) {
          console.log(`[InvoiceQueue] ⏸ Защитная пауза ${this.interTaskDelayMs}мс перед следующей накладной (RPM Guard)...`);
          await new Promise(r => setTimeout(r, this.interTaskDelayMs));
        }
      }
    } finally {
      this.isProcessing = false;
      if (this.queue.length > 0) {
        this.ensureWorkerRunning();
      } else {
        this.batchCounter = 0;
        console.log('[InvoiceQueue] ✅ Очередь пуста, все накладные обработаны.');
      }
    }
  }

  private async processSingleTask(task: InvoiceQueueTask): Promise<void> {
    const isPhoto = task.type === 'photo';
    const actionText = isPhoto ? 'Разбираю накладную нейросетью' : 'Слушаю голосовую накладную через нейросеть';

    if (task.statusMessagePromise && !task.statusMessageId) {
      task.statusMessageId = await task.statusMessagePromise;
    }

    const initialProcessingText = `⏳ [Накладная ${task.batchIndex} из ${this.batchCounter}] ${actionText}... (0 сек, соединение активно)`;
    if (task.statusMessageId) {
      await this.safeEditMessage(task.chatId, task.statusMessageId, initialProcessingText);
    } else {
      try {
        const msg = await this.api.sendMessage(task.chatId, initialProcessingText, { parse_mode: 'HTML' });
        task.statusMessageId = msg.message_id;
      } catch (err) {
        console.warn('[InvoiceQueue] Не удалось отправить стартовое сообщение задачи:', err);
      }
    }

    const startTime = Date.now();
    let lastHeartbeatTime = Date.now();
    let isTaskDone = false;

    const progressTimer = setInterval(async () => {
      if (isTaskDone || !task.statusMessageId) return;
      const elapsedSec = Math.round((Date.now() - startTime) / 1000);
      const isConnActive = (Date.now() - lastHeartbeatTime) < 25000;
      const connState = isConnActive ? 'соединение активно' : 'ожидание ответа...';
      const progressText = `⏳ [Накладная ${task.batchIndex} из ${this.batchCounter}] ${actionText}... (${elapsedSec} сек, ${connState})`;
      await this.safeEditMessage(task.chatId, task.statusMessageId, progressText);
    }, this.progressIntervalMs);

    // Phase 1: AI Recognition & Database persistence
    let result: ProcessInvoiceResult;
    let mediaLoaded = false;
    try {
      const media = isPhoto ? task.photoBuffer! : task.audioBuffer!;
      const buffer = typeof media === 'function' ? await media() : media;
      mediaLoaded = true;
      if (isPhoto) {
        result = await this.workflow.processPhotoInvoice({
          photoBuffer: buffer,
          photoFileId: task.photoFileId,
          caption: task.caption,
          userId: task.userId,
          chatId: task.chatId,
          messageId: task.messageId,
          onProgress: (_p: RecognizerProgress) => {
            lastHeartbeatTime = Date.now();
          }
        });
      } else {
        result = await this.workflow.processVoiceInvoice({
          audioBuffer: buffer,
          mimeType: task.audioMimeType ?? detectAudioMimeType(buffer),
          userId: task.userId,
          chatId: task.chatId,
          messageId: task.messageId,
          onProgress: (_p: RecognizerProgress) => {
            lastHeartbeatTime = Date.now();
          }
        });
      }
    } catch (recogErr) {
      isTaskDone = true;
      clearInterval(progressTimer);
      console.error(`[InvoiceQueue] ❌ Ошибка распознавания накладной #${task.batchIndex}:`, recogErr);

      const message = recogErr instanceof Error ? recogErr.message : String(recogErr);
      const error = recogErr as { code?: string; status?: number; isStalled?: boolean; isTotalTimeout?: boolean } | undefined;
      const status = error?.status;
      const permanentTelegramError = recogErr instanceof GrammyError && [400, 403, 404].includes(recogErr.error_code);
      const connectionFailed = recogErr instanceof TypeError && recogErr.cause !== undefined;
      const retryable = (!mediaLoaded && !permanentTelegramError) || error?.code === 'ERR_SQLITE_ERROR'
        || status === 429 || (typeof status === 'number' && status >= 500)
        || error?.isStalled === true || error?.isTotalTimeout === true || connectionFailed;
      const retry = retryable ? task.retry : undefined;
      const nextStep = !retry ? '' : 'inMinutes' in retry
        ? ` Бот повторит через ${retry.inMinutes} мин.`
        : ' Автоматические попытки закончились. Нажмите «Повторить» позже.';
      const errorMsg = retryable
        ? `⚠️ Временная ошибка обработки. Накладная осталась в очереди.${nextStep}`
        : `❌ <b>Ошибка распознавания:</b> ${escapeHtml(message)}`;
      const markup = retry && 'callbackData' in retry
        ? { reply_markup: { inline_keyboard: [[{ text: 'Повторить', callback_data: retry.callbackData }]] } } : {};
      let notified = Boolean(task.statusMessageId && await this.safeEditMessage(task.chatId, task.statusMessageId, errorMsg, markup));
      if (!notified) {
        const sent = await this.api.sendMessage(task.chatId, errorMsg, { parse_mode: 'HTML', ...markup }).catch(() => undefined);
        notified = Boolean(sent);
        task.statusMessageId = sent?.message_id;
      }

      task.reject(new InvoiceProcessingError(recogErr, notified, retryable, task.statusMessageId));
      return;
    }

    isTaskDone = true;
    clearInterval(progressTimer);

    if (task.statusMessageId) {
      await this.safeDeleteMessage(task.chatId, task.statusMessageId);
      task.statusMessageId = undefined;
    }

    // Phase 2: Presentation & Telegram delivery (invoice is already saved)
    try {
      if (this.onInvoiceReady) {
        await this.onInvoiceReady(task, result);
      }
      task.resolve(result);
    } catch (deliveryErr: any) {
      console.error(`[InvoiceQueue] ⚠️ Ошибка отправки карточки накладной #${result.invoiceId} в Telegram:`, deliveryErr);

      const warningMsg =
        `⚠️ <b>Накладная #${result.invoiceId} сохранена.</b> Не удалось отправить её карточку.`;

      try {
        await this.api.sendMessage(task.chatId, warningMsg, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: 'Открыть карточку', callback_data: `work_invoice:${result.invoiceId}` }]] }
        });
      } catch {}

      task.reject(deliveryErr);
    }
  }

  private async safeEditMessage(chatId: number, messageId: number, text: string, other: object = {}): Promise<boolean> {
    try {
      await this.api.editMessageText(chatId, messageId, text, { parse_mode: 'HTML', ...other });
      return true;
    } catch (err: any) {
      if (err?.message?.includes('message is not modified')) return true;
      console.warn(`[InvoiceQueue] safeEditMessage (${messageId}):`, err?.message || err);
      return false;
    }
  }

  private async safeDeleteMessage(chatId: number, messageId: number): Promise<void> {
    try {
      await this.api.deleteMessage(chatId, messageId);
    } catch (err: any) {
      console.warn(`[InvoiceQueue] safeDeleteMessage (${messageId}):`, err?.message || err);
    }
  }
}
