import dotenv from 'dotenv';
import path from 'node:path';
import { z } from 'zod';

dotenv.config();

const PackageRuleSchema = z.object({
  supplier: z.string().trim().min(1),
  item: z.string().trim().min(1),
  product: z.string().trim().min(1),
  sourceUnit: z.string().trim().min(1),
  unitsPerPackage: z.number().finite().positive(),
  targetUnit: z.enum(['кг', 'г', 'л', 'мл'])
});

export type PackageRule = z.infer<typeof PackageRuleSchema>;

function parsePackageRules(raw?: string): PackageRule[] {
  if (!raw?.trim()) return [];
  try {
    return z.array(PackageRuleSchema).parse(JSON.parse(raw));
  } catch {
    console.warn('[iiko] Проверьте формат IIKO_PACKAGE_RULES. Правила фасовки пропущены.');
    return [];
  }
}

export interface Config {
  gemini: {
    apiKey: string;
    model: string;
    models: string[];
    photoModels: string[];
    voiceModels: string[];
    complexModels: string[];
    timeoutMs: number;
    stalledTimeoutMs: number;
    pingTimeoutMs: number;
    vertexOcr?: { endpoint: string; serviceAccountJson: string };
  };
  telegram: {
    token: string;
    allowedUserIds: number[];
  };
  iiko: {
    url: string;
    login: string;
    password?: string;
    packageRules: PackageRule[];
  };
  db: {
    path: string;
  };
  webapp: {
    enabled: boolean;
    port: number;
    url: string;
    requireAuth: boolean;
  };
  backup: {
    enabled: boolean;
    hourMsk: number;
  };
  reminders: {
    enabled: boolean;
    hourMsk: number;
  };
}

const parseAllowedUserIds = (raw?: string): number[] => {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map(id => parseInt(id.trim(), 10))
    .filter(id => !isNaN(id));
};

const parseModelList = (rawModels?: string, primary?: string, fallbackList?: string[]): string[] => {
  const result: string[] = [];
  if (primary && primary.trim()) {
    result.push(primary.trim());
  }

  if (rawModels && rawModels.trim()) {
    const list = rawModels.split(',').map(m => m.trim()).filter(Boolean);
    for (const m of list) {
      if (!result.includes(m)) {
        result.push(m);
      }
    }
  } else {
    const fallback = fallbackList || ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3-flash-preview'];
    for (const m of fallback) {
      if (!result.includes(m)) {
        result.push(m);
      }
    }
  }

  return result;
};

const primaryModel = process.env.GEMINI_MODEL || 'gemini-3.6-flash';

const generalModels = parseModelList(process.env.GEMINI_MODELS, primaryModel, [
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview'
]);

const parseHour = (raw: string | undefined, fallback: number): number => {
  const hour = parseInt(raw || '', 10);
  return hour >= 0 && hour <= 23 ? hour : fallback;
};

export const normalizeWebappUrl = (raw?: string): string => {
  if (!raw || !raw.trim()) return '';
  let url = raw.trim().replace(/\/+$/, '');
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    url = `https://${url}`;
  }
  return url;
};

export const config: Config = {
  gemini: {
    apiKey: process.env.GEMINI_API_KEY || '',
    model: primaryModel,
    models: generalModels,
    photoModels: parseModelList(process.env.GEMINI_MODELS_PHOTO, undefined, ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', ...generalModels]),
    voiceModels: parseModelList(process.env.GEMINI_MODELS_VOICE, undefined, ['gemini-3.5-transcribe', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite']),
    complexModels: parseModelList(process.env.GEMINI_MODELS_COMPLEX, undefined, ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-3.5-flash-lite']),
    timeoutMs: parseInt(process.env.GEMINI_TIMEOUT_MS || '120000', 10) || 120000,
    stalledTimeoutMs: parseInt(process.env.GEMINI_STALLED_TIMEOUT_MS || '25000', 10) || 25000,
    pingTimeoutMs: parseInt(process.env.GEMINI_PING_TIMEOUT_MS || '35000', 10) || 35000,
    vertexOcr: process.env.GEMINI_VERTEX_PHOTO_ENDPOINT?.trim() ? {
      endpoint: process.env.GEMINI_VERTEX_PHOTO_ENDPOINT.trim(),
      serviceAccountJson: process.env.GEMINI_VERTEX_SERVICE_ACCOUNT_JSON || ''
    } : undefined
  },
  telegram: {
    token: process.env.TELEGRAM_TOKEN || '',
    allowedUserIds: parseAllowedUserIds(process.env.ALLOWED_USER_IDS)
  },
  iiko: {
    url: (process.env.IIKO_URL || 'https://beyni.iikoweb.ru').replace(/\/+$/, ''),
    login: process.env.IIKO_LOGIN || '',
    password: process.env.IIKO_PASSWORD || '',
    packageRules: parsePackageRules(process.env.IIKO_PACKAGE_RULES)
  },
  db: {
    path: path.resolve(process.cwd(), process.env.DATABASE_PATH || './data/invoices.db')
  },
  webapp: {
    enabled: process.env.WEBAPP_ENABLED !== 'false',
    port: parseInt(process.env.WEBAPP_PORT || process.env.PORT || '3000', 10) || 3000,
    url: normalizeWebappUrl(process.env.WEBAPP_URL),
    requireAuth: process.env.WEBAPP_REQUIRE_AUTH !== 'false'
  },
  backup: {
    enabled: process.env.BACKUP_ENABLED !== 'false',
    hourMsk: parseHour(process.env.BACKUP_HOUR, 3)
  },
  reminders: {
    enabled: process.env.REMINDERS_ENABLED !== 'false',
    hourMsk: parseHour(process.env.REMINDER_HOUR, 20)
  }
};

/** First user in ALLOWED_USER_IDS receives database backups. Null while nobody is allowed. */
export const backupAdminId = (): number | null => config.telegram.allowedUserIds[0] ?? null;
