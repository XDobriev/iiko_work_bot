const path = require('node:path');
const testFile = path.basename(process.argv[1] || 'runner', '.ts');

Object.assign(process.env, {
  TELEGRAM_TOKEN: '123456:test-token',
  ALLOWED_USER_IDS: '123',
  GEMINI_API_KEY: '',
  GEMINI_VERTEX_PHOTO_ENDPOINT: '',
  GEMINI_VERTEX_SERVICE_ACCOUNT_JSON: '',
  IIKO_URL: 'http://127.0.0.1:1',
  IIKO_LOGIN: '',
  IIKO_PASSWORD: '',
  IIKO_HTTPS_PROXY: '',
  IIKO_PROXY_CA_BASE64: '',
  IIKO_PACKAGE_RULES: '',
  DATABASE_PATH: path.resolve('data/test-default', testFile, 'invoices.db'),
  WEBAPP_ENABLED: 'true',
  WEBAPP_URL: 'http://127.0.0.1'
});

globalThis.fetch = async input => {
  const url = new URL(input instanceof Request ? input.url : input);
  throw new Error(`Network access is disabled in tests: ${url.hostname}`);
};
