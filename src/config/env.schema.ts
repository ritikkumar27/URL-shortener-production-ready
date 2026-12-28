import { z } from 'zod';

const KNOWN_WEAK_SECRETS = new Set([
  'default_secret',
  'default_refresh_secret',
  'default_salt',
  'url_shortener_ip_salt',
  'supersecret_jwt_access_key_change_in_production',
  'supersecret_jwt_refresh_key_change_in_production',
  'random_salt_for_anonymizing_ips',
  'postgres',
  'redispassword',
  'changeme',
  'change_me',
  'secret',
]);

function isKnownWeakSecret(value: string): boolean {
  return KNOWN_WEAK_SECRETS.has(value.trim().toLowerCase());
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized.endsWith('.local')
  );
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().default(3000),
    BASE_URL: z.string().url().default('http://localhost:3000'),
    API_PREFIX: z.string().default('api/v1'),
    CORS_ORIGIN: z.string().default('http://localhost:4321'),
    COOKIE_DOMAIN: z.string().optional(),
    TRUST_PROXY: z.string().default('false'),
    ANONYMOUS_LINK_TTL_DAYS: z.coerce.number().int().min(1).default(30),
    MAX_LINKS_PER_USER: z.coerce.number().int().min(1).default(500),

    DATABASE_URL: z.string(),
    DB_HOST: z.string().default('localhost'),
    DB_PORT: z.coerce.number().default(5432),
    DB_USER: z.string().default('postgres'),
    DB_PASSWORD: z.string().default('postgres'),
    DB_NAME: z.string().default('urlshortener'),

    REDIS_HOST: z.string().default('localhost'),
    REDIS_PORT: z.coerce.number().default(6379),
    REDIS_PASSWORD: z.string().default('redispassword'),
    REDIS_URL: z.string().default('redis://:redispassword@localhost:6379'),

    JWT_SECRET: z.string().min(16),
    JWT_EXPIRES_IN: z.string().default('15m'),
    JWT_REFRESH_SECRET: z.string().min(16),
    JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
    IP_HASH_SALT: z.string().min(8).default('url_shortener_ip_salt'),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV !== 'production') {
      return;
    }

    const addIssue = (path: string, message: string) => {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [path],
        message,
      });
    };

    if (data.JWT_SECRET.length < 32 || isKnownWeakSecret(data.JWT_SECRET)) {
      addIssue(
        'JWT_SECRET',
        'In production, JWT_SECRET must be at least 32 characters and not a default placeholder.',
      );
    }

    if (
      data.JWT_REFRESH_SECRET.length < 32 ||
      isKnownWeakSecret(data.JWT_REFRESH_SECRET)
    ) {
      addIssue(
        'JWT_REFRESH_SECRET',
        'In production, JWT_REFRESH_SECRET must be at least 32 characters and not a default placeholder.',
      );
    }

    if (data.JWT_SECRET === data.JWT_REFRESH_SECRET) {
      addIssue(
        'JWT_REFRESH_SECRET',
        'In production, JWT_REFRESH_SECRET must differ from JWT_SECRET.',
      );
    }

    if (data.IP_HASH_SALT.length < 16 || isKnownWeakSecret(data.IP_HASH_SALT)) {
      addIssue(
        'IP_HASH_SALT',
        'In production, IP_HASH_SALT must be explicitly set to at least 16 non-default characters.',
      );
    }

    if (data.DB_PASSWORD.length < 12 || isKnownWeakSecret(data.DB_PASSWORD)) {
      addIssue(
        'DB_PASSWORD',
        'In production, DB_PASSWORD must be at least 12 characters and not a default password.',
      );
    }

    try {
      const dbUrl = new URL(data.DATABASE_URL);
      const dbPass = decodeURIComponent(dbUrl.password || '');
      if (!dbPass || dbPass.length < 12 || isKnownWeakSecret(dbPass)) {
        addIssue(
          'DATABASE_URL',
          'In production, DATABASE_URL must include a strong non-default password.',
        );
      }
    } catch {
      addIssue('DATABASE_URL', 'DATABASE_URL must be a valid PostgreSQL connection URL.');
    }

    if (data.REDIS_PASSWORD.length < 12 || isKnownWeakSecret(data.REDIS_PASSWORD)) {
      addIssue(
        'REDIS_PASSWORD',
        'In production, REDIS_PASSWORD must be at least 12 characters and not a default password.',
      );
    }

    try {
      const redisUrl = new URL(data.REDIS_URL);
      const redisPass = decodeURIComponent(redisUrl.password || '');
      if (!redisPass || redisPass.length < 12 || isKnownWeakSecret(redisPass)) {
        addIssue(
          'REDIS_URL',
          'In production, REDIS_URL must include a strong non-default Redis password.',
        );
      }
    } catch {
      addIssue('REDIS_URL', 'REDIS_URL must be a valid Redis connection URL.');
    }

    try {
      const baseUrl = new URL(data.BASE_URL);
      if (baseUrl.protocol !== 'https:' || isLocalHostname(baseUrl.hostname)) {
        addIssue(
          'BASE_URL',
          'In production, BASE_URL must be an https:// URL and cannot use localhost.',
        );
      }
    } catch {
      addIssue('BASE_URL', 'BASE_URL must be a valid URL.');
    }

    const corsOrigins = data.CORS_ORIGIN.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);

    if (corsOrigins.length === 0) {
      addIssue('CORS_ORIGIN', 'In production, CORS_ORIGIN must list at least one origin.');
    } else {
      for (const origin of corsOrigins) {
        if (origin === '*') {
          addIssue('CORS_ORIGIN', 'In production, CORS_ORIGIN cannot be wildcard (*).');
          break;
        }
        try {
          const parsedOrigin = new URL(origin);
          if (parsedOrigin.protocol !== 'https:' || isLocalHostname(parsedOrigin.hostname)) {
            addIssue(
              'CORS_ORIGIN',
              `In production, CORS_ORIGIN entry '${origin}' must use https:// and cannot point to localhost.`,
            );
            break;
          }
        } catch {
          addIssue('CORS_ORIGIN', `Invalid CORS_ORIGIN entry '${origin}'.`);
          break;
        }
      }
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

export function parseTrustProxy(value: string): boolean | number | string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'true') return true;
  if (trimmed === 'false' || trimmed === '') return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return value.trim();
}

export function validateEnv(config: Record<string, unknown>): EnvConfig {
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    console.error('❌ Invalid environment variables:\n', JSON.stringify(parsed.error.format(), null, 2));
    throw new Error('Environment configuration validation failed');
  }
  return parsed.data;
}
