import { config, backupAdminId } from './config.js';
import { getDatabase } from './db/database.js';
import { createBot, createTelegramBackup, updateTelegramInvoiceCard } from './bot/bot.js';
import { downloadTelegramFile, showMiniAppIikoResult, showMiniAppInvoiceRejected, showSendQueueEvent, showSentUpdate } from './bot/invoice-card.js';
import { showDraftCheck, showDraftSearch } from './bot/card-delivery.js';
import { EveningReminder } from './bot/evening-reminder.js';
import { IikoConnectionAlert } from './bot/connection-alert.js';
import { InvoiceWorkflow } from './workflow/invoice-workflow.js';
import { startWebAppServer, WebAppServerInstance } from './webapp/server.js';
import { GeminiAutopilot } from './gemini/model-selection.js';

async function main() {
  console.log('==============================================');
  console.log('🤖 Запуск iiko Work Bot (TypeScript v2.0)');
  console.log('==============================================');

  // 1. Initialize SQLite Database
  console.log(`📦 Инициализация базы данных: ${config.db.path}`);
  getDatabase();
  console.log('✅ База данных SQLite готова.');

  // 2. Validate Gemini Config & Initialize Autopilot
  if (config.gemini.vertexOcr) console.log('📸 Для фото настроен endpoint Vertex AI.');
  if (!config.gemini.apiKey) {
    console.warn('⚠️ Внимание: GEMINI_API_KEY не задан в .env! Автопилот работает в fallback-режиме.');
  } else {
    console.log('🔑 Gemini API ключ загружен.');
    console.log('🚀 Фоновый запуск автопилота Gemini...');
    void GeminiAutopilot.getInstance().refresh().then(plan => {
      if (plan.fromFallback) {
        console.log('⚠️ [Автопилот] Активирован резервный режим (.env).');
      } else {
        console.log(`✨ [Автопилот] Готов к работе! Моделей активно: ${plan.models.length}`);
        console.log(`   📸 Фото: ${plan.photoModels.join(' -> ')}`);
        console.log(`   🎙 Голос: ${plan.voiceModels.join(' -> ')}`);
        console.log(`   ⚡️ Эскалация: ${plan.complexModels.join(' -> ')}`);
      }
    }).catch((err: Error) => {
      console.warn('⚠️ [Автопилот] Ошибка при первичном бенчмарке, включен fallback:', err.message || err);
    });
  }

  // 3. iiko status
  if (config.iiko.password) {
    console.log(`🔗 iiko: боевой режим (${config.iiko.url}, логин: ${config.iiko.login})`);
  } else {
    console.log('ℹ️ iiko: безопасный демо-режим (пароль не указан в .env, накладные эмулируются локально)');
  }

  // 4. Initialize Workflow
  const workflow = new InvoiceWorkflow();

  // 5. Start Telegram Bot
  if (!config.telegram.token) {
    console.error('❌ ОШИБКА: TELEGRAM_TOKEN не найден в .env!');
    console.log('👉 Пожалуйста, укажите токен в файле .env и перезапустите бота.');
    process.exit(1);
  }

  const bot = createBot(workflow);
  let referenceTimer: ReturnType<typeof setTimeout> | null = null;
  let referenceWarmupStopped = false;
  if (config.iiko.url && config.iiko.login && config.iiko.password) {
    const backoffDelaysMs = [30_000, 120_000, 300_000, 600_000];
    const periodicRefreshMs = 6 * 60 * 60 * 1000;
    let retryAttempt = 0;

    const scheduleReferenceWarmup = (delayMs: number) => {
      if (referenceWarmupStopped) return;
      if (referenceTimer) clearTimeout(referenceTimer);
      referenceTimer = setTimeout(() => {
        referenceTimer = null;
        void runReferenceWarmup();
      }, delayMs);
      referenceTimer.unref();
    };

    const runReferenceWarmup = async () => {
      if (referenceWarmupStopped) return;
      try {
        let snapshot = await workflow.editorReferences(80, {
          forceRefresh: false,
          waitForRefresh: true
        });
        // A pre-container or pre-services SQLite snapshot can still be fresh for several hours after an upgrade.
        if (!referenceWarmupStopped && snapshot.referencesUpdatedAt && snapshot.catalogProducts.length
          && (snapshot.catalogProducts.every(p => p.containers === undefined) || !workflow.hasCatalogTypesV2())) {
          snapshot = await workflow.editorReferences(80, { forceRefresh: true, waitForRefresh: true });
        }
        if (!referenceWarmupStopped && snapshot.catalogProducts.length > 0 && !snapshot.refreshFailed) {
          workflow.markCatalogTypesV2();
        }
        const { suppliers, catalogProducts, referencesUpdatedAt, refreshFailed } = snapshot;
        if (referenceWarmupStopped) return;
        console.log(`[iiko] Справочники — поставщиков: ${suppliers.length}, товаров: ${catalogProducts.length}`);
        if (suppliers.length === 0 || catalogProducts.length === 0 || refreshFailed) {
          const delay = backoffDelaysMs[Math.min(retryAttempt++, backoffDelaysMs.length - 1)];
          scheduleReferenceWarmup(delay);
        } else {
          retryAttempt = 0;
          const updatedMs = referencesUpdatedAt ? Date.parse(referencesUpdatedAt) : NaN;
          const remainingMs = Number.isFinite(updatedMs)
            ? Math.max(5_000, updatedMs + periodicRefreshMs - Date.now() + 5_000)
            : periodicRefreshMs;
          scheduleReferenceWarmup(remainingMs);
        }
      } catch {
        if (referenceWarmupStopped) return;
        console.warn('[iiko] Не удалось загрузить справочники');
        const delay = backoffDelaysMs[Math.min(retryAttempt++, backoffDelaysMs.length - 1)];
        scheduleReferenceWarmup(delay);
      }
    };

    void runReferenceWarmup();
  }

  if (!config.telegram.allowedUserIds.length) {
    console.warn('⛔ ALLOWED_USER_IDS пуст: бот отвечает только на /id, API Mini App закрыт.');
  }
  if (config.webapp.enabled && !config.webapp.requireAuth) {
    console.warn('⚠️ WEBAPP_REQUIRE_AUTH=false: часть API Mini App открыта без авторизации Telegram. Только для локальной отладки.');
  }

  // 6. Start Telegram Mini App Server (if enabled)
  let webappInstance: WebAppServerInstance | null = null;
  if (config.webapp.enabled) {
    try {
      webappInstance = startWebAppServer(workflow, config.webapp.port, {
        requireAuth: config.webapp.requireAuth,
        botToken: config.telegram.token,
        allowedUserIds: config.telegram.allowedUserIds,
        downloadInvoicePhoto: fileId => downloadTelegramFile(bot.api, fileId, 'фото'),
        onIikoResult: (invoiceId, result) => showMiniAppIikoResult(bot, workflow, invoiceId, result),
        onIikoUpdated: (invoiceId, result) => showSentUpdate(bot, workflow, invoiceId, result),
        onInvoiceUpdated: async (invoiceId) => {
          await updateTelegramInvoiceCard(bot, workflow, invoiceId);
        },
        onInvoiceRejected: async (invoiceId) => {
          await showMiniAppInvoiceRejected(bot, workflow, invoiceId);
        },
        onDraftCheck: invoiceId => showDraftCheck(bot, workflow, invoiceId),
        onInvoiceRestored: async (invoiceId) => {
          await updateTelegramInvoiceCard(bot, workflow, invoiceId);
        }
      });
      webappInstance.server.once('listening', () => {
        console.log(`🌐 Telegram Mini App сервер запущен: http://localhost:${config.webapp.port}/webapp`);
      });
      webappInstance.server.once('error', err => {
        config.webapp.enabled = false;
        console.warn('⚠️ Mini App недоступен. Telegram продолжает работать:', err.message);
      });
    } catch (err) {
      config.webapp.enabled = false;
      console.warn('⚠️ Не удалось запустить сервер WebApp:', err);
    }
  }

  // 7. Silent daily database copy on the server, the admin hears only about failures
  const adminId = backupAdminId();
  const dailyBackup = config.backup.enabled && adminId !== null ? createTelegramBackup(bot.api, adminId) : null;
  if (dailyBackup) {
    dailyBackup.start();
    console.log(`🗄 Резервная копия базы: ежедневно в ${config.backup.hourMsk}:00 МСК на сервере, о сбое бот напишет пользователю ${adminId}`);
  } else {
    console.log('ℹ️ Резервная копия базы выключена (BACKUP_ENABLED=false или пуст ALLOWED_USER_IDS)');
  }

  // 8. Evening reminder about unsent invoices and unposted drafts
  const eveningReminder = config.reminders.enabled ? new EveningReminder({
    workflow,
    hourMsk: config.reminders.hourMsk,
    allowedUserIds: config.telegram.allowedUserIds,
    send: ({ chatId, text, keyboard }) => bot.api.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard })
  }) : null;
  if (eveningReminder) {
    eveningReminder.start();
    console.log(`🔔 Напоминание о накладных: ежедневно в ${config.reminders.hourMsk}:00 МСК`);
  } else {
    console.log('ℹ️ Напоминание о накладных выключено (REMINDERS_ENABLED=false)');
  }

  // 9. Tell the admin when iiko cannot be reached
  const connectionAlert = config.iiko.password && adminId !== null ? new IikoConnectionAlert({
    check: () => workflow.checkIikoConnection(),
    send: text => bot.api.sendMessage(adminId, text)
  }) : null;
  connectionAlert?.start();

  console.log('🚀 Запуск Telegram Polling...');
  const polling = bot.start({
    onStart: async (botInfo) => {
      console.log(`✨ Бот @${botInfo.username} успешно запущен и готов к приему накладных!`);
      console.log('📸 Отправьте фото накладной в Telegram для проверки.');
      void bot.resumePendingInvoices().catch(err => {
        console.error('⚠️ Не удалось восстановить очередь накладных из SQLite:', err);
      });
      workflow.sendQueue.start(event => showSendQueueEvent(bot, workflow, event));
      workflow.draftSearch.start(event => showDraftSearch(bot, workflow, event));
      try {
        const commands = [
          { command: 'work', description: 'Накладные в работе' },
          { command: 'sent', description: 'Отправленные в iiko' },
          { command: 'new', description: 'Начать новую накладную' },
          { command: 'webapp', description: '📱 Сенсорный редактор (Mini App)' },
          { command: 'today', description: '📊 Сводка за день' },
          { command: 'stats', description: '📈 Качество распознавания и сбои' },
          { command: 'refresh', description: '🔄 Обновить справочники iiko' },
          { command: 'history', description: '📋 Последние накладные' },
          { command: 'invoice', description: '🔎 Открыть накладную по номеру' },
          { command: 'export', description: '📥 Выгрузка накладных в CSV' },
          { command: 'help', description: 'ℹ️ Справка и форматы' }
        ];
        await bot.api.setMyCommands(commands);
        if (adminId !== null) {
          await bot.api.setMyCommands([...commands, { command: 'access', description: '👥 Доступ сотрудников' }],
            { scope: { type: 'chat', chat_id: adminId } });
        }
        console.log('📋 Зарегистрированы команды бота в Telegram');
      } catch (err) {
        console.warn('⚠️ Не удалось установить команды:', err);
      }

      if (config.webapp.enabled && config.webapp.url.startsWith('https://')) {
        try {
          await bot.api.setChatMenuButton({
            menu_button: {
              type: 'web_app',
              text: '📱 Накладные',
              web_app: { url: config.webapp.url }
            }
          });
          console.log('📱 Установлена кнопка меню Mini App в Telegram');
        } catch (err) {
          console.warn('⚠️ Не удалось установить MenuButton:', err);
        }
      }
    }
  });

  const stop = async () => {
    console.log('🛑 Остановка бота...');
    referenceWarmupStopped = true;
    if (referenceTimer) {
      clearTimeout(referenceTimer);
      referenceTimer = null;
    }
    bot.stop();
    dailyBackup?.stop();
    eveningReminder?.stop();
    connectionAlert?.stop();
    workflow.sendQueue.stop();
    workflow.draftSearch.stop();
    if (webappInstance) {
      await webappInstance.stop().catch(() => {});
    }
    process.exit(0);
  };

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await polling;
}

main().catch((err) => {
  console.error('Критическая ошибка запуска:', err);
  process.exit(1);
});
