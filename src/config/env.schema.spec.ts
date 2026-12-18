import { parseTrustProxy, validateEnv } from './env.schema';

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

  describe('validateEnv()', () => {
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
});
