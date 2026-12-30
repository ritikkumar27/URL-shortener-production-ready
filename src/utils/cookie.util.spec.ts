import type { Request } from 'express';
import { getRequestCookie, parseCookieHeader, parseDurationToMs } from './cookie.util';

describe('cookie.util', () => {
  it('parses cookie headers safely', () => {
    const parsed = parseCookieHeader('accessToken=abc%2E123; refreshToken=xyz; empty=');
    expect(parsed).toEqual({
      accessToken: 'abc.123',
      refreshToken: 'xyz',
      empty: '',
    });
  });

  it('extracts cookie from req.cookies first, then req.headers.cookie', () => {
    const reqWithParsed = {
      cookies: { accessToken: 'from-middleware' },
      headers: { cookie: 'accessToken=from-header' },
    } as unknown as Request;
    expect(getRequestCookie(reqWithParsed, 'accessToken')).toBe('from-middleware');

    const reqHeaderOnly = {
      headers: { cookie: 'foo=bar; refreshToken=my-refresh' },
    } as unknown as Request;
    expect(getRequestCookie(reqHeaderOnly, 'refreshToken')).toBe('my-refresh');
    expect(getRequestCookie(reqHeaderOnly, 'missing')).toBeNull();
  });

  it('parses expiry duration strings to milliseconds', () => {
    expect(parseDurationToMs('15m', 1000)).toBe(15 * 60 * 1000);
    expect(parseDurationToMs('7d', 1000)).toBe(7 * 24 * 60 * 60 * 1000);
    expect(parseDurationToMs('invalid', 5000)).toBe(5000);
  });
});
