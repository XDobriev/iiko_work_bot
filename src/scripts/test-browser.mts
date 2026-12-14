import { chromium } from 'playwright';

let started = false;

/** On Windows, even a failed Chromium start can consume a Windows sign-in attempt. */
export function launchTestBrowser() {
  if (process.platform === 'win32') {
    throw new Error('Автозапуск браузера в Windows запрещён. Используйте Linux CI.');
  }
  if (started) throw new Error('Повторный запуск браузера в одном процессе запрещён.');
  started = true;
  return chromium.launch({ headless: true });
}
