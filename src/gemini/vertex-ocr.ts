import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const accountSchema = z.object({
  type: z.literal('service_account'),
  client_email: z.string().email(),
  private_key: z.string().min(1),
  private_key_id: z.string().min(1).optional()
});

const tokenSchema = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]+$/),
  expires_in: z.number().finite().positive()
});

function inferenceUrl(endpoint: string): string {
  const parsed = /^projects\/[a-z\d][a-z\d_-]*\/locations\/([a-z\d]+(?:-[a-z\d]+)*)\/endpoints\/[a-z\d][a-z\d_-]*$/i.exec(endpoint);
  if (!parsed) throw new Error('Укажите ресурс Vertex AI в GEMINI_VERTEX_PHOTO_ENDPOINT.');
  const region = parsed[1].toLowerCase();
  const host = region === 'global'
    ? 'aiplatform.googleapis.com'
    : region === 'us' || region === 'eu' ? `aiplatform.${region}.rep.googleapis.com` : `${region}-aiplatform.googleapis.com`;
  return `https://${host}/v1/${endpoint}:generateContent`;
}

export class VertexOcrTransport {
  readonly modelLabel: string;
  private readonly url: string;
  private readonly accountEmail: string;
  private readonly keyId?: string;
  private readonly key: KeyObject;
  private token?: { value: string; expiresAt: number };
  private pendingToken?: Promise<string>;

  constructor({ endpoint, serviceAccountJson }: { endpoint: string; serviceAccountJson: string }) {
    this.url = inferenceUrl(endpoint);
    this.modelLabel = `vertex-tuned-${createHash('sha256').update(endpoint).digest('hex').slice(0, 8)}`;
    try {
      const account = accountSchema.parse(JSON.parse(serviceAccountJson));
      this.accountEmail = account.client_email;
      this.keyId = account.private_key_id;
      this.key = createPrivateKey(account.private_key);
      if (this.key.asymmetricKeyType !== 'rsa') throw new Error();
    } catch {
      throw new Error('Проверьте JSON сервисного аккаунта в GEMINI_VERTEX_SERVICE_ACCOUNT_JSON.');
    }
  }

  async generateContent(body: unknown, signal: AbortSignal): Promise<Response> {
    signal.throwIfAborted();
    const token = await this.getToken();
    signal.throwIfAborted();
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal
    });
    if (response.status === 401 && this.token?.value === token) this.token = undefined;
    return response;
  }

  private getToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return Promise.resolve(this.token.value);
    this.pendingToken ??= this.fetchToken().finally(() => { this.pendingToken = undefined; });
    return this.pendingToken;
  }

  private async fetchToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: this.keyId })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
      iss: this.accountEmail,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: tokenUrl,
      iat: now,
      exp: now + 3600
    })).toString('base64url');
    const signed = `${header}.${claims}`;
    const assertion = `${signed}.${sign('RSA-SHA256', Buffer.from(signed), this.key).toString('base64url')}`;
    try {
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error();
      }
      const token = tokenSchema.parse(await response.json());
      this.token = { value: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
      return this.token.value;
    } catch {
      throw new Error('Не удалось получить токен Google Cloud для дообученной модели.');
    }
  }
}
