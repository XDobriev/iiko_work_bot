import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { config } from '../src/config.js';
import { GeminiInvoiceRecognizer } from '../src/gemini/recognizer.js';
import { VertexOcrTransport } from '../src/gemini/vertex-ocr.js';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccountJson = JSON.stringify({
  type: 'service_account', client_email: 'ocr@fixture.iam.gserviceaccount.com', private_key_id: 'test-key',
  private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
});

function invoiceResponse(quantity: number) {
  return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
    date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: quantity * 120,
    items: [{ name: 'Лук', unit: 'кг', qty: quantity, price: 120, sum: quantity * 120 }]
  }) }] } }] });
}

test('Vertex uses the OAuth exchange and caches its token for the configured multi-region endpoint', async t => {
  const vertex = new VertexOcrTransport({ endpoint: 'projects/fixture/locations/eu/endpoints/123', serviceAccountJson });
  let tokenRequests = 0;
  let vertexRequests = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input === 'https://oauth2.googleapis.com/token') {
      tokenRequests++;
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.body instanceof URLSearchParams);
      assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [header, claims, signature] = (init.body.get('assertion') || '').split('.');
      assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT', kid: 'test-key' });
      const payload = JSON.parse(Buffer.from(claims, 'base64url').toString());
      assert.equal(payload.iss, 'ocr@fixture.iam.gserviceaccount.com');
      assert.equal(payload.aud, input);
      assert.equal(payload.scope, 'https://www.googleapis.com/auth/cloud-platform');
      assert.equal(payload.exp - payload.iat, 3600);
      assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), keys.publicKey, Buffer.from(signature, 'base64url')));
      return Response.json({ access_token: `token-${tokenRequests}`, expires_in: 3600 });
    }
    vertexRequests++;
    assert.equal(input, 'https://aiplatform.eu.rep.googleapis.com/v1/projects/fixture/locations/eu/endpoints/123:generateContent');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer token-${tokenRequests}`);
    assert.equal(init?.redirect, 'error');
    return new Response(null, { status: vertexRequests === 3 ? 401 : 200 });
  });
  const signal = new AbortController().signal;
  await Promise.all([vertex.generateContent({}, signal), vertex.generateContent({}, signal)]);
  assert.equal(tokenRequests, 1);
  assert.equal((await vertex.generateContent({}, signal)).status, 401);
  assert.equal((await vertex.generateContent({}, signal)).status, 200);
  assert.equal(tokenRequests, 2);
});

test('photos use the tuned endpoint and fall back only outside a strict Vertex run', async t => {
  const oldVertex = config.gemini.vertexOcr;
  const oldKey = config.gemini.apiKey;
  const endpoint = 'projects/fixture/locations/global/endpoints/345';
  config.gemini.vertexOcr = { endpoint, serviceAccountJson };
  config.gemini.apiKey = 'test-developer-key';
  t.after(() => { config.gemini.vertexOcr = oldVertex; config.gemini.apiKey = oldKey; });

  let tunedStatus = 200;
  let tunedCalls = 0;
  let baseCalls = 0;
  let modelListCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'test-oauth', expires_in: 3600 });
    if (input === `https://aiplatform.googleapis.com/v1/${endpoint}:generateContent`) {
      tunedCalls++;
      const request = JSON.parse(String(init?.body));
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-oauth');
      assert.equal(request.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
      assert.equal(request.generationConfig.responseSchema, undefined);
      return tunedStatus === 200 ? invoiceResponse(2) : new Response('internal response body', { status: tunedStatus });
    }
    assert.equal(new URL(input).hostname, 'generativelanguage.googleapis.com');
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'test-developer-key');
    if (new URL(input).pathname === '/v1beta/models') {
      modelListCalls++;
      return Response.json({ models: [] });
    }
    baseCalls++;
    return invoiceResponse(3);
  });

  const recognizer = new GeminiInvoiceRecognizer();
  const photo = Buffer.from([0xff, 0xd8, 0xff]);
  const tuned = await recognizer.recognize(photo);
  assert.equal(tuned.items[0].qty, 2);
  assert.match(tuned.model_used || '', /^vertex-tuned-[a-f0-9]{8}$/);
  assert.equal(baseCalls, 0);

  tunedStatus = 503;
  await assert.rejects(recognizer.recognize(photo, { vertexOnly: true }), { message: 'Vertex AI вернул HTTP 503.' });
  assert.equal(baseCalls, 0);
  assert.equal(modelListCalls, 0);
  const fallback = await recognizer.recognize(photo);
  assert.equal(fallback.items[0].qty, 3);
  assert.equal(baseCalls, 1);
  assert.equal(tunedCalls, 3);
  await recognizer.recognizeVoice(Buffer.from('test audio'));
  assert.equal(baseCalls, 2);
  assert.equal(tunedCalls, 3);
});

test('Vertex configuration uses a Google resource and reports malformed credentials without their contents', () => {
  assert.throws(() => new VertexOcrTransport({ endpoint: 'https://example.test/generate', serviceAccountJson }),
    /GEMINI_VERTEX_PHOTO_ENDPOINT/);
  assert.throws(() => new VertexOcrTransport({
    endpoint: 'projects/fixture/locations/us/endpoints/123', serviceAccountJson: '{secret broken JSON'
  }), { message: 'Проверьте JSON сервисного аккаунта в GEMINI_VERTEX_SERVICE_ACCOUNT_JSON.' });
});

test('a blank line read by the tuned model is checked by a base model and never becomes an item', async t => {
  const oldVertex = config.gemini.vertexOcr;
  const oldKey = config.gemini.apiKey;
  const endpoint = 'projects/fixture/locations/global/endpoints/678';
  config.gemini.vertexOcr = { endpoint, serviceAccountJson };
  config.gemini.apiKey = 'test-developer-key';
  t.after(() => { config.gemini.vertexOcr = oldVertex; config.gemini.apiKey = oldKey; });
  let baseCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (input === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'test-oauth', expires_in: 3600 });
    const tuned = input.includes(endpoint);
    if (!tuned) baseCalls++;
    const empty = tuned ? 0 : null;
    const text = JSON.stringify({ date: '08.12.2026', supplier: 'Ферма', warehouse: 'kitchen', total_written: 240, items: [
      { name: 'Сыр', unit: 'кг', qty: 2, price: 120, sum: 240 }, { name: 'Лук', qty: empty, price: empty, sum: empty }] });
    return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
  });
  const result = await new GeminiInvoiceRecognizer().recognize(Buffer.from([0xff, 0xd8, 0xff]));
  assert.equal(baseCalls, 1);
  assert.deepEqual([result.items.map(i => i.name), result.blank_items, result.ocr_uncertain_fields], [['Сыр'], ['Лук'], undefined]);
});
