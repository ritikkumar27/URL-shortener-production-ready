import { parseTrustProxy, validateEnv } from './env.schema';

const validProdEnv = {
  NODE_ENV: 'production',
  PORT: '3000',
  BASE_URL: 'https://go.ritikkumar.dev',
  CORS_ORIGIN: 'https://links.ritikkumar.dev',
  TRUST_PROXY: 'loopback',
  DATABASE_URL: 'postgresql://urlshortener:StrongDbPass_2026_Prod!@postgres:5432/urlshortener?schema=public',
  DB_HOST: 'postgres',
  DB_USER: 'urlshortener',
  DB_PASSWORD: 'StrongDbPass_2026_Prod!',
  DB_NAME: 'urlshortener',
  REDIS_HOST: 'redis',
  REDIS_PASSWORD: 'StrongRedisPass_2026_Prod!',
  REDIS_URL: 'redis://:StrongRedisPass_2026_Prod!@redis:6379',
  JWT_SECRET: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8',
  JWT_REFRESH_SECRET: 'z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4j3i2',
  IP_HASH_SALT: 'unique_prod_salt_2026_hash',
};

describe('env.schema', () => {
  describe('parseTrustProxy()', () => {
    it('parses boolean, numeric hop counts, and named presets', () => {
      expect(parseTrustProxy('false')).toBe(false);
      expect(parseTrustProxy('')).toBe(false);
      expect(parseTrustProxy('true')).toBe(true);
      expect(parseTrustProxy('1')).toBe(1);
      expect(parseTrustProxy('2')).toBe(2);
      expect(parseTrustProxy('loopback')).toBe('loopback');
    });
  });

  describe('validateEnv() in development', () => {
    it('applies ISSUE-010 defaults for TRUST_PROXY, ANONYMOUS_LINK_TTL_DAYS, and MAX_LINKS_PER_USER', () => {
      const env = validateEnv({
        DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/urlshortener',
        JWT_SECRET: 'supersecret_jwt_access_key_1234',
        JWT_REFRESH_SECRET: 'supersecret_jwt_refresh_key_1234',
      });

      expect(env.TRUST_PROXY).toBe('false');
      expect(env.ANONYMOUS_LINK_TTL_DAYS).toBe(30);
      expect(env.MAX_LINKS_PER_USER).toBe(500);
    });
  });

  describe('validateEnv() fail-closed in production (ISSUE-005)', () => {
    it('accepts strong non-default secrets and HTTPS production URLs', () => {
      const env = validateEnv(validProdEnv);
      expect(env.NODE_ENV).toBe('production');
      expect(env.BASE_URL).toBe('https://go.ritikkumar.dev');
    });

    it('rejects default/placeholder DB, Redis, JWT, and IP salt secrets', () => {
      expect(() =>
        validateEnv({
          ...validProdEnv,
          DB_PASSWORD: 'postgres',
        }),
      ).toThrow('Environment configuration validation failed');

      expect(() =>
        validateEnv({
          ...validProdEnv,
          REDIS_PASSWORD: 'redispassword',
        }),
      ).toThrow('Environment configuration validation failed');

      expect(() =>
        validateEnv({
          ...validProdEnv,
          JWT_SECRET: 'supersecret_jwt_access_key_change_in_production',
        }),
      ).toThrow('Environment configuration validation failed');

      expect(() =>
        validateEnv({
          ...validProdEnv,
          IP_HASH_SALT: 'url_shortener_ip_salt',
        }),
      ).toThrow('Environment configuration validation failed');
    });

    it('rejects identical JWT access and refresh secrets', () => {
      expect(() =>
        validateEnv({
          ...validProdEnv,
          JWT_REFRESH_SECRET: validProdEnv.JWT_SECRET,
        }),
      ).toThrow('Environment configuration validation failed');
    });

    it('rejects localhost, HTTP, or wildcard BASE_URL and CORS_ORIGIN values', () => {
      expect(() =>
        validateEnv({
          ...validProdEnv,
          BASE_URL: 'http://localhost:3000',
        }),
      ).toThrow('Environment configuration validation failed');

      expect(() =>
        validateEnv({
          ...validProdEnv,
          CORS_ORIGIN: 'http://links.ritikkumar.dev',
        }),
      ).toThrow('Environment configuration validation failed');

      expect(() =>
        validateEnv({
          ...validProdEnv,
          CORS_ORIGIN: '*',
        }),
      ).toThrow('Environment configuration validation failed');
    });
  });
});
